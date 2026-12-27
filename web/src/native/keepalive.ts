import { registerPlugin } from '@capacitor/core';

export interface KeepAliveOptions {
  room: string;
  keepScreenOn: boolean;
}

interface VoiceCallKeepAlivePlugin {
  start(options: KeepAliveOptions): Promise<void>;
  stop(): Promise<void>;
}

const VoiceCallKeepAlive = registerPlugin<VoiceCallKeepAlivePlugin>('VoiceCallKeepAlive');

/** Tell Android a call is going on. Can be called again when something about it changes. */
export async function startKeepAlive(options: KeepAliveOptions): Promise<void> {
  try {
    await VoiceCallKeepAlive.start(options);
  } catch (_) {
    // Not running in Capacitor (web browser) — no-op
  }
}

export async function stopKeepAlive(): Promise<void> {
  try {
    await VoiceCallKeepAlive.stop();
  } catch (_) {
    // Not running in Capacitor (web browser) — no-op
  }
}
