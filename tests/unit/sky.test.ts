import { describe, expect, it } from 'vitest';
import { SKY_END, SKY_NETHER, SKY_OVERWORLD, skyColor } from '../../src/web/three/sky';

describe('sky colour per dimension', () => {
  it('overworld light blue, Nether dark red, End dark; unknown (mod) dimensions keep the overworld sky', () => {
    expect(skyColor(0)).toBe(SKY_OVERWORLD);
    expect(skyColor(-1)).toBe(SKY_NETHER);
    expect(skyColor(1)).toBe(SKY_END);
    expect(skyColor(7)).toBe(SKY_OVERWORLD);
    expect(skyColor(undefined)).toBe(SKY_OVERWORLD);
    // the End and the Nether are dark: no channel above 0x40 (the overworld sky is light)
    for (const c of [SKY_END, SKY_NETHER]) expect(Math.max(c >> 16, (c >> 8) & 255, c & 255)).toBeLessThanOrEqual(0x40);
  });
});
