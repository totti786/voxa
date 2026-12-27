export interface AudioGraph {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  inputGain: GainNode;
  /** Present only while the gate is switched on and its worklet has loaded. */
  gate: AudioWorkletNode | null;
  gateWanted: boolean;
  compressor: DynamicsCompressorNode;
  analyzer: AnalyserNode;
  destination: MediaStreamAudioDestinationNode;
  outputStream: MediaStream;
  keepalive: OscillatorNode;          // silent oscillator to prevent AudioContext suspension
  keepaliveGain: GainNode;            // gain node at 0 to silence the keepalive
  _unloaded: boolean;
}

const SILENT_HZ = 20;  // sub-audible frequency

export function createAudioGraph(inputStream: MediaStream): AudioGraph {
  const context = new AudioContext({ sampleRate: 48000 });
  const source = context.createMediaStreamSource(inputStream);

  const inputGain = context.createGain();
  inputGain.gain.value = 1.0;

  // Compressor
  const compressor = context.createDynamicsCompressor();
  compressor.threshold.value = -24;
  compressor.knee.value = 30;
  compressor.ratio.value = 12;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;

  // Analyzer for VU meter / VAD
  const analyzer = context.createAnalyser();
  analyzer.fftSize = 1024;
  analyzer.smoothingTimeConstant = 0.8;

  // Destination for processed stream
  const destination = context.createMediaStreamDestination();

  source.connect(inputGain);
  inputGain.connect(compressor);
  compressor.connect(analyzer);
  analyzer.connect(destination);

  // --- Keepalive oscillator to prevent AudioContext suspension on mobile ---
  // A silent, sub-audible oscillator keeps the audio graph "active" so the
  // browser doesn't consider it idle and suspend/kill the mic.
  const keepaliveGain = context.createGain();
  keepaliveGain.gain.value = 0;  // silent

  const keepalive = context.createOscillator();
  keepalive.type = 'sine';
  keepalive.frequency.value = SILENT_HZ;
  keepalive.connect(keepaliveGain);
  keepaliveGain.connect(context.destination);
  keepalive.start();

  return {
    context,
    source,
    inputGain,
    gate: null,
    gateWanted: false,
    compressor,
    analyzer,
    destination,
    outputStream: destination.stream,
    keepalive,
    keepaliveGain,
    _unloaded: false,
  };
}

export function setInputGain(graph: AudioGraph, gain: number): void {
  graph.inputGain.gain.value = Math.max(0, Math.min(2, gain));
}

/**
 * Switch the noise gate on or off, or move its threshold. The meter reads the
 * signal before the gate, so the threshold can be set by eye while it is closed.
 */
export async function setNoiseGate(graph: AudioGraph, enabled: boolean, thresholdDb: number): Promise<void> {
  graph.gateWanted = enabled;
  if (graph.gate) {
    if (enabled) {
      graph.gate.port.postMessage({ thresholdDb });
      return;
    }
    graph.analyzer.disconnect();
    graph.gate.disconnect();
    graph.gate = null;
    graph.analyzer.connect(graph.destination);
    return;
  }
  if (!enabled || !graph.context.audioWorklet) return;

  await graph.context.audioWorklet.addModule('/gate-worklet.js');
  // Closed, switched off or already added while the module was loading.
  if (graph._unloaded || !graph.gateWanted || graph.gate) return;
  graph.gate = new AudioWorkletNode(graph.context, 'voxa-gate', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { thresholdDb },
  });
  graph.analyzer.disconnect();
  graph.analyzer.connect(graph.gate);
  graph.gate.connect(graph.destination);
}

export function closeAudioGraph(graph: AudioGraph): void {
  if (graph._unloaded) return;
  graph._unloaded = true;

  try { graph.keepalive.stop(); } catch (_) { /* already stopped */ }
  graph.keepalive.disconnect();
  graph.keepaliveGain.disconnect();
  graph.source.disconnect();
  graph.inputGain.disconnect();
  graph.gate?.disconnect();
  graph.compressor.disconnect();
  graph.analyzer.disconnect();
  graph.destination.disconnect();
  graph.context.close();
}

/**
 * Set up Media Session API to tell the browser we're a communication app.
 * This helps prevent aggressive audio suspension on mobile.
 */
export function setupMediaSession(roomId: string, controls: { toggleMute(): void; leave(): void }): void {
  if (!('mediaSession' in navigator)) return;

  navigator.mediaSession.metadata = new MediaMetadata({
    title: roomId,
    artist: 'Voxa',
    artwork: [
      { src: '/icon.png', sizes: '192x192', type: 'image/png' },
    ],
  });

  navigator.mediaSession.playbackState = 'playing';

  // Declare ourselves as a voice app so the OS knows to keep audio alive
  try {
    (navigator as any).mediaSession?.setMicrophoneActive?.(true);
  } catch (_) { /* not supported everywhere */ }

  setSessionAction('togglemicrophone', controls.toggleMute);
  setSessionAction('hangup', controls.leave);
}

function setSessionAction(action: string, handler: (() => void) | null): void {
  try {
    navigator.mediaSession.setActionHandler(action as MediaSessionAction, handler);
  } catch (_) { /* this browser has no such button */ }
}

export function teardownMediaSession(): void {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.playbackState = 'none';
  navigator.mediaSession.metadata = null;
  setSessionAction('togglemicrophone', null);
  setSessionAction('hangup', null);
}
