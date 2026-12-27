/**
 * One arm of the Voxa mark, hinged at the origin and standing upright. Tilted to
 * either side it makes the V in web/brand/mark.svg; keep the two in step.
 */
export function bladePoints(side: -1 | 1): string {
  const gap = 1.3 * side;
  return [
    [gap - 1.1, 0],
    [gap - 9.8, -92],
    [gap + 9.8, -92],
    [gap + 1.1, 0],
  ]
    .map((point) => point.join(','))
    .join(' ');
}
