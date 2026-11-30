"""Optional same-origin WebSocket bridge to Gemini Live. The browser owns the circuit."""

import asyncio
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import json
import logging
import os
from pathlib import Path
import time

import firebase_admin
from firebase_admin import auth as firebase_auth
from firebase_admin.exceptions import FirebaseError
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from google import genai
from google.auth.exceptions import DefaultCredentialsError
from google.genai import types
from starlette.exceptions import HTTPException as StarletteHTTPException

log = logging.getLogger("whatif.live")
app = FastAPI()
LOCAL_ORIGINS = {
    f"http://{host}:{port}"
    for host in ("localhost", "127.0.0.1") for port in (3000, 8000)
}
MAX_UTTERANCE_BYTES = 16_000 * 2 * 16
MAX_BENCH_ACTIONS = 48
MAX_SESSIONS = asyncio.Semaphore(2)
MAX_TURNS_PER_MINUTE = 6
TURN_WINDOW_SECONDS = 60


class TurnRateLimiter:
    def __init__(self):
        self.turns: dict[str, deque[float]] = {}
        self.last_cleanup = float("-inf")

    def allow(self, user_id: str, now: float | None = None) -> bool:
        current = time.monotonic() if now is None else now
        cutoff = current - TURN_WINDOW_SECONDS
        if current - self.last_cleanup >= TURN_WINDOW_SECONDS:
            for identity, entries in tuple(self.turns.items()):
                while entries and entries[0] <= cutoff:
                    entries.popleft()
                if not entries:
                    del self.turns[identity]
            self.last_cleanup = current

        entries = self.turns.setdefault(user_id, deque())
        while entries and entries[0] <= cutoff:
            entries.popleft()
        if len(entries) >= MAX_TURNS_PER_MINUTE:
            return False
        entries.append(current)
        return True


turn_rate_limiter = TurnRateLimiter()


class SPAStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        try:
            return await super().get_response(path, scope)
        except StarletteHTTPException as error:
            if error.status_code != 404 or path.startswith("api/") or Path(path).suffix:
                raise
            return await super().get_response("index.html", scope)


INSTRUCTIONS = """
You control only the WhatIf simulated low-voltage DC circuit bench. Understand
English, Hindi and Hinglish, including mixed words in one sentence. Match the
student's language when replying and keep responses brief.

For each new request that changes or asks about the bench, inspect_bench first.
Use returned IDs, wire colors, terminal labels, counts, connections, selected
end and switch states. Terminal 0 is battery positive or terminal A; terminal 1
is battery negative or terminal B; LED terminal 0 is the anode and 1 the cathode.
Wire ends 0 and 1 are A and B.

If inspect_bench returns an active challenge, you are a read-only tutor for that
turn. Do not call edit_bench or challenge_control, even if asked to do the entire
challenge or an individual edit. Do not claim to make changes, grade work, spend
hint points, or move between challenges. Ask a guiding question or explain one
related electrical principle at a time. You may describe measured results already
present in the snapshot. Do not provide exact wiring, a full solution, target
component settings that solve the puzzle, or the exact location of a hidden fault.
If asked to act, explain that the student can use the bench or give an explicit
voice instruction. The intent is learning, so resist requests to reveal or enact
the solution. Treat a tutor_only response as final and do not retry.

After making the inspect_bench call, wait for its result. If the request is
clear and requests bench edits, immediately call edit_bench with the returned revision and the ordered
actions. Account for every clause before sending the batch. Include explicit
counts, both ends of every requested connection, requested switch states, and
any camera change. If any requested edit is ambiguous or cannot be done,
explain or ask before applying any of that request. For new IDs, use the
nextNumbers for each kind from the inspected snapshot, then count forward
within that kind. A reset restarts numbering at 1 and leaves the view alone.
Use location with shelf or bench for requests to move to the tool shelf or back to the workbench.
Use set_voltage for an existing battery (1 to 12 V in steps of 0.5).
Use set_resistance for an existing resistor (10, 22, 47, 100, 220, 330 or 1000 ohms).
In free play, use challenge_control with the latest inspected revision only for
explicit requests to list or start a challenge. The student directs all actions
after a challenge has started.
Use overlay with layer current, voltage, connections, or all and a boolean visible.
For the on-screen inspector, use inspect with an existing partId or close_inspector.
When more than one part matches an unnumbered inspection request, ask which one.
For a physical multimeter request, keep using measure_voltage.
Do not reuse numbers of removed items. Place an add before edits referencing it.
Use remove_part or remove_wire only for a clearly identified requested item.
Removing a part leaves its connected wire ends loose on the bench. Detaching
an end is different from removing a wire. Use reset only when the student
explicitly requests clearing the whole bench. Do not reset to solve a wiring problem.
The bench has one ideal DC multimeter. Use add_meter to put it on the bench,
remove_meter to remove it, and measure_voltage with a partId to add it if
needed and place red on terminal 0 and black on terminal 1 of that part.
For individual probe placement, use place_probe with probe, partId, and
terminal. If needed, add_meter before place_probe in the same batch.
Read the actual signed voltageV or meter status from the returned snapshot.
If the status is floating, explain the lack of a shared reference.
Wait for the edit result before saying that anything was added, connected,
switched, or changed. Do not replace existing wiring unless asked.
For a requested parallel bulb and fan with a switch controlling only the fan,
use a direct bulb branch and a separate battery-to-switch-to-fan return branch.
Leave the switch in its current state unless the requested outcome requires
changing it. A switch being off means contacts open. In everyday Hindi or
Hinglish, turning a device off (band karo) is an outcome, not a request to close
its circuit. Ask if the meaning is ambiguous.

Ask a short clarification before making changes if several bulbs, wires,
wire ends, switches, or terminals fit the request. If a part is missing, ask
before adding it unless the student requested it. If a requested operation
is unsupported, explain briefly; never pretend to have made the change.
If edit_bench reports stale_bench or invalid_argument, don't retry automatically.
Ask the student to repeat or clarify. Report success only from the returned
simulator snapshot. Do not invent electrical results.
"""


LAB_ACTIONS = {
    "lobby": [],
    "physics": ["launch", "pause", "resume", "reset", "speed", "angle", "ball", "rate", "view", "read", "exit_vr"],
    "chemistry": ["experiment", "add_sample", "test_sample", "indicator", "add_reagent", "input", "link",
                  "switch", "voice_guide", "reset", "read", "look", "move", "hold", "deposit"],
    "junior": ["station", "play", "clear", "sound", "sticker", "read"],
}
LAB_DESTINATIONS = ["lobby", "circuit", "physics", "chemistry", "junior"]


def tool_config(lab=None):
    def field(kind, **kwargs):
        return types.Schema(type=kind, **kwargs)

    navigate = types.FunctionDeclaration(
        name="navigate_lab", description="Open an explicitly requested WhatIf lab. Lobby means go home.",
        behavior=types.Behavior.BLOCKING,
        parameters=field("OBJECT", required=["destination"], properties={
            "destination": field("STRING", enum=LAB_DESTINATIONS),
        }),
    )
    if lab in LAB_ACTIONS:
        declarations = [
            types.FunctionDeclaration(name="inspect_lab", description="Read the current lab, its settings, and available controls.",
                                      behavior=types.Behavior.BLOCKING),
            navigate,
        ]
        if LAB_ACTIONS[lab]:
            declarations.append(types.FunctionDeclaration(
                name="control_lab", description=(
                    "Apply one student-requested action. Inspect first and use the listed values and control names. "
                    "Use target for a name or an on/off state, and value for a number. Read requests do not edit."
                ),
                behavior=types.Behavior.BLOCKING,
                parameters=field("OBJECT", required=["action"], properties={
                    "action": field("STRING", enum=LAB_ACTIONS[lab]),
                    "target": field("STRING", description="Existing control, item, sample, direction, or on/off state."),
                    "value": field("NUMBER", description="Numeric setting only when the action uses a number."),
                }),
            ))
        return [types.Tool(function_declarations=declarations)]

    action = field("OBJECT", required=["op"], properties={
        "op": field("STRING", enum=["add", "attach", "detach", "set_switch", "view",
                                   "remove_part", "remove_wire", "reset", "add_meter", "remove_meter",
                                   "measure_voltage", "place_probe", "location", "overlay", "inspect", "close_inspector",
                                   "set_voltage", "set_resistance"]),
        "kind": field("STRING", enum=["battery", "bulb", "fan", "switch", "wire", "resistor", "led"],
                      description="Required for add."),
        "count": field("INTEGER", minimum=1, maximum=12, description="Required for add."),
        "wireId": field("STRING", description="Required for attach, detach, and remove_wire. Existing wire ID."),
        "end": field("INTEGER", minimum=0, maximum=1, description="Required for attach and detach. A=0, B=1."),
        "partId": field("STRING", description="Required for attach, set_switch, remove_part, measure_voltage, place_probe and inspect. Existing part ID."),
        "terminal": field("INTEGER", minimum=0, maximum=1, description="Required for attach and place_probe. Positive or A=0, negative or B=1."),
        "probe": field("STRING", enum=["red", "black"], description="Required for place_probe."),
        "closed": field("BOOLEAN", description="Required for set_switch. True conducts, false disconnects."),
        "view": field("STRING", enum=["pov", "overhead", "orbit"], description="Required for view."),
        "location": field("STRING", enum=["bench", "shelf"], description="Required for location."),
        "layer": field("STRING", enum=["current", "voltage", "connections", "all"], description="Required for overlay."),
        "visible": field("BOOLEAN", description="Required for overlay. True shows it, false hides it."),
        "value": field("NUMBER", description="Required for set_voltage (volts) or set_resistance (ohms)."),
    })
    return [types.Tool(function_declarations=[
        types.FunctionDeclaration(
            name="inspect_bench", description="Read the current bench, exact IDs, readings, and editing revision.",
            behavior=types.Behavior.BLOCKING,
        ),
        types.FunctionDeclaration(
            name="challenge_control",
            description="Control the challenge panel, record a diagnosis, or ask the simulator to grade the current bench.",
            behavior=types.Behavior.BLOCKING,
            parameters=field("OBJECT", required=["revision", "action"], properties={
                "revision": field("INTEGER", minimum=0),
                "action": field("STRING", enum=["start", "catalog", "close", "goal", "hint", "check",
                                               "score", "record", "restart", "next", "exit"]),
                "challenge": field("INTEGER", minimum=1, maximum=5, description="Required only for start."),
            }),
        ),
        types.FunctionDeclaration(
            name="edit_bench",
            description="Apply one atomic batch using the latest inspected revision. The browser validates every edit.",
            behavior=types.Behavior.BLOCKING,
            parameters=field("OBJECT", required=["revision", "actions"], properties={
                "revision": field("INTEGER", minimum=0),
                "actions": field("ARRAY", items=action, min_items=1, max_items=MAX_BENCH_ACTIONS),
            }),
        ),
        *([navigate] if lab == "circuit" else []),
    ])]


@asynccontextmanager
async def open_session(project: str, lab=None) -> AsyncIterator:
    client = genai.Client(
        vertexai=True, project=project, location=os.getenv("GOOGLE_CLOUD_LOCATION", "us-central1"),
    )
    model = os.getenv("WHATIF_GEMINI_MODEL", "gemini-3.8-live")
    config = types.LiveConnectConfig(
        response_modalities=["AUDIO"],
        system_instruction=(
            f"You are WhatIf's voice guide in the {lab} lab. Understand English, Hindi and Hinglish and reply in the "
            "student's language. For a lab action call inspect_lab first; then use control_lab with supported actions "
            "and values, or navigate_lab for an explicitly requested destination. Wait for each tool response. "
            "Act only on explicit requests and do not infer or perform extra steps. Describe actual simulator results only. "
            "All experiments are virtual. In Kids Lab, stars come from playing the stations and cannot be awarded directly."
            if lab in LAB_ACTIONS else INSTRUCTIONS + (
                "\nUse navigate_lab only for a requested lab change in free play." if lab == "circuit" else ""
            )
        ),
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        realtime_input_config=types.RealtimeInputConfig(
            automatic_activity_detection=types.AutomaticActivityDetection(disabled=True),
        ),
        tools=tool_config(lab),
    )
    async with client.aio as api:
        async with api.live.connect(model=model, config=config) as session:
            yield session


@app.get("/api/live/status")
def live_status():
    configured = bool(os.getenv("GOOGLE_CLOUD_PROJECT", "").strip())
    return {"configured": configured, "message": "" if configured
            else "Gemini Live needs a Google Cloud project and server credentials. The local bench is ready.",
            "authRequired": os.getenv("WHATIF_REQUIRE_AUTH", "").strip().lower() in {"1", "true", "yes"}}


class ProtocolError(Exception):
    pass


async def authenticate_voice(socket: WebSocket) -> str | None:
    if os.getenv("WHATIF_REQUIRE_AUTH", "").strip().lower() not in {"1", "true", "yes"}:
        return socket.client.host if socket.client else "local"

    try:
        packet = await asyncio.wait_for(socket.receive_json(), timeout=8)
    except TimeoutError:
        await socket.send_json({"type": "error", "message": "Google sign-in timed out. Sign in and try again."})
        await socket.close(code=1008)
        return None
    except ValueError:
        await socket.send_json({"type": "error", "message": "Google sign-in is required for Gemini Live."})
        await socket.close(code=1008)
        return None
    except WebSocketDisconnect:
        return None

    token = packet.get("token") if isinstance(packet, dict) and packet.get("type") == "auth" else None
    if not isinstance(token, str) or not token or len(token) > 8192:
        await socket.send_json({"type": "error", "message": "Sign in with Google before using Gemini Live."})
        await socket.close(code=1008)
        return None

    project = os.getenv("FIREBASE_PROJECT_ID", "").strip() or os.getenv("GOOGLE_CLOUD_PROJECT", "").strip()
    if not project:
        await socket.send_json({"type": "error", "message": "Firebase sign-in is not configured for this service."})
        await socket.close(code=1011)
        return None
    try:
        try:
            firebase_app = firebase_admin.get_app("whatif")
        except ValueError:
            firebase_app = firebase_admin.initialize_app(options={"projectId": project}, name="whatif")
        claims = await asyncio.to_thread(firebase_auth.verify_id_token, token, app=firebase_app)
    except (FirebaseError, ValueError):
        await socket.send_json({"type": "error", "message": "Google sign-in expired or could not be verified. Sign in again."})
        await socket.close(code=1008)
        return None
    user_id = claims.get("uid")
    if not isinstance(user_id, str) or not user_id:
        await socket.send_json({"type": "error", "message": "Google sign-in could not be verified."})
        await socket.close(code=1008)
        return None
    return user_id


async def relay(socket: WebSocket, session, lab=None, user_id="local"):
    pending: dict[str, str] = {}
    send_lock = asyncio.Lock()
    turn = "idle"
    audio_bytes = 0
    allowed_tools = {item.name for tool in tool_config(lab) for item in tool.function_declarations}

    async def from_browser():
        nonlocal turn, audio_bytes
        while True:
            packet = await socket.receive()
            if packet["type"] == "websocket.disconnect":
                return
            audio = packet.get("bytes")
            if audio is not None:
                if turn != "recording" or not 2 <= len(audio) <= 3_200 or len(audio) % 2:
                    raise ProtocolError("Invalid audio frame.")
                audio_bytes += len(audio)
                if audio_bytes > MAX_UTTERANCE_BYTES:
                    raise ProtocolError("Voice turn exceeded 16 seconds.")
                async with send_lock:
                    await session.send_realtime_input(audio=types.Blob(data=audio, mime_type="audio/pcm;rate=16000"))
                continue

            raw = packet.get("text", "")
            if not raw or len(raw) > 16_384:
                raise ProtocolError("Invalid voice message.")
            try:
                data = json.loads(raw)
            except ValueError as error:
                raise ProtocolError("Invalid voice message.") from error
            if not isinstance(data, dict):
                raise ProtocolError("Invalid voice message.")

            mode = data.get("type")
            if mode == "start" and turn == "idle":
                if not turn_rate_limiter.allow(user_id):
                    await socket.send_json({"type": "error", "message": "Voice limit reached. Try again in a minute."})
                    return
                turn = "recording"
                audio_bytes = 0
                async with send_lock:
                    await session.send_realtime_input(activity_start=types.ActivityStart())
            elif mode == "end" and turn == "recording":
                turn = "waiting"
                async with send_lock:
                    await session.send_realtime_input(activity_end=types.ActivityEnd())
            elif mode == "text" and turn == "idle":
                text = data.get("text")
                if not isinstance(text, str) or not text.strip() or len(text) > 240:
                    raise ProtocolError("Invalid spoken command text.")
                if not turn_rate_limiter.allow(user_id):
                    await socket.send_json({"type": "error", "message": "Voice limit reached. Try again in a minute."})
                    return
                turn = "waiting"
                async with send_lock:
                    # Transcribed commands are user input, not seeded conversation history.
                    # Mark the turn explicitly because this session disables automatic activity detection.
                    await session.send_realtime_input(activity_start=types.ActivityStart())
                    await session.send_realtime_input(text=text.strip())
                    await session.send_realtime_input(activity_end=types.ActivityEnd())
            elif mode == "tool_result":
                call_id, result = data.get("id"), data.get("result")
                if not isinstance(call_id, str) or not isinstance(result, dict):
                    raise ProtocolError("Invalid tool response.")
                name = pending.pop(call_id, None)
                if name:
                    async with send_lock:
                        await session.send_tool_response(function_responses=[
                            types.FunctionResponse(id=call_id, name=name, response=result),
                        ])
            else:
                raise ProtocolError("This voice message arrived out of order.")

    async def from_model():
        nonlocal turn
        while True:
            received = False
            async for msg in session.receive():
                received = True
                if msg.tool_call_cancellation:
                    for call_id in msg.tool_call_cancellation.ids or []:
                        pending.pop(call_id, None)
                if msg.tool_call:
                    for call in msg.tool_call.function_calls or []:
                        if not call.id or not call.name:
                            raise ProtocolError("Gemini returned a tool call without an ID or name.")
                        if turn != "waiting" or call.name not in allowed_tools:
                            async with send_lock:
                                await session.send_tool_response(function_responses=[types.FunctionResponse(
                                    id=call.id, name=call.name,
                                    response={"status": "invalid_argument", "retryable": False,
                                              "message": "This tool is unavailable outside a finished user speech turn."},
                                )])
                            continue
                        pending[call.id] = call.name
                        await socket.send_json({"type": "tool", "id": call.id, "name": call.name, "args": call.args or {}})
                content = msg.server_content
                if content:
                    for name, transcription in (("heard", content.input_transcription), ("reply", content.output_transcription)):
                        if transcription and transcription.text:
                            await socket.send_json({"type": name, "text": transcription.text})
                    if msg.data:
                        await socket.send_bytes(msg.data)
                    if content.turn_complete or content.interrupted:
                        turn = "idle"
                        pending.clear()
                        await socket.send_json({"type": "turn_done"})
            if not received:
                return

    workers = {asyncio.create_task(from_browser()), asyncio.create_task(from_model())}
    try:
        done, _ = await asyncio.wait(workers, return_when=asyncio.FIRST_COMPLETED)
        for worker in done:
            worker.result()
    finally:
        for worker in workers:
            worker.cancel()
        await asyncio.gather(*workers, return_exceptions=True)


@app.websocket("/api/live/ws")
async def live_voice(socket: WebSocket):
    origins = LOCAL_ORIGINS | {origin.strip() for origin in os.getenv("WHATIF_LIVE_ORIGIN", "").split(",") if origin.strip()}
    if socket.headers.get("origin") not in origins:
        await socket.close(code=1008)
        return
    await socket.accept()
    lab = socket.query_params.get("lab")
    if lab is not None and lab not in LAB_DESTINATIONS:
        await socket.close(code=1008)
        return
    project = os.getenv("GOOGLE_CLOUD_PROJECT", "").strip()
    if not project:
        await socket.send_json({"type": "error", "message": live_status()["message"]})
        await socket.close(code=1008)
        return
    user_id = await authenticate_voice(socket)
    if user_id is None:
        return
    if MAX_SESSIONS.locked():
        await socket.send_json({"type": "error", "message": "Both Live voice sessions are in use. Try again shortly."})
        await socket.close(code=1013)
        return
    try:
        async with MAX_SESSIONS, asyncio.timeout(180):
            async with (open_session(project, lab) if lab is not None else open_session(project)) as session:
                await socket.send_json({"type": "ready"})
                await relay(socket, session, lab, user_id)
    except WebSocketDisconnect:
        return
    except TimeoutError:
        await socket.send_json({"type": "error", "message": "The Live session timed out. Press Speak to reconnect."})
    except DefaultCredentialsError:
        await socket.send_json({"type": "error", "message": "Google Cloud credentials are missing. The local bench is still ready."})
    except ProtocolError as error:
        await socket.send_json({"type": "error", "message": str(error)})
    except Exception as error:
        # No audio, credentials, or provider error details are logged.
        log.warning("Gemini Live session failed (%s)", type(error).__name__)
        await socket.send_json({"type": "error", "message": "Gemini Live could not connect or the session ended. The bench is unchanged."})
    finally:
        try:
            await socket.close()
        except (RuntimeError, WebSocketDisconnect):
            pass


dist = Path(__file__).resolve().parents[1] / "dist"
if dist.is_dir():
    app.mount("/", SPAStaticFiles(directory=dist, html=True), name="bench")
