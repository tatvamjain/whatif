import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from google.auth.exceptions import DefaultCredentialsError
from starlette.websockets import WebSocketDisconnect

from server import live


def server_message(**overrides):
    return SimpleNamespace(**{
        "tool_call_cancellation": None, "tool_call": None, "server_content": None, "data": None,
        **overrides,
    })


def transcript(**overrides):
    return SimpleNamespace(**{
        "input_transcription": None, "output_transcription": None,
        "turn_complete": False, "interrupted": False, **overrides,
    })


class FakeLiveSession:
    def __init__(self):
        self.messages = asyncio.Queue()
        self.audio = []
        self.results = []
        self.inputs = []
        self.turn_text = None

    async def send_realtime_input(self, **kwargs):
        self.inputs.extend(kwargs.items())
        if "activity_start" in kwargs:
            self.turn_text = None
        if "text" in kwargs:
            self.turn_text = kwargs["text"]
        if "audio" in kwargs:
            self.audio.append(kwargs["audio"])
        if "activity_end" in kwargs:
            if self.turn_text is None:
                await self.messages.put(server_message(server_content=transcript(
                    input_transcription=SimpleNamespace(text="Wire two का loose end जोड़ो"),
                )))
            await self.messages.put(server_message(tool_call=SimpleNamespace(function_calls=[
                SimpleNamespace(id="call-1", name="inspect_bench", args={}),
            ])))

    async def send_tool_response(self, function_responses):
        self.results.extend(function_responses)
        if function_responses[0].name == "inspect_bench":
            revision = function_responses[0].response["snapshot"]["revision"]
            await self.messages.put(server_message(tool_call=SimpleNamespace(function_calls=[
                SimpleNamespace(id="call-2", name="edit_bench",
                                args={"revision": revision, "actions": [{"op": "add", "kind": "wire", "count": 2}]}),
            ])))
            return
        await self.messages.put(server_message(server_content=transcript(
            output_transcription=SimpleNamespace(text="दो तार रख दिए।"), turn_complete=True,
        ), data=b"\x01\x00"))

    async def receive(self):
        while True:
            message = await self.messages.get()
            yield message
            if message.server_content and message.server_content.turn_complete:
                return


class CompletedTurnSession:
    def __init__(self):
        self.messages = asyncio.Queue()

    async def send_realtime_input(self, **kwargs):
        if "text" in kwargs:
            self.turn_text = kwargs["text"]
        if "activity_end" in kwargs:
            await self.messages.put(server_message(server_content=transcript(
                input_transcription=SimpleNamespace(text=self.turn_text),
                output_transcription=SimpleNamespace(text="Done."),
                turn_complete=True,
            )))

    async def receive(self):
        while True:
            message = await self.messages.get()
            yield message
            if message.server_content and message.server_content.turn_complete:
                return


class GatewayTests(unittest.TestCase):
    origin = {"origin": "http://localhost:3000"}

    def test_key_free_status_and_connection(self):
        with patch.dict(os.environ, {"GOOGLE_CLOUD_PROJECT": ""}), TestClient(live.app) as client:
            self.assertFalse(client.get("/api/live/status").json()["configured"])
            with client.websocket_connect("/api/live/ws", headers=self.origin) as ws:
                self.assertEqual(ws.receive_json()["type"], "error")

    def test_rejects_unknown_origin(self):
        with TestClient(live.app) as client, self.assertRaises(WebSocketDisconnect) as info:
            with client.websocket_connect("/api/live/ws", headers={"origin": "https://unrelated.example"}):
                self.fail("An unrelated origin should be rejected.")
        self.assertEqual(info.exception.code, 1008)

    def test_static_host_falls_back_to_the_lobby_for_client_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "index.html").write_text("<main>WhatIf</main>")
            (root / "assets").mkdir()
            (root / "assets" / "app.js").write_text("console.log('ready')")
            app = FastAPI()
            app.mount("/", live.SPAStaticFiles(directory=root, html=True), name="frontend")
            with TestClient(app) as client:
                self.assertIn("WhatIf", client.get("/circuit/").text)
                self.assertEqual(client.get("/assets/app.js").text, "console.log('ready')")
                self.assertEqual(client.get("/api/missing").status_code, 404)

    def test_auth_required_rejects_missing_token(self):
        environment = {"GOOGLE_CLOUD_PROJECT": "temporary-test", "WHATIF_REQUIRE_AUTH": "1"}
        with patch.dict(os.environ, environment), TestClient(live.app) as client:
            self.assertTrue(client.get("/api/live/status").json()["authRequired"])
            with client.websocket_connect("/api/live/ws", headers=self.origin) as ws:
                ws.send_json({"type": "start"})
                self.assertIn("Sign in with Google", ws.receive_json()["message"])

    def test_authenticated_user_is_limited_to_six_voice_turns_per_minute(self):
        session = CompletedTurnSession()

        @asynccontextmanager
        async def mock_session(*_):
            yield session

        environment = {
            "GOOGLE_CLOUD_PROJECT": "temporary-test",
            "FIREBASE_PROJECT_ID": "temporary-test",
            "WHATIF_REQUIRE_AUTH": "1",
        }
        with patch.dict(os.environ, environment), \
                patch.object(live.firebase_admin, "get_app", side_effect=ValueError), \
                patch.object(live.firebase_admin, "initialize_app", return_value=object()), \
                patch.object(live.firebase_auth, "verify_id_token", return_value={"uid": "student-1"}), \
                patch.object(live, "turn_rate_limiter", live.TurnRateLimiter()), \
                patch.object(live, "open_session", mock_session), TestClient(live.app) as client:
            with client.websocket_connect("/api/live/ws?lab=lobby", headers=self.origin) as ws:
                ws.send_json({"type": "auth", "token": "valid-token"})
                self.assertEqual(ws.receive_json(), {"type": "ready"})
                for _ in range(6):
                    ws.send_json({"type": "text", "text": "Read the lab"})
                    self.assertEqual(ws.receive_json()["type"], "heard")
                    self.assertEqual(ws.receive_json()["type"], "reply")
                    self.assertEqual(ws.receive_json()["type"], "turn_done")
                ws.send_json({"type": "text", "text": "One more turn"})
                self.assertIn("limit reached", ws.receive_json()["message"])

    def test_missing_adc_has_a_readable_error(self):
        @asynccontextmanager
        async def unavailable(_):
            if True:
                raise DefaultCredentialsError()
            yield

        with patch.dict(os.environ, {"GOOGLE_CLOUD_PROJECT": "temporary-test"}), \
                patch.object(live, "open_session", unavailable), TestClient(live.app) as client:
            with client.websocket_connect("/api/live/ws", headers=self.origin) as ws:
                self.assertIn("credentials are missing", ws.receive_json()["message"])

    def test_pcm_tool_response_captions_and_audio_relay(self):
        session = FakeLiveSession()

        @asynccontextmanager
        async def mock_session(_):
            yield session

        with patch.dict(os.environ, {"GOOGLE_CLOUD_PROJECT": "temporary-test"}), \
                patch.object(live, "open_session", mock_session), TestClient(live.app) as client:
            with client.websocket_connect("/api/live/ws", headers=self.origin) as ws:
                self.assertEqual(ws.receive_json(), {"type": "ready"})
                ws.send_json({"type": "start"})
                ws.send_bytes(b"\x10\x00" * 640)
                ws.send_json({"type": "end"})
                self.assertEqual(ws.receive_json()["type"], "heard")
                self.assertEqual(ws.receive_json(), {
                    "type": "tool", "name": "inspect_bench", "id": "call-1", "args": {},
                })
                ws.send_json({"type": "tool_result", "id": "call-1", "result": {"status": "ok", "snapshot": {"revision": 3}}})
                edit = ws.receive_json()
                self.assertEqual((edit["name"], edit["args"]["revision"]), ("edit_bench", 3))
                ws.send_json({"type": "tool_result", "id": "call-2", "result": {"status": "ok", "snapshot": {"revision": 4}}})
                self.assertEqual(ws.receive_json(), {"type": "reply", "text": "दो तार रख दिए।"})
                self.assertEqual(ws.receive_bytes(), b"\x01\x00")
                self.assertEqual(ws.receive_json(), {"type": "turn_done"})
        self.assertEqual(session.audio[0].mime_type, "audio/pcm;rate=16000")
        self.assertEqual(len(session.audio[0].data), 1280)
        self.assertEqual(session.results[0].name, "inspect_bench")
        self.assertEqual(session.results[0].id, "call-1")
        self.assertEqual(session.results[1].name, "edit_bench")
        self.assertEqual(session.results[1].id, "call-2")

    def test_bench_tools_wait_for_their_results(self):
        declarations = live.tool_config()[0].function_declarations
        self.assertEqual({item.name for item in declarations}, {"inspect_bench", "edit_bench", "challenge_control"})
        self.assertTrue(all(item.behavior == "BLOCKING" for item in declarations))

    def test_wake_command_enters_a_finished_text_turn_without_audio(self):
        session = FakeLiveSession()

        @asynccontextmanager
        async def mock_session(_):
            yield session

        with patch.dict(os.environ, {"GOOGLE_CLOUD_PROJECT": "temporary-test"}), \
                patch.object(live, "open_session", mock_session), TestClient(live.app) as client:
            with client.websocket_connect("/api/live/ws", headers=self.origin) as ws:
                self.assertEqual(ws.receive_json(), {"type": "ready"})
                ws.send_json({"type": "text", "text": "एक बल्ब जोड़ो"})
                inspect = ws.receive_json()
                self.assertEqual(inspect["name"], "inspect_bench")
                ws.send_json({"type": "tool_result", "id": inspect["id"], "result": {"status": "ok", "snapshot": {"revision": 0}}})
                edit = ws.receive_json()
                self.assertEqual(edit["name"], "edit_bench")
                self.assertEqual(edit["args"]["revision"], 0)
                ws.send_json({"type": "tool_result", "id": edit["id"], "result": {"status": "ok", "snapshot": {"revision": 1}}})
                self.assertEqual(ws.receive_json()["type"], "reply")
                ws.receive_bytes()
                self.assertEqual(ws.receive_json(), {"type": "turn_done"})
        self.assertEqual([key for key, _ in session.inputs], ["activity_start", "text", "activity_end"])
        self.assertEqual(session.inputs[1][1], "एक बल्ब जोड़ो")
        self.assertEqual(session.audio, [])


if __name__ == "__main__":
    unittest.main()
