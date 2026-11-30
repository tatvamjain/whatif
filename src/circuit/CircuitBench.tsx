import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { VIEWS } from './bench';
import { editBench, endName, partName, sameEnd, terminalName, wireNumber, wireColor, PART_NAMES, PROBES, readMeter,
  BENCH_ITEMS, OVERLAY_LAYERS, OVERLAY_NAMES, type BenchAction, type PlayableBench } from './playableBench';
import { BATTERY_RANGE, RESISTOR_PRESETS, batteryVoltage, solveCircuit, type Part, type Reading } from './sandbox';
import { useVoiceCommand } from './useVoiceCommand';
import { useGeminiLive } from './useGeminiLive';
import type { LabPageProps } from '../labs/contract';
import { VoiceAccount } from '../labs/VoiceAccount';
import { applyLiveEdit, liveSnapshot } from './liveActions';
import { currentText, flowDirection, voltageText } from './inspection';
import { CHALLENGES, challengeToolAction, parseChallengeCommand, type ChallengeAction } from './challenges';
import { SCORE_STORAGE, controlChallenge, createBenchSession, readChallengeScores, updateBenchSession } from './challengeSession';
import { ChallengesPanel } from './ChallengesPanel';
import './circuit.css';

const BenchScene = lazy(() => import('./BenchScene').then(({ BenchScene }) => ({ default: BenchScene })));
const labels = { pov: 'POV', overhead: 'Overhead', orbit: 'Orbit' } as const;
const readCircuit = /^read (?:the )?(meter|inspector|readings?)[.!?]*$/i;
const terminals = [0, 1] as const;
const commands = {
  add: 'Add a battery, a bulb, a fan, and two wires.',
  connect: 'Connect the battery to the bulb.',
  move: 'Move the wires from the bulb to the fan.',
  manual: 'Connect the red wire to the battery’s positive terminal.',
  remove: 'Remove bulb one.',
  measure: 'Measure voltage across Battery 1.',
  overhead: 'Show me from above.',
  shelf: 'Take me to the shelf.',
  current: 'Show current.',
  inspect: 'Inspect Fan 1.',
  partSettings: 'Set Battery 1 to four volts.',
  wireEnd: 'Connect wire 1 end A to LED 1 anode.',
  readings: 'Read the meter.',
  challenges: 'Show challenges.',
  lobby: 'Go home.',
  reset: 'Reset the bench.',
};

function readingLabel(part: Part, reading: Reading | undefined) {
  if (reading?.state === 'short-protected') return 'Protected';
  if (reading?.state === 'overloaded') return 'Overloaded';
  if (part.kind === 'battery') return reading?.state === 'supplying' ? 'Supplying' : reading?.state === 'receiving' ? 'Receiving current' : 'Ready';
  if (part.kind === 'switch') return part.closed ? 'Closed' : 'Open';
  if (reading?.state !== 'powered') return 'Off';
  if (part.kind === 'resistor') return 'Conducting';
  return part.kind === 'fan' ? 'Spinning' : 'On';
}

function sayCircuitMessage(message: string) {
  if (typeof SpeechSynthesisUtterance === 'undefined' || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const prompt = new SpeechSynthesisUtterance(message);
  prompt.lang = 'en-US';
  prompt.voice = window.speechSynthesis.getVoices().find(({ localService, lang }) => localService && lang.startsWith('en')) ?? null;
  window.speechSynthesis.speak(prompt);
}

function PartInspector({ part, reading, dispatch }: {
  part: Part; reading: Reading; dispatch: (action: BenchAction) => void;
}) {
  return (
    <section className="bench-inspector" aria-label="Part inspector">
      <div className="bench-inspector-header">
        <div><p>Part inspector</p><h2>{partName(part)}</h2></div>
        <button type="button" aria-label="Close inspector" onClick={() => dispatch({ type: 'inspect', partId: null })}>×</button>
      </div>
      <dl>
        <div><dt>State</dt><dd data-inspector="state">{readingLabel(part, reading)}</dd></div>
        <div><dt>Voltage</dt><dd data-inspector="voltage">{voltageText(reading.voltageV)}</dd></div>
        <div><dt>Current</dt><dd data-inspector="current">{currentText(reading.currentA)}</dd></div>
        {reading.currentA !== null && reading.currentA !== 0 && (
          <div><dt>Direction</dt><dd>{flowDirection(part, reading.currentA).label}</dd></div>
        )}
      </dl>
      {part.kind === 'battery' && (
        <label className="inspector-setting">Supply voltage
          <select aria-label="Supply voltage" value={batteryVoltage(part)}
            onChange={(event) => dispatch({ type: 'set_voltage', partId: part.id, value: Number(event.target.value) })}>
            {Array.from({ length: (BATTERY_RANGE.max - BATTERY_RANGE.min) / BATTERY_RANGE.step + 1 }, (_, index) => {
              const volts = BATTERY_RANGE.min + index * BATTERY_RANGE.step;
              return <option key={volts} value={volts}>{volts} V</option>;
            })}
          </select>
        </label>
      )}
      {part.kind === 'resistor' && (
        <label className="inspector-setting">Resistance
          <select aria-label="Resistance" value={part.ohms}
            onChange={(event) => dispatch({ type: 'set_resistance', partId: part.id, value: Number(event.target.value) })}>
            {RESISTOR_PRESETS.map((ohms) => <option key={ohms} value={ohms}>{ohms} Ω</option>)}
          </select>
        </label>
      )}
      {part.kind === 'switch' && (
        <button type="button" className="inspector-switch" aria-pressed={part.closed}
          onClick={() => dispatch({ type: 'toggle', partId: part.id })}>{part.closed ? 'Open switch' : 'Close switch'}</button>
      )}
    </section>
  );
}

function WiringControls({ bench, dispatch }: { bench: PlayableBench; dispatch: (action: BenchAction) => void }) {
  if (!bench.circuit.wires.length && !bench.meter) return null;
  return (
    <details className="circuit-examples wiring-controls">
      <summary>Wiring controls</summary>
      <div className="wiring-panel">
        <p>Select a wire end or a meter probe, then choose its terminal.</p>
        <div className="wiring-row" role="group" aria-label="Wire ends">
          {bench.circuit.wires.flatMap((wire) => terminals.map((end) => {
            const contact = wire.ends[end];
            const part = contact && bench.circuit.parts.find(({ id }) => id === contact.partId);
            const attachedTo = part && contact ? `${partName(part)} ${terminalName(part, contact.terminal)}` : 'loose';
            return (
              <button key={`${wire.id}-${end}`} type="button"
                aria-pressed={sameEnd(bench.selected, { wireId: wire.id, end })}
                onClick={() => dispatch({ type: 'select', end: { wireId: wire.id, end } })}>
                <i style={{ background: wireColor(wire.id, bench).hex }} aria-hidden="true" /> W{wireNumber(wire.id)}{endName(end)} · {attachedTo}
              </button>
            );
          }))}
        </div>
        <div className="wiring-row" role="group" aria-label="Terminals and switches">
          {bench.circuit.parts.flatMap((part) => [
            ...terminals.map((terminal) => (
              <button key={`${part.id}-${terminal}`} type="button" disabled={!bench.selected && !bench.meter?.selected}
                onClick={() => dispatch({ type: 'attach', contact: { partId: part.id, terminal } })}>
                {partName(part)} {terminalName(part, terminal)}
              </button>
            )),
            part.kind === 'switch' && (
              <button key={`${part.id}-toggle`} type="button" aria-pressed={part.closed}
                onClick={() => dispatch({ type: 'toggle', partId: part.id })}>
                {part.closed ? 'Open' : 'Close'} {partName(part)}
              </button>
            ),
          ])}
        </div>
        <button type="button" disabled={!bench.selected} onClick={() => dispatch({ type: 'detach' })}>Detach selected end</button>
      </div>
    </details>
  );
}

function MeterControls({ bench, display, dispatch }: {
  bench: PlayableBench; display: string; dispatch: (action: BenchAction) => void;
}) {
  const meter = bench.meter;
  if (!meter) return null;
  return (
    <section className="dc-meter" aria-label="DC multimeter">
      <div className="dc-meter-heading">
        <span>DC voltage</span>
        <output className="dc-meter-reading" aria-label="DC voltage reading">{display}</output>
      </div>
      <div className="dc-meter-probes">
        {PROBES.map((probe) => {
          const contact = meter[probe];
          const part = contact && bench.circuit.parts.find(({ id }) => id === contact.partId);
          return (
            <button key={probe} type="button" className={`dc-probe ${probe}`}
              aria-label={`Select ${probe} probe`} aria-pressed={meter.selected === probe}
              onClick={() => dispatch({ type: 'select_probe', probe })}>
              <strong>{probe === 'red' ? 'Red +' : 'Black −'}</strong>
              <span>{part && contact ? `${partName(part)} ${terminalName(part, contact.terminal)}` : 'Loose'}</span>
            </button>
          );
        })}
      </div>
      {meter.selected && <p className="dc-meter-hint">Click a terminal for the {meter.selected} probe.</p>}
    </section>
  );
}

export function CircuitBench({ navigation: { routeCommand, voiceAuth }, Link }: LabPageProps) {
  const [state, setState] = useState(() => {
    try { return createBenchSession(readChallengeScores(localStorage.getItem(SCORE_STORAGE))); }
    catch { return createBenchSession(readChallengeScores(null)); }
  });
  const latest = useRef(state);
  const tutorTurn = useRef(false);
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<'local' | 'live'>('local');
  const { bench, transcript, message } = state;
  const { readings, shortedBatteries, voltageBetween } = useMemo(() => solveCircuit(bench.circuit), [bench.circuit]);
  const meterReading = readMeter(bench.meter, voltageBetween);
  const inspected = bench.location === 'bench' && bench.circuit.parts.find(({ id }) => id === bench.inspectedPartId);
  const inspectedReading = inspected && readings.get(inspected.id);

  useEffect(() => {
    try { localStorage.setItem(SCORE_STORAGE, JSON.stringify(state.scores)); } catch { /* Scores stay in this session. */ }
  }, [state.scores]);

  const runChallengeAction = useCallback((action: ChallengeAction, text = '', aloud = false) => {
    const next = controlChallenge(latest.current, action, text);
    if (next.run) tutorTurn.current = true;
    latest.current = next;
    setState(next);
    if (aloud) sayCircuitMessage(next.message);
    return next;
  }, []);

  const dispatch = useCallback((action: BenchAction, tutorIfUnknown = false) => {
    const current = latest.current;
    const result = editBench(current.bench, action.type === 'command' ? { ...action, challenge: !!current.run } : action);
    if (tutorIfUnknown && result.unrecognized) return false;
    const next = updateBenchSession(current, result.bench, current.revision + Number(result.bench !== current.bench),
      result.message, action.type === 'command' ? action.text : '');
    latest.current = next;
    setState(next);
    return true;
  }, []);

  const handleLiveTool = useCallback((name: string, args: unknown) => {
    const current = latest.current;
    const { bench, revision, run, scores } = current;
    if (name === 'inspect_bench') {
      return { status: 'ok', retryable: false, message: 'Current bench.', snapshot: liveSnapshot(bench, revision),
        challenge: run && {
          number: run.index + 1, title: CHALLENGES[run.index].title, goal: CHALLENGES[run.index].goal,
          mode: 'tutor_only', result: run.result, hintsUsed: run.hintsUsed,
        }, scores };
    }
    if (run || tutorTurn.current) {
      return { status: 'tutor_only', retryable: false, message: 'The student controls the challenge. Explain a concept or offer one conceptual hint. You cannot edit, grade, spend hints, or change challenges.' };
    }
    if (name === 'navigate_lab' && args && typeof args === 'object' && 'destination' in args
      && typeof args.destination === 'string' && routeCommand(`open ${args.destination}`)) {
      return { status: 'ok', retryable: false, message: 'Opened the requested lab.' };
    }
    if (name === 'challenge_control') {
      const action = challengeToolAction(args);
      if (!action || (action.type !== 'start' && action.type !== 'catalog')
        || !args || typeof args !== 'object' || !('revision' in args) || args.revision !== revision) {
        return { status: 'invalid_argument', retryable: false, message: 'Inspect the bench first. Gemini can only list or start a challenge in free play.' };
      }
      const next = runChallengeAction(action);
      return { status: 'ok', retryable: false, message: next.message, snapshot: liveSnapshot(next.bench, next.revision) };
    }
    if (name !== 'edit_bench') return { status: 'invalid_argument', retryable: false, message: 'Unknown bench action.' };
    const result = applyLiveEdit(bench, revision, args);
    const next = updateBenchSession(current, result.bench, result.revision, result.response.message);
    latest.current = next;
    setState(next);
    return result.response;
  }, [routeCommand, runChallengeAction]);

  const runCommand = useCallback((raw: string, aloud = false, tutorIfUnknown = false) => {
    const text = raw.trim();
    if (!text || routeCommand(text)) return true;
    const challenge = parseChallengeCommand(text);
    if (challenge) {
      runChallengeAction(challenge, text, aloud || challenge.type === 'goal' || challenge.type === 'score');
      return true;
    }
    const reading = readCircuit.exec(text);
    if (reading) {
      const current = latest.current;
      const { bench } = current;
      const solution = solveCircuit(bench.circuit);
      const part = bench.circuit.parts.find(({ id }) => id === bench.inspectedPartId);
      const value = part && solution.readings.get(part.id);
      const message = reading[1].toLowerCase() === 'meter'
        ? bench.meter ? `Meter: ${readMeter(bench.meter, solution.voltageBetween).display}.` : 'Add a multimeter first.'
        : part && value ? `${partName(part)} is ${readingLabel(part, value).toLowerCase()}. Voltage: ${voltageText(value.voltageV)}. Current: ${currentText(value.currentA)}.`
          : 'Inspect a part first, or say “Read the meter.”';
      const next = { ...current, message, transcript: text };
      latest.current = next;
      setState(next);
      sayCircuitMessage(message);
      return true;
    }
    return dispatch({ type: 'command', text }, tutorIfUnknown);
  }, [dispatch, routeCommand, runChallengeAction]);
  const onLabSpeech = useRef<(text: string) => void>(() => {});
  const voice = useVoiceCommand((text) => onLabSpeech.current(text));
  const live = useGeminiLive(handleLiveTool, 'circuit', voiceAuth.getIdToken);
  const usingLive = mode === 'live';
  const browserMic = !usingLive || !!state.run;
  const recording = browserMic ? voice.listening : live.phase === 'listening';
  const liveBusy = usingLive && (live.phase === 'connecting' || live.phase === 'thinking');
  useEffect(() => {
    if (voiceAuth.configured && !voiceAuth.user) live.close();
  }, [voiceAuth.configured, voiceAuth.user]);
  useEffect(() => {
    if (state.run && live.phase === 'listening') live.close();
  }, [state.run, live]);
  onLabSpeech.current = (raw) => {
    const text = raw.trim();
    if (!text) return;
    if (!usingLive || parseChallengeCommand(text) || readCircuit.test(text)) {
      runCommand(text, true);
      return;
    }
    if (latest.current.run && runCommand(text, true, true)) {
      return;
    }
    if (liveBusy || (!browserMic && recording)) {
      return;
    }
    const next = { ...latest.current, transcript: '', message: '' };
    latest.current = next;
    setState(next);
    tutorTurn.current = !!next.run;
    void live.sendText(text);
  };

  function changeMode(next: 'local' | 'live') {
    if (mode === next) return;
    if (voice.listening) voice.toggle();
    if (next === 'local') live.close();
    setMode(next);
  }

  useEffect(() => {
    const cancelSelection = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (bench.meter?.selected) dispatch({ type: 'select_probe', probe: null });
      else if (bench.selected) dispatch({ type: 'select', end: null });
      else if (bench.inspectedPartId) dispatch({ type: 'inspect', partId: null });
    };
    window.addEventListener('keydown', cancelSelection);
    return () => window.removeEventListener('keydown', cancelSelection);
  }, [bench.selected, bench.meter?.selected, bench.inspectedPartId, dispatch]);

  function runBenchAction(action: BenchAction) {
    voice.clearMessage();
    dispatch(action);
  }

  function runManualCommand(text: string) {
    voice.clearMessage();
    runCommand(text);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    runManualCommand(input);
    setInput('');
  }

  return (
    <main className="circuit-game">
      <Suspense fallback={<div className="bench-fallback">Opening the workshop…</div>}>
        <BenchScene bench={bench} readings={readings} meterDisplay={meterReading.display} dispatch={runBenchAction} />
      </Suspense>

      <header className="circuit-top">
        <div className="circuit-title">
          <p>WhatIf</p>
          <h1>Circuit Bench</h1>
        </div>
        <div className="circuit-top-controls">
          <div className="circuit-top-tools">
          <button type="button" className="circuit-destination shelf-destination"
            onClick={() => runBenchAction({ type: 'location', location: bench.location === 'shelf' ? 'bench' : 'shelf' })}>
            {bench.location === 'shelf' ? 'Back to bench' : 'Tool shelf'}
          </button>
          <button type="button" className="circuit-destination challenge-toggle" aria-expanded={state.panel !== 'closed'}
            onClick={() => runChallengeAction({ type: state.panel !== 'closed' ? 'close' : state.run ? 'goal' : 'catalog' })}>
            {state.run ? `Challenge ${state.run.index + 1}` : 'Challenges'}
          </button>
          </div>
          <nav className="circuit-views" aria-label="Camera view">
            {VIEWS.map((view) => (
              <button key={view} type="button" aria-pressed={bench.location === 'bench' && bench.view === view}
                onClick={() => runManualCommand(view)}>{labels[view]}</button>
            ))}
          </nav>
          <div className="circuit-lab-links">
            <Link className="circuit-destination" to="lobby">Back to labs</Link>
            <Link className="circuit-destination" to="physics">Physics Lab</Link>
          </div>
        </div>
      </header>

      <div className="bench-palette" role="group" aria-label="Bench items">
        <details className="bench-tool-drawer">
          <summary><span className="shelf-grid-icon" aria-hidden="true" /> Bench tools</summary>
          <div className="bench-tool-tray">
            <div className="bench-tool-grid">
              {[...BENCH_ITEMS, 'multimeter' as const].map((kind) => (
                <button key={kind} type="button" aria-label={`Add ${kind}`} disabled={kind === 'multimeter' && Boolean(bench.meter)}
                  onClick={() => runBenchAction(kind === 'multimeter' ? { type: 'add_meter' } : { type: 'add', items: [kind] })}>
                  <span className="tool-symbol" data-tool={kind} aria-hidden="true" />
                  {kind === 'wire' ? 'Wire' : kind === 'multimeter' ? 'Multimeter' : PART_NAMES[kind]}
                </button>
              ))}
            </div>
            <p>Say <q>Add a wire</q> to pick up a tool by voice.</p>
          </div>
        </details>
        {(bench.circuit.parts.length > 0 || bench.circuit.wires.length > 0 || bench.meter) && (
          <details className="bench-remove">
            <summary>Remove items</summary>
            <div className="bench-remove-list">
              {bench.circuit.parts.map((part) => (
                <button key={part.id} type="button"
                  onClick={() => runBenchAction({ type: 'remove_part', partId: part.id })}>
                  Remove {partName(part)}
                </button>
              ))}
              {bench.circuit.wires.map((wire) => (
                <button key={wire.id} type="button"
                  onClick={() => runBenchAction({ type: 'remove_wire', wireId: wire.id })}>
                  Remove wire {wireNumber(wire.id)}
                </button>
              ))}
              {bench.meter && <button type="button" onClick={() => runBenchAction({ type: 'remove_meter' })}>Remove multimeter</button>}
            </div>
          </details>
        )}
        <button type="button" className="bench-reset" disabled={!bench.circuit.parts.length && !bench.circuit.wires.length && !bench.meter}
          onClick={() => runBenchAction({ type: 'reset' })}>Reset bench</button>
      </div>
      {bench.location === 'bench' && (
        <div className="bench-overlays" role="group" aria-label="Live overlays">
          {OVERLAY_LAYERS.map((layer) => (
            <button key={layer} type="button" aria-pressed={bench.overlays.includes(layer)}
              onClick={() => runBenchAction({ type: 'overlay', layer, visible: !bench.overlays.includes(layer) })}>{OVERLAY_NAMES[layer]}</button>
          ))}
        </div>
      )}
      {bench.location === 'bench' && bench.view === 'orbit' && <p className="orbit-hint">Drag to orbit the bench</p>}
      <ChallengesPanel session={state} dispatch={(action) => runChallengeAction(action, '', action.type === 'goal' || action.type === 'score')} />
      {inspected && inspectedReading && <PartInspector part={inspected} reading={inspectedReading} dispatch={runBenchAction} />}

      <footer className="circuit-hud">
        {bench.location === 'bench' && <MeterControls bench={bench} display={meterReading.display} dispatch={runBenchAction} />}
        {shortedBatteries.length > 0 && (
          <p className="bench-short" role="alert">Short circuit · Battery protection engaged. Move or detach a wire to restore power.</p>
        )}
        <ul className="circuit-inventory" aria-label="Component status">
          {bench.circuit.parts.map((part) => {
            const reading = readings.get(part.id);
            return (
              <li key={part.id} data-part={part.id} title={reading?.voltageV == null ? undefined
                : `${Math.abs(reading.voltageV).toFixed(2)} V${reading.currentA === null ? '' : ` · ${Math.abs(reading.currentA).toFixed(3)} A`}`}>
                <button type="button" aria-label={`Inspect ${partName(part)} from inventory`} aria-pressed={bench.inspectedPartId === part.id}
                  onClick={() => runBenchAction({ type: 'inspect', partId: part.id })}>{partName(part)}</button>
                <span className={reading?.state === 'powered' ? 'powered' : ''}>{readingLabel(part, reading)}</span>
              </li>
            );
          })}
          {bench.circuit.wires.length > 0 && <li>Wires <span>{bench.circuit.wires.length} on bench</span></li>}
        </ul>

        <div className="voice-console">
          <div className="voice-modes" role="group" aria-label="Voice mode">
            <button type="button" aria-pressed={!usingLive} onClick={() => changeMode('local')}>Basic voice</button>
            <button type="button" aria-pressed={usingLive} onClick={() => changeMode('live')}>Gemini Live</button>
          </div>
          {usingLive && <VoiceAccount auth={voiceAuth} />}
          {usingLive && state.run && <p className="challenge-tutor-note">Gemini teaches. You make the changes.</p>}
          {recording && <div className="speech-wave" aria-hidden="true"><i /><i /><i /><i /><i /></div>}
          <div className="voice-caption" role="status" aria-live="polite" aria-atomic="true">
            {usingLive && state.run && voice.listening ? (
              <><strong>Listening…</strong><small>{voice.voiceMessage || 'Name a specific bench action or ask the tutor a question.'}</small></>
            ) : usingLive && state.run && transcript && !liveBusy ? (
              <><strong>{transcript}</strong><small>{message}</small></>
            ) : usingLive ? (
              <><strong>{live.phase === 'connecting' ? 'Connecting to Gemini…' : recording ? 'Listening live…'
                : live.heard || (liveBusy ? 'Gemini is checking the bench…' : transcript || 'Ask Gemini about your circuit')}</strong>
                <small>{live.error || live.reply || (recording ? 'Speak in English, Hindi or Hinglish. The mic closes after a pause.'
                  : liveBusy ? 'Checking the latest parts and connections.'
                    : live.heard ? message || 'Ready for your next command.'
                      : state.run ? 'Try “Why might this branch have no current?”'
                        : 'Tap Speak and say “Add a bulb.” Your speech is sent to Gemini after the mic closes.')}</small>
                {!live.error && live.actionResult && <small className="live-action-result">Bench · {live.actionResult}</small>}</>
            ) : voice.listening
              ? <><strong>Listening…</strong><small>{voice.voiceMessage || 'Say what to add, connect, or view.'}</small></>
              : bench.selected
                ? <><strong>Wire {wireNumber(bench.selected.wireId)} · End {endName(bench.selected.end)} selected</strong>
                  <small>Click a terminal to connect, or press Esc to cancel.</small></>
                : <><strong>{transcript || 'Build a circuit'}</strong>
                  <small>{voice.voiceMessage || message || 'Add parts, then click a wire end and a terminal.'}</small></>}
          </div>

          <form className="voice-command" onSubmit={submit}>
            <button type="button" className={recording ? 'mic-button recording' : 'mic-button'}
              aria-label={recording || liveBusy ? 'Cancel speech' : 'Speak a command'}
              disabled={(browserMic && !voice.supported && !liveBusy)
                || (usingLive && voiceAuth.configured && (voiceAuth.loading || !voiceAuth.user))}
              onClick={() => {
                if (liveBusy) { live.close(); return; }
                if (!browserMic) {
                  if (!recording) tutorTurn.current = false;
                  live.toggle();
                }
                else {
                  if (usingLive && !voice.listening) live.preparePlayback();
                  voice.toggle();
                }
              }}>
              <span className="mic-icon" aria-hidden="true" />
              {recording || liveBusy ? 'Cancel' : 'Speak'}
            </button>
            <label className="sr-only" htmlFor="bench-command">Bench command</label>
            <input id="bench-command" value={input} onChange={(event) => setInput(event.currentTarget.value)}
              placeholder={voice.supported ? 'Or type a command' : 'Type a command'}
              autoComplete="off" maxLength={240} />
            <button type="submit" className="run-command" disabled={!input.trim()}>Run</button>
          </form>
          <div className="bench-help">
            <details className="circuit-examples">
              <summary>Example commands</summary>
              <div className="circuit-example-list">
                {Object.values(commands).map((command) => (
                  <button key={command} type="button" onClick={() => runManualCommand(command)}>{command}</button>
                ))}
              </div>
            </details>
            <WiringControls bench={bench} dispatch={runBenchAction} />
            {bench.selected && <button type="button" className="cancel-wire" onClick={() => runBenchAction({ type: 'select', end: null })}>Cancel wire</button>}
          </div>
        </div>
      </footer>
    </main>
  );
}
