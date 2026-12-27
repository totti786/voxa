export interface AudioDevice {
  deviceId: string;
  label: string;
  kind: 'audioinput' | 'audiooutput';
}

/**
 * List microphones and speakers. Browsers hide device names until microphone
 * access is granted, so with `askForNames` this briefly opens the microphone,
 * and always closes it again.
 */
export async function enumerateAudioDevices(askForNames = false): Promise<AudioDevice[]> {
  let devices = await navigator.mediaDevices.enumerateDevices();
  if (askForNames && devices.some((d) => d.kind === 'audioinput' && !d.label)) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    devices = await navigator.mediaDevices.enumerateDevices();
    stopCapture(stream);
  }
  return devices
    .filter((d) => (d.kind === 'audioinput' || d.kind === 'audiooutput') && d.deviceId)
    .map((d, i) => ({
      deviceId: d.deviceId,
      label: d.label || `${d.kind === 'audioinput' ? 'Microphone' : 'Speaker'} ${i + 1}`,
      kind: d.kind as 'audioinput' | 'audiooutput',
    }));
}

export interface CaptureOptions {
  deviceId?: string;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

export async function captureAudio(options: CaptureOptions = {}): Promise<MediaStream> {
  const constraints: MediaStreamConstraints = {
    audio: {
      deviceId: options.deviceId ? { exact: options.deviceId } : undefined,
      echoCancellation: options.echoCancellation ?? true,
      noiseSuppression: options.noiseSuppression ?? true,
      autoGainControl: options.autoGainControl ?? true,
    } as MediaTrackConstraints,
    video: false,
  };

  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    // The chosen microphone was unplugged: use whatever is there instead.
    const gone = err instanceof Error && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError');
    if (options.deviceId && gone) return captureAudio({ ...options, deviceId: undefined });
    throw err;
  }
}

export function stopCapture(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}
