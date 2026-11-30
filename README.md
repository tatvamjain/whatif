# WhatIf

WhatIf opens on the first-person Circuit Bench. Add parts and wires from the toolbar,
select a wire end, then select a terminal. Use **Remove items** to take a part or
wire off the bench, or **Reset bench** to clear the circuit. Removing a part
leaves its wire ends loose for reuse. Switch between POV, Overhead and Orbit
without resetting the experiment. Earth–Moon Cricket is a separate destination.

Choose **Multimeter**, then select the red probe and a terminal. Repeat with
the black probe. The DC reading updates as you change the circuit. You can
also type or say “Measure voltage across Battery 1.” When the terminals are
on separate circuits, the display says **No shared reference**.

## Start without credentials

```sh
docker compose up --build
```

Open http://localhost:3000. The gateway is the only service exposed on the host.
It serves the lobby and routes each lab module to its own internal service:

| Service | Page | Source |
| --- | --- | --- |
| `gateway` | `/` | `src/labs/` and `src/main.tsx` |
| `circuit` | `/circuit/` | `src/circuit/` |
| `chemistry` | `/chemistry/` | `src/chemistry/` |
| `physics` | `/physics/` | `src/App.tsx` and `src/simulation/` |
| `junior` | `/junior/` | `src/junior/` |

The gateway loads the selected lab in the same page, keeping the microphone
session active when switching labs. Each lab image provides a separate
`lab.js` entry and `lab.css` at its own `/module/` endpoint. Lab components
receive navigation and voice controls from the lobby using
`src/labs/contract.ts`. The Chemistry service opens the starter bench with an
option to switch to the pH indicator experiment. Its entry is
`src/chemistry/ChemistryWorkshop.tsx`. Rebuild it with `docker compose up --build -d chemistry`.

On the Circuit Bench, click a component name to inspect its live readings.
Toggle **Current**, **Voltage**, or **Connections** to add readings and warning
markers to the scene. Try the same controls by saying “Hey WhatIf, inspect Fan 1,”
“Show current,” or “Hide overlays.” Open **Bench tools** for quick access to parts
or use **Tool shelf** to visit the 3D shelf.

The bench includes LEDs, resistor presets, and adjustable battery voltage.
Select a battery or resistor in the inspector to change its setting, or say
“Set Battery 1 to four volts” or “Set Resistor 1 to 220 ohms.” For specific wiring,
say “Connect wire 1 end A to LED 1 anode.” LED and bulb behavior uses a simplified
steady-state model.

Open **Challenges** for five circuit design and troubleshooting exercises. Use
“Start challenge two,” “Read the goal,” “Give me a hint,” “Check my work,” “Read my
score,” or “Return to free play.” For the fault diagnosis, use “Record reading”
before repairing the circuit. Each challenge offers 60 objective points, 25
design points, and 15 hint points. Hints cost 5 points each. Passing best scores
are stored in the browser, up to 500. Returning to free play restores the bench
you had before starting the challenges.
During a challenge, Gemini can inspect the bench and explain concepts. Only the
student can edit or score a challenge. Use a precise voice command for each
connection, setting, or switch, or use the existing cursor and typed controls.

For local development with hot reloading, stop Compose before using the same
port with Vite:

```sh
npm ci
npm run dev
```

Open http://localhost:3000. The circuit simulator, cursor controls and supported typed
commands work without a backend or `.env` file. Basic voice uses the browser's speech
recognition where available. Browser recognition may use the browser vendor's service.

The lobby links to Circuit Bench, Physics Lab, Chemistry Lab, and Kids Lab. Enable
hands-free once to navigate across all pages. Try “Hey WhatIf, open Physics Lab” or
“Hey WhatIf, go home.” Use the voice panel to turn the microphone off from any page.

Choose **Tool shelf** or type “Take me to the shelf.” Click a tool or its label to
add a copy to your bench. **Back to bench** restores your camera view.

For hands-free commands, choose **Enable hands-free** and allow microphone access.
The browser may download an on-device English speech pack. Say “Hey WhatIf, add a
bulb,” or say “Hey WhatIf” and follow with a command within a few seconds. Use
**Turn mic off** to end listening. Hands-free requires a browser with on-device
recognition. In Basic voice mode, wake recognition and commands stay on the device.

```sh
node --test tests/*.test.ts
npm run build
```

## Optional Gemini Live

The default Compose stack runs without the voice service. To run the optional
gateway container, use `docker compose --profile voice up --build`. To connect
it to Google Cloud, supply a project and mount server-side ADC as a read-only
file using a local Compose override with `GOOGLE_APPLICATION_CREDENTIALS`
pointing to the container path.

Use a Google Cloud project with Vertex AI access to the configured Live model and
Application Default Credentials (ADC) authorized to use that project. Keep credentials
on the server. The gateway is intended for local use and binds to loopback in this
example. Add authentication and rate limits before making it publicly accessible.

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r server/requirements.txt
gcloud auth application-default login
export GOOGLE_CLOUD_PROJECT="your-project-id"
uvicorn server.live:app --host 127.0.0.1 --port 8000 --ws-max-size 65536
```

Keep Vite running on port 3000. Choose **Gemini Live** in the speech panel on the
lobby, Physics, Chemistry, or Kids page; Circuit Bench has its own Gemini Live
controls. Press **Speak**, then pause when you finish. Try “Open the pH indicator,”
“Add oxygen with nitrogen,” “Open the counting station,” or “Read my stars.” Gemini
can inspect and control supported actions in each lab. In this mode, mic audio is
sent to Google. If the gateway is unavailable, choose **Basic voice** or use the
typed and cursor controls.
When hands-free is enabled in Gemini Live, only the command text after the wake
phrase is sent to the gateway. Hands-free uses the browser's English speech pack.
The gateway defaults to `us-central1` and `gemini-3.8-live`; see `.env.example`
for the optional shell variables. The gateway can also serve an existing production
build in `dist/` on the same origin.

```sh
python -m unittest server.test_live
```

## Deploy to Google Cloud Run

The Cloud Run `app` image serves the production lobby and lab modules from the
same FastAPI service as the Gemini Live WebSocket. The app is public, but Gemini
Live requires Firebase Google sign-in and allows up to six turns per account per
minute. The in-memory limit is scoped to one Cloud Run instance; keep
`--max 1` unless the limiter is moved to shared storage.

In the Firebase Console, add Firebase to the Google Cloud project if needed,
create a Web app, enable Google as a sign-in provider under Authentication, and
copy its public web configuration. Add the Cloud Run service domain to
Authentication's authorized domains after the first deployment.
Until Firebase Authentication and its Google provider are enabled, sign-in will
fail and Gemini Live will remain unavailable; keep `WHATIF_REQUIRE_AUTH=1` on
the public service rather than disabling the auth gate.

The following example uses the selected project and region. Create an Artifact
Registry repository and a dedicated runtime service account, then grant it
Vertex AI access:

```sh
PROJECT_ID=whatif-lab-kgywn3u8
REGION=us-central1
SERVICE=whatif
REPOSITORY=whatif
IMAGE="$REGION-docker.pkg.dev/$PROJECT_ID/$REPOSITORY/$SERVICE"
SERVICE_ACCOUNT="whatif-run@$PROJECT_ID.iam.gserviceaccount.com"

gcloud services enable run.googleapis.com artifactregistry.googleapis.com \
  firebase.googleapis.com identitytoolkit.googleapis.com aiplatform.googleapis.com \
  --project="$PROJECT_ID"
gcloud artifacts repositories create "$REPOSITORY" --repository-format=docker \
  --location="$REGION" --project="$PROJECT_ID"
gcloud iam service-accounts create whatif-run --project="$PROJECT_ID"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$SERVICE_ACCOUNT" --role=roles/aiplatform.user
gcloud auth configure-docker "$REGION-docker.pkg.dev"
```

Set the four `VITE_FIREBASE_*` shell variables from the Firebase Web app
configuration, then build and push the image. These client values are public
configuration, not service credentials.

```sh
docker build --target app -t "$IMAGE" \
  --build-arg VITE_FIREBASE_API_KEY="$VITE_FIREBASE_API_KEY" \
  --build-arg VITE_FIREBASE_AUTH_DOMAIN="$VITE_FIREBASE_AUTH_DOMAIN" \
  --build-arg VITE_FIREBASE_PROJECT_ID="$VITE_FIREBASE_PROJECT_ID" \
  --build-arg VITE_FIREBASE_APP_ID="$VITE_FIREBASE_APP_ID" .
docker push "$IMAGE"
gcloud run deploy "$SERVICE" --image="$IMAGE" --region="$REGION" \
  --project="$PROJECT_ID" --service-account="$SERVICE_ACCOUNT" \
  --allow-unauthenticated --port=8080 --memory=1Gi --cpu=1 \
  --max=1 --concurrency=2 --timeout=300 \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=$PROJECT_ID,GOOGLE_CLOUD_LOCATION=$REGION,FIREBASE_PROJECT_ID=$PROJECT_ID,WHATIF_REQUIRE_AUTH=1"
SERVICE_URL="$(gcloud run services describe "$SERVICE" --region="$REGION" \
  --project="$PROJECT_ID" --format='value(status.url)')"
gcloud run services update "$SERVICE" --region="$REGION" --project="$PROJECT_ID" \
  --update-env-vars="WHATIF_LIVE_ORIGIN=$SERVICE_URL"
```

Add the hostname from `SERVICE_URL` to Firebase Authentication's authorized
domains. The service uses its attached service account for Vertex AI; do not
mount or upload a service-account key.

### Spoken acceptance checks

Run the 10 prompts in each language with a real microphone. Start with the required
parts and reset or restore the stated wiring between cases. Check the resulting
circuit, not just the transcript. Note the delay between pressing Stop and the
bench updating. The 30-prompt set is a live-provider check.

| Expected result | English | Hindi | Hinglish |
| --- | --- | --- | --- |
| Add two wires | Add two more wires. | दो और तार रख दो। | Do aur wires add karo. |
| Add one switch | Put one switch on the bench. | मेज़ पर एक स्विच रख दो। | Bench pe ek switch rakh do. |
| Wire 2 end B connects to battery negative | Connect wire two’s B end to the battery’s negative terminal. | दूसरे तार का बी सिरा बैटरी के ऋणात्मक टर्मिनल से जोड़ो। | Wire two ka B end battery ke negative se jodo. |
| Wire 2 end B is detached | Disconnect end B of wire two. | दूसरे तार का बी सिरा निकाल दो। | Wire two ka B end nikaal do. |
| Close Switch 1, fan spins and bulb stays lit | Turn on switch one. | पहला स्विच चालू करो। | Switch one on kar do. |
| Open Switch 1, fan stops and bulb stays lit | Turn off switch one. | पहला स्विच बंद करो। | Switch one off kar do. |
| Overhead with circuit unchanged | Show me from above. | ऊपर से दिखाओ। | Upar se view dikhao. |
| POV with circuit unchanged | Back to my view. | वापस मेरे नज़रिए से दिखाओ। | Mere POV pe wapas jao. |
| Ask which bulb, with two bulbs present | Connect that bulb. | उस बल्ब को जोड़ो। | Woh bulb connect kar do. |
| From unwired parts and five wires, power both branches with only the fan switched | Power the bulb and fan from the battery, with the switch controlling only the fan. | बैटरी से दोनों चलाओ, लेकिन स्विच से सिर्फ़ पंखा चले और रुके। | Bulb aur fan dono chalao, but switch se sirf fan control ho. |
