import { bladePoints } from './brand.js';

/**
 * The voice shape: Voxa's V, hinged at the point. At rest it is the logo. The
 * louder the voice, the wider the arms open, and each blade behind follows a
 * little later, so speech spreads out like a fan. Muted, it folds shut.
 */
const BLADES = 6;
const BLADE_DELAY_MS = 55;
const HISTORY_MS = BLADES * BLADE_DELAY_MS + 100;
const FOLDED = 1.5;
const REST = 19;
const OPEN = 80;
const SETTLED = 0.002;

const RISE_MS = 45;
const FALL_MS = 190;

/** How far each side swings, in degrees from upright, for a voice this open. */
export function fanAngle(openness: number, folded = false): number {
  if (folded) return FOLDED;
  return REST + (OPEN - REST) * Math.pow(Math.max(0, Math.min(1, openness)), 0.8);
}

export class VoiceFan {
  readonly el: SVGSVGElement;
  private readonly blades: Array<[SVGElement, SVGElement]> = [];
  private readonly history: Array<{ at: number; angle: number }> = [];
  private readonly drawn: number[] = [];
  private smoothed = 0;
  private angle = REST;
  private lastTick = 0;
  private folded = false;

  constructor() {
    const ns = 'http://www.w3.org/2000/svg';
    this.el = document.createElementNS(ns, 'svg');
    this.el.setAttribute('class', 'fan');
    this.el.setAttribute('viewBox', '-50 -100 100 100');
    this.el.setAttribute('preserveAspectRatio', 'xMidYMax meet');
    this.el.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < BLADES; i++) {
      const group = document.createElementNS(ns, 'g');
      // The back blade nearly melts into the panel; the front one is the full tint.
      group.setAttribute('fill-opacity', String(0.16 + (0.84 * i) / (BLADES - 1)));
      const blade = (side: -1 | 1) => {
        const polygon = document.createElementNS(ns, 'polygon');
        polygon.setAttribute('points', bladePoints(side));
        group.append(polygon);
        return polygon;
      };
      this.blades.push([blade(-1), blade(1)]);
      this.el.append(group);
    }
    this.draw(performance.now());
  }

  setFolded(folded: boolean): void {
    this.folded = folded;
  }

  /** Advance to `now` for a voice at `level`. Returns whether it is still moving. */
  tick(level: number, now: number): boolean {
    const dt = Math.min(100, this.lastTick ? now - this.lastTick : 16);
    this.lastTick = now;
    const target = this.folded ? 0 : level;
    this.smoothed += (target - this.smoothed) * (1 - Math.exp(-dt / (target > this.smoothed ? RISE_MS : FALL_MS)));
    const goal = fanAngle(this.smoothed, this.folded);
    // Folding and unfolding glide; speech itself is already smooth.
    this.angle += (goal - this.angle) * (1 - Math.exp(-dt / 40));

    this.history.push({ at: now, angle: this.angle });
    while (this.history.length > 2 && this.history[0].at < now - HISTORY_MS) this.history.shift();
    const moving = this.draw(now);
    return moving || this.smoothed > SETTLED || Math.abs(goal - this.angle) > 0.05;
  }

  private angleAt(time: number): number {
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].at <= time) return this.history[i].angle;
    }
    return this.history[0]?.angle ?? this.angle;
  }

  private draw(now: number): boolean {
    let moved = false;
    for (let i = 0; i < BLADES; i++) {
      const angle = this.angleAt(now - (BLADES - 1 - i) * BLADE_DELAY_MS);
      if (Math.abs((this.drawn[i] ?? -1) - angle) < 0.02) continue;
      this.drawn[i] = angle;
      moved = true;
      this.blades[i][0].setAttribute('transform', `rotate(${(-angle).toFixed(2)})`);
      this.blades[i][1].setAttribute('transform', `rotate(${angle.toFixed(2)})`);
    }
    return moved;
  }
}
