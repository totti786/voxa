const QUIET_DB = -52;
const LOUD_DB = -14;

/** Turn a loudness in dB into how far a voice opens: 0 is silence, 1 is loud speech. */
export function openness(db: number): number {
  return Math.max(0, Math.min(1, (db - QUIET_DB) / (LOUD_DB - QUIET_DB)));
}

/** The same, for the linear 0–1 level that WebRTC reports for a received track. */
export function opennessFromLinear(level: number): number {
  return level > 0 ? openness(20 * Math.log10(level)) : 0;
}
