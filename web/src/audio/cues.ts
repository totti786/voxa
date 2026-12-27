/** Short sounds for things you'd otherwise miss while looking elsewhere. */
export type Cue = 'join' | 'leave' | 'mute' | 'unmute' | 'message';

const NOTES: Record<Cue, Array<[frequency: number, at: number]>> = {
  join: [[392, 0], [587, 0.09]],
  leave: [[587, 0], [392, 0.09]],
  mute: [[330, 0]],
  unmute: [[494, 0]],
  message: [[784, 0]],
};

const NOTE_SECONDS = 0.16;
const LOUDNESS = 0.07;

let context: AudioContext | null = null;

export function playCue(cue: Cue): void {
  if (typeof AudioContext === 'undefined') return;
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') void context.resume();
    for (const [frequency, at] of NOTES[cue]) {
      const start = context.currentTime + at;
      const tone = context.createOscillator();
      const envelope = context.createGain();
      tone.type = 'triangle';
      tone.frequency.value = frequency;
      envelope.gain.setValueAtTime(0, start);
      envelope.gain.linearRampToValueAtTime(LOUDNESS, start + 0.012);
      envelope.gain.exponentialRampToValueAtTime(0.0001, start + NOTE_SECONDS);
      tone.connect(envelope).connect(context.destination);
      tone.start(start);
      tone.stop(start + NOTE_SECONDS);
    }
  } catch (err) {
    console.warn('[AUDIO] Cue failed:', err);
  }
}
