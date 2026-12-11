// Pure layout rules (unit-tested).
/** The 3D view always keeps at least this much width (or half the window on small screens). */
export const MIN_STAGE = 720, MIN_SIDE = 340, EXPANDED_SIDE = 900, DEFAULT_SIDE = 440;
export function sideWidthFor(want: number, viewport: number) {
  const maxSide = Math.max(MIN_SIDE, viewport - 6 - Math.min(MIN_STAGE, Math.round(viewport * 0.5)));
  return Math.round(Math.min(Math.max(want, MIN_SIDE), maxSide));
}

