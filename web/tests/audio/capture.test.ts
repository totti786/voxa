import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureAudio, enumerateAudioDevices, stopCapture } from '../../src/audio/capture.js';

describe('audio capture', () => {
  const mockTrack = { stop: vi.fn(), kind: 'audio' };
  const mockStream = { getTracks: () => [mockTrack] };

  beforeEach(() => {
    global.navigator.mediaDevices = {
      getUserMedia: vi.fn().mockResolvedValue(mockStream as unknown as MediaStream),
      enumerateDevices: vi.fn().mockResolvedValue([
        { deviceId: 'default', label: 'Default', kind: 'audioinput' },
        { deviceId: 'speaker', label: 'Speaker', kind: 'audiooutput' },
      ]),
    } as unknown as MediaDevices;
    vi.clearAllMocks();
  });

  it('captures audio with default constraints', async () => {
    const stream = await captureAudio();
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        deviceId: undefined,
      },
      video: false,
    });
    expect(stream).toBe(mockStream);
  });

  it('captures audio with custom device', async () => {
    await captureAudio({ deviceId: 'mic-1' });
    const call = (navigator.mediaDevices.getUserMedia as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[0].audio.deviceId).toEqual({ exact: 'mic-1' });
  });

  it('stops all tracks', () => {
    stopCapture(mockStream as unknown as MediaStream);
    expect(mockTrack.stop).toHaveBeenCalled();
  });

  it('closes the microphone again after opening it just to read device names', async () => {
    const enumerate = navigator.mediaDevices.enumerateDevices as unknown as ReturnType<typeof vi.fn>;
    enumerate.mockResolvedValueOnce([{ deviceId: 'mic-1', label: '', kind: 'audioinput' }]);
    enumerate.mockResolvedValueOnce([{ deviceId: 'mic-1', label: 'USB mic', kind: 'audioinput' }]);
    expect(await enumerateAudioDevices(true)).toEqual([{ deviceId: 'mic-1', label: 'USB mic', kind: 'audioinput' }]);
    expect(mockTrack.stop).toHaveBeenCalledTimes(1);
  });

  it('does not open the microphone to list devices unless asked for names', async () => {
    await enumerateAudioDevices();
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it('uses another microphone when the remembered one is gone', async () => {
    const getUserMedia = navigator.mediaDevices.getUserMedia as unknown as ReturnType<typeof vi.fn>;
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'OverconstrainedError' }));
    expect(await captureAudio({ deviceId: 'unplugged' })).toBe(mockStream);
    expect(getUserMedia.mock.calls[1][0].audio.deviceId).toBeUndefined();
  });

  it('does not retry when microphone access was refused', async () => {
    const getUserMedia = navigator.mediaDevices.getUserMedia as unknown as ReturnType<typeof vi.fn>;
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await expect(captureAudio({ deviceId: 'mic-1' })).rejects.toThrow('no');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
});
