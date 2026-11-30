import { useEffect, useState, type FormEvent } from 'react';
import { useVoiceCommand } from '../circuit/useVoiceCommand';
import { useGeminiLive } from '../circuit/useGeminiLive';
import { LabLink, useLabNavigation } from './Navigation';
import { VoiceAccount } from './VoiceAccount';
import type { Destination } from './routes';
import './lobby.css';

const labs = [
  { to: 'circuit', title: 'Circuit Bench', description: 'Wire a circuit, power a bulb, and test it with a multimeter.' },
  { to: 'chemistry', title: 'Chemistry Lab', description: 'Explore the starter workbench or compare samples with a pH indicator.' },
  { to: 'physics', title: 'Physics Lab', description: 'Play cricket on Earth and the Moon. See what gravity changes.' },
  { to: 'junior', title: 'Kids Lab', description: 'Explore playful stations for letters, counting, colors, and more.' },
] satisfies { to: Exclude<Destination, 'lobby'>; title: string; description: string }[];

function VoiceNavigation() {
  const { destination, labVoice, routeCommand, voiceMessage, voiceAuth } = useLabNavigation();
  const [text, setText] = useState('');
  const [hint, setHint] = useState('');
  const [mode, setMode] = useState<'basic' | 'gemini'>('basic');
  const voice = useVoiceCommand(run);
  const live = useGeminiLive(handleTool, destination, voiceAuth.getIdToken);
  const usingLive = mode === 'gemini';
  const active = usingLive ? live.phase !== 'idle' : voice.listening;
  const examples = { lobby: 'Open Circuit Bench', circuit: 'Add a bulb', chemistry: 'Open the pH indicator', physics: 'Launch the ball', junior: 'Open the counting station' };
  const example = examples[destination];

  useEffect(() => {
    if (voiceAuth.configured && !voiceAuth.user) live.close();
  }, [voiceAuth.configured, voiceAuth.user]);

  function run(command: string) {
    if (routeCommand(command)) { setHint(''); return; }
    setHint(labVoice()?.command(command) ?? `Try “${example}” or “Go home.”`);
  }

  function handleTool(name: string, args: unknown) {
    const accepted = (message: string) => ({ status: 'ok', retryable: false, message });
    const rejected = { status: 'invalid_argument', retryable: false, message: 'That action is unavailable in the current lab. Ask the student to clarify.' };
    if (name === 'navigate_lab' && args && typeof args === 'object' && 'destination' in args
      && typeof args.destination === 'string' && routeCommand(`open ${args.destination}`)) return accepted('Opened the requested lab.');
    const handler = labVoice();
    if (name === 'inspect_lab') return { ...accepted('Current lab.'), snapshot: { lab: destination, ...handler?.inspect() } };
    if (name !== 'control_lab' || !handler || !args || typeof args !== 'object' || !('action' in args) || typeof args.action !== 'string') return rejected;
    const target = 'target' in args ? args.target : undefined;
    const value = 'value' in args ? args.value : undefined;
    if ((target !== undefined && (typeof target !== 'string' || target.length > 160))
      || (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value)))) return rejected;
    const message = handler.apply({ action: args.action, target, value });
    if (!message) return rejected;
    setHint(message);
    return accepted(message);
  }

  function changeMode(next: typeof mode) {
    if (next === mode) return;
    if (voice.listening) voice.toggle();
    live.close();
    voice.clearMessage();
    setHint('');
    setMode(next);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!text.trim()) return;
    voice.clearMessage();
    run(text.trim());
    setText('');
  }

  return (
    <section className="lab-voice" aria-label="Lab speech controls">
      <div className="lab-voice-state" role="status">
        <span className="lab-voice-indicator" aria-hidden="true" data-phase={active ? 'listening' : 'idle'} />
        <div>
          <strong>{usingLive && live.phase === 'thinking' ? 'Gemini is working…'
            : usingLive && live.phase === 'connecting' ? 'Opening microphone…'
              : active ? 'Listening…' : 'Speech controls'}</strong>
          <p>{(usingLive ? live.error || live.actionResult || live.reply || live.heard : voice.voiceMessage)
            || hint || voiceMessage || (active ? 'Speak naturally. The mic closes after a pause.' : `Tap Speak and say “${example}.”`)}</p>
        </div>
      </div>
      <div className="lab-voice-modes" role="group" aria-label="Speech mode">
        <button type="button" aria-pressed={!usingLive} onClick={() => changeMode('basic')}>Basic speech</button>
        <button type="button" aria-pressed={usingLive} onClick={() => changeMode('gemini')}>Gemini Live</button>
      </div>
      {usingLive && <VoiceAccount auth={voiceAuth} />}
      <button type="button" className="lab-voice-speak"
        disabled={(!usingLive && !voice.supported) || (usingLive && voiceAuth.configured && (voiceAuth.loading || !voiceAuth.user))}
        onClick={() => {
        setHint('');
        if (usingLive) live.toggle();
        else voice.toggle();
      }}>{active ? 'Cancel' : 'Speak'}</button>
      {usingLive && <small className="lab-voice-network">Audio is sent to Gemini after you finish speaking.</small>}
      <details className="lab-voice-type">
        <summary>Type a command</summary>
        <form onSubmit={submit}>
          <label className="lab-visually-hidden" htmlFor="lab-navigation-command">Lab command</label>
          <input id="lab-navigation-command" placeholder={`Try “${example}”`} value={text} maxLength={160}
            onChange={(event) => setText(event.currentTarget.value)} />
          <button type="submit" disabled={!text.trim()}>Go</button>
        </form>
      </details>
    </section>
  );
}

export function LabLobby() {
  return (
    <main className="lobby">
      <header className="lobby-header">
        <div className="lobby-brand" aria-label="WhatIf"><span aria-hidden="true" className="lobby-brand-mark">?</span>WhatIf</div>
        <LabLink to="junior" className="lab-home-link">Kids Lab</LabLink>
      </header>
      <div className="lobby-intro">
        <h1>What will you<br className="lobby-break" /> <em>experiment</em> with today?</h1>
        <p>Pick a lab and try an experiment.</p>
      </div>
      <VoiceNavigation />
      <nav className="lobby-labs" aria-label="Choose a lab">
        {labs.map(({ to, title, description }) => (
          <LabLink key={to} to={to} className={`lobby-card lobby-card-${to}`} aria-label={`Open ${title}`}>
            <span className="lobby-card-art" aria-hidden="true" />
            <span className="lobby-card-body">
              <span className="lobby-card-title">{title}</span>
              <span className="lobby-card-description">{description}</span>
              <span className="lobby-card-action">Enter lab</span>
            </span>
          </LabLink>
        ))}
      </nav>
    </main>
  );
}

export function LabNavigationBar() {
  return (
    <div className="lab-navigation-bar">
      <LabLink to="lobby" className="lab-home-link">Back to labs</LabLink>
      <VoiceNavigation />
    </div>
  );
}
