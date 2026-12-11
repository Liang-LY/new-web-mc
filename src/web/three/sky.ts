// Sky (clear colour) and distance-fog colour per dimension (round 30: the End and the Nether were drawn under the
// overworld's light-blue sky). Vanilla values: the Nether fog colour is WorldProviderHell.getFogColor (0.2, 0.03,
// 0.03); the End has a dark sky (end_sky texture tinted 0x282828, fog 0xA080A0 x 0.15) - one dark colour is used for
// both here, an approximation. Unknown (mod) dimensions keep the overworld sky: no guessing per mod.
export const SKY_OVERWORLD = 0x9ec5f0;
export const SKY_NETHER = 0x330808;
export const SKY_END = 0x201c24;

export function skyColor(dimension: number | undefined): number {
  return dimension === -1 ? SKY_NETHER : dimension === 1 ? SKY_END : SKY_OVERWORLD;
}
