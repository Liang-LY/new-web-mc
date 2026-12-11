import { describe, expect, it } from 'vitest';
import { solveDropPitch } from '../../src/server/mcp/actions';

describe('solveDropPitch (vanilla pre-move dropItem gravity + mouth+floor centering)', () => {
  it('clears crucible/pool y+1.12 rim and lands inside target center across 1.8..3.0 blocks', () => {
    const eyeY = 101.62;
    for (const dist of [1.8, 2.064, 2.5, 3.0]) {
      const res = solveDropPitch(eyeY, dist, 100.55, 101.12);
      expect(res.pitchDeg).toBeLessThan(0);
      expect(res.yRim).not.toBeNull();
      expect(res.yRim!).toBeGreaterThanOrEqual(101.12);
      expect(Math.abs(res.hLand - dist)).toBeLessThan(0.25);
    }
  });

  it('respects ceiling limit maxPeakY when enclosed indoors', () => {
    const res = solveDropPitch(101.62, 2.5, 100.55, 101.12, 102.6);
    expect(res.yPeak).toBeLessThan(102.6);
    expect(Math.abs(res.hLand - 2.5)).toBeLessThan(0.25);
  });
});
