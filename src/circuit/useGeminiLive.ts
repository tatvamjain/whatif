import { useEffect, useRef, useState } from 'react';
import workletUrl from './pcm-worklet.js?url&no-inline';

type Phase = 'idle' | 'connecting' | 'listening' | 'thinking';
type LiveStatus = { phase: Phase; heard: string; reply: string; error: string; actionResult: string };
type ToolResult = { status: string; message: string };
type Tool = (name: string, args: unknown) => ToolResult;
type Capture = { stream: MediaStream; source: MediaStreamAudioSourceNode; node: AudioWorkletNode;
  sink: GainNode; timer: number; started: number; lastSpeech: number; speechFrames: number;
  noise: number; packets: ArrayBuffer[]; flushTimer?: number };
const listenLimit = 14_000;
const silenceLimit = 950;
const initialSilenceLimit = 5_000;

const initial: LiveStatus = { phase: 'idle', heard: '', reply: '', error: '', actionResult: '' };
const genericError = 'Gemini Live is unavailable. Cursor, typed commands and basic voice are still available.';

function appendText(current: string, chunk: string) {
  return (chunk.startsWith(current) ? chunk : current + chunk).slice(0, 1600);
}

class LiveVoice {
  private status = initial;
  private socket: WebSocket | null = null;
  private audio: AudioContext | null = null;
  private capture: Capture | null = null;
  private generation = 0;
  private workletLoaded = false;
  private playbackTime = 0;
  private sources = new Set<AudioBufferSourceNode>();
  private toolResults = new Map<string, ToolResult>();
  private textTimer?: number;

  constructor(
    private publish: (status: LiveStatus) => void,
    private tool: Tool,
    private scope: string,
    private getIdToken?: () => Promise<string | undefined>,
  ) {}

  private update(update: Partial<LiveStatus>) {
    this.status = { ...this.status, ...update };
    this.publish(this.status);
  }

  private dispatch(message: object) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private haltPlayback() {
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.playbackTime = 0;
  }

  private play(bytes: ArrayBuffer) {
    if (!this.audio || bytes.byteLength < 2 || bytes.byteLength % 2) return;
    const samples = new DataView(bytes);
    const buffer = this.audio.createBuffer(1, bytes.byteLength / 2, 24_000);
    const output = buffer.getChannelData(0);
    for (let i = 0; i < output.length; i += 1) output[i] = samples.getInt16(i * 2, true) / 32768;
    const source = this.audio.createBufferSource();
    source.buffer = buffer;
    source.connect(this.audio.destination);
    const when = Math.max(this.audio.currentTime + 0.02, this.playbackTime);
    source.start(when);
    this.playbackTime = when + buffer.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
  }

  private message(data: string | ArrayBuffer) {
    if (data instanceof ArrayBuffer) {
      this.play(data);
      return;
    }
    const event = JSON.parse(data);
    if (!event || typeof event !== 'object') return;
    if (event.type === 'heard' && typeof event.text === 'string') this.update({ heard: appendText(this.status.heard, event.text) });
    if (event.type === 'reply' && typeof event.text === 'string') this.update({ reply: appendText(this.status.reply, event.text) });
    if (event.type === 'turn_done') {
      window.clearTimeout(this.textTimer);
      this.update({ phase: 'idle', actionResult: this.status.actionResult || 'No bench changes this turn.' });
    }
    if (event.type === 'tool' && this.status.phase === 'thinking' && typeof event.id === 'string' && typeof event.name === 'string') {
      const result = this.toolResults.get(event.id) ?? this.tool(event.name, event.args);
      this.toolResults.set(event.id, result);
      if (event.name !== 'inspect_bench' && event.name !== 'inspect_lab') this.update({ actionResult: result.message });
      this.dispatch({ type: 'tool_result', id: event.id, result });
    }
  }

  private async connect(generation: number) {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    let configuration: { configured?: boolean; message?: string; authRequired?: boolean };
    try {
      const response = await fetch('/api/live/status', { signal: AbortSignal.timeout(4_000), cache: 'no-store' });
      if (!response.ok) throw new Error();
      configuration = await response.json();
    } catch {
      throw new Error('The optional Gemini gateway is off. Cursor, typed commands and basic voice are still available.');
    }
    if (generation !== this.generation) return;
    if (!configuration.configured) throw new Error(configuration.message || genericError);
    const token = configuration.authRequired ? await this.getIdToken?.() : undefined;
    if (configuration.authRequired && !token) throw new Error('Sign in with Google before using Gemini Live.');

    const url = new URL('/api/live/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('lab', this.scope);
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.toolResults.clear();
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      const timer = window.setTimeout(() => reject(new Error('Gemini Live did not connect in time.')), 12_000);
      const fail = (message: string) => {
        window.clearTimeout(timer);
        if (!ready) reject(new Error(message));
        else if (this.socket === socket) this.shutdown(message);
      };
      socket.onopen = () => {
        if (token) socket.send(JSON.stringify({ type: 'auth', token }));
      };
      socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (this.socket !== socket) return;
        try {
          if (typeof event.data === 'string') {
            const packet = JSON.parse(event.data);
            if (packet.type === 'error') { fail(packet.message || genericError); return; }
            if (packet.type === 'ready' && !ready) {
              ready = true;
              window.clearTimeout(timer);
              resolve();
              return;
            }
          }
          this.message(event.data);
        } catch {
          fail(genericError);
        }
      };
      socket.onerror = () => fail(genericError);
      socket.onclose = () => fail('Gemini Live disconnected. Your bench is still available.');
    });
  }

  preparePlayback() {
    if (!window.AudioContext) return;
    const audio = this.audio ??= new AudioContext();
    void audio.resume().catch(() => undefined);
  }

  async sendText(text: string) {
    if (this.status.phase !== 'idle') return;
    this.update({ ...initial, phase: 'connecting', heard: text });
    this.haltPlayback();
    const generation = ++this.generation;
    try {
      await this.connect(generation);
      if (generation !== this.generation) return;
      this.update({ phase: 'thinking' });
      this.dispatch({ type: 'text', text });
      this.textTimer = window.setTimeout(() => {
        this.shutdown('Gemini did not finish the command in time. Check the bench before trying again.');
      }, 30_000);
    } catch (error) {
      if (generation === this.generation) this.shutdown(error instanceof Error ? error.message : genericError);
    }
  }

  async start() {
    if (this.status.phase !== 'idle') return;
    this.update({ phase: 'connecting', heard: '', reply: '', error: '', actionResult: '' });
    this.haltPlayback();
    const generation = ++this.generation;
    let stream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) throw new Error('Live microphone audio requires a supported browser on localhost or HTTPS.');
      const audio = this.audio ??= new AudioContext();
      await audio.resume();
      if (generation !== this.generation) return;
      if (!this.workletLoaded) {
        await audio.audioWorklet.addModule(workletUrl);
        if (generation !== this.generation) return;
        this.workletLoaded = true;
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (generation !== this.generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const source = audio.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(audio, 'bench-pcm', { channelCount: 1 });
      const sink = audio.createGain();
      sink.gain.value = 0;
      const capture: Capture = { stream, source, node, sink, started: performance.now(), lastSpeech: 0,
        speechFrames: 0, noise: 0.003, packets: [], timer: 0 };
      this.capture = capture;
      node.port.onmessage = (event: MessageEvent) => {
        if (this.capture !== capture) return;
        if (event.data === 'finished') { void this.finish(capture); return; }
        if (event.data instanceof ArrayBuffer) this.capturePacket(capture, event.data);
      };
      node.onprocessorerror = () => this.shutdown('The microphone stream failed. Try again or use local controls.');
      source.connect(node).connect(sink).connect(audio.destination);
      capture.timer = window.setInterval(() => {
        const now = performance.now();
        if (!capture.lastSpeech && now - capture.started >= initialSilenceLimit) {
          this.shutdown('I didn’t hear speech. Tap Speak to try again.');
        } else if (capture.lastSpeech && (now - capture.lastSpeech >= silenceLimit || now - capture.started >= listenLimit)) {
          this.stop();
        }
      }, 100);
      this.update({ phase: 'listening' });
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      if (generation !== this.generation) return;
      this.shutdown(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Microphone permission was denied. You can still use local controls.'
        : error instanceof Error ? error.message : genericError);
    }
  }

  private capturePacket(capture: Capture, packet: ArrayBuffer) {
    capture.packets.push(packet);
    if (this.status.phase !== 'listening') return;
    const samples = new Int16Array(packet);
    let energy = 0;
    for (const sample of samples) energy += (sample / 32768) ** 2;
    const level = Math.sqrt(energy / samples.length);
    const threshold = Math.max(0.009, Math.min(0.045, capture.noise * 3 + 0.003));
    if (level >= threshold) {
      capture.speechFrames += 1;
      if (capture.speechFrames >= 2 || capture.lastSpeech) capture.lastSpeech = performance.now();
    } else {
      capture.speechFrames = 0;
      if (!capture.lastSpeech) capture.noise = capture.noise * 0.97 + level * 0.03;
    }
    if (!capture.lastSpeech && capture.packets.length > 8) capture.packets.shift();
  }

  private stop() {
    const capture = this.capture;
    if (!capture || this.status.phase !== 'listening') return;
    window.clearInterval(capture.timer);
    this.update({ phase: 'thinking' });
    capture.stream.getTracks().forEach((track) => track.stop());
    capture.node.port.postMessage('finish');
    capture.flushTimer = window.setTimeout(() => void this.finish(capture), 150);
  }

  private stopCapture() {
    const capture = this.capture;
    if (!capture) return;
    this.capture = null;
    window.clearInterval(capture.timer);
    window.clearTimeout(capture.flushTimer);
    capture.stream.getTracks().forEach((track) => track.stop());
    capture.node.port.onmessage = null;
    capture.source.disconnect();
    capture.node.disconnect();
    capture.sink.disconnect();
  }

  private async finish(capture: Capture) {
    if (this.capture !== capture) return;
    const { packets } = capture;
    this.stopCapture();
    const generation = this.generation;
    try {
      await this.connect(generation);
      if (generation !== this.generation || this.socket?.readyState !== WebSocket.OPEN) return;
      this.toolResults.clear();
      this.dispatch({ type: 'start' });
      for (const packet of packets) this.socket.send(packet);
      this.dispatch({ type: 'end' });
      this.textTimer = window.setTimeout(() => {
        this.shutdown('Gemini did not finish the command in time. Check the lab before trying again.');
      }, 30_000);
    } catch (error) {
      if (generation === this.generation) this.shutdown(error instanceof Error ? error.message : genericError);
    }
  }

  shutdown(error = '', publish = true) {
    ++this.generation;
    window.clearTimeout(this.textTimer);
    this.stopCapture();
    this.haltPlayback();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.workletLoaded = false;
    if (this.audio) void this.audio.close().catch(() => undefined);
    this.audio = null;
    if (publish) this.update({ phase: 'idle', error });
  }
}

export function useGeminiLive(tool: Tool, scope = 'circuit', getIdToken?: () => Promise<string | undefined>) {
  const [status, setStatus] = useState(initial);
  const client = useRef<LiveVoice | null>(null);
  const latestTool = useRef(tool);
  latestTool.current = tool;
  useEffect(() => () => { client.current?.shutdown('', false); client.current = null; }, [scope]);

  function session() {
    return client.current ??= new LiveVoice(setStatus, (name, args) => latestTool.current(name, args), scope, getIdToken);
  }

  function toggle() {
    const current = session();
    if (status.phase !== 'idle') current.shutdown();
    else void current.start();
  }

  function close() {
    client.current?.shutdown();
    setStatus(initial);
  }

  function preparePlayback() {
    session().preparePlayback();
  }

  function sendText(text: string) {
    return session().sendText(text);
  }

  return { ...status, toggle, close, preparePlayback, sendText };
}
