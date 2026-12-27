export interface VADOptions {
  thresholdDb: number;
  hysteresisDb: number;
  /** Loud frames in a row before it counts as speech. */
  smoothingFrames: number;
  /** Quiet frames in a row before speech is over, so pauses between words don't flicker. */
  releaseFrames: number;
}

export class VADAnalyzer {
  private analyzer: AnalyserNode;
  private dataArray: Uint8Array;
  private options: VADOptions;
  private isSpeaking = false;
  private loudFrames = 0;
  private quietFrames = 0;

  constructor(analyzer: AnalyserNode, options: Partial<VADOptions> = {}) {
    this.analyzer = analyzer;
    this.dataArray = new Uint8Array(analyzer.fftSize);
    this.options = {
      thresholdDb: options.thresholdDb ?? -45,
      hysteresisDb: options.hysteresisDb ?? 6,
      smoothingFrames: options.smoothingFrames ?? 3,
      releaseFrames: options.releaseFrames ?? 1,
    };
  }

  setThreshold(thresholdDb: number): void {
    this.options.thresholdDb = thresholdDb;
  }

  /**
   * `frames` is how many polls' worth of time has passed. Phones slow timers down
   * to one a second in the background, and speech shouldn't lag along with them.
   */
  analyze(frames = 1): boolean {
    (this.analyzer.getByteTimeDomainData as (arr: Uint8Array) => void)(this.dataArray);
    const rms = this.computeRMS(this.dataArray);
    const rmsDb = 20 * Math.log10(Math.max(rms, 1e-10));

    const thresholdOn = this.options.thresholdDb + this.options.hysteresisDb;
    const thresholdOff = this.options.thresholdDb;

    if (rmsDb > thresholdOn) {
      this.loudFrames += frames;
      this.quietFrames = 0;
    } else if (rmsDb < thresholdOff) {
      this.quietFrames += frames;
      this.loudFrames = 0;
    }

    if (this.loudFrames >= this.options.smoothingFrames) this.isSpeaking = true;
    else if (this.quietFrames >= this.options.releaseFrames) this.isSpeaking = false;

    return this.isSpeaking;
  }

  getVolumeDb(): number {
    (this.analyzer.getByteTimeDomainData as (arr: Uint8Array) => void)(this.dataArray);
    const rms = this.computeRMS(this.dataArray);
    return 20 * Math.log10(Math.max(rms, 1e-10));
  }

  private computeRMS(data: Uint8Array): number {
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const normalized = (data[i] - 128) / 128;
      sum += normalized * normalized;
    }
    return Math.sqrt(sum / data.length);
  }
}
