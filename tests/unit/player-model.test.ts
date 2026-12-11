import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { boxGeometry, PlayerModel } from '../../src/web/three/playerModel';

/** skin-pixel rectangle covered by face f (BoxGeometry order +X,-X,+Y,-Y,+Z,-Z) */
function faceRect(g: THREE.BoxGeometry, f: number) {
  const uv = g.attributes.uv as THREE.BufferAttribute;
  const xs = [0, 1, 2, 3].map((i) => uv.getX(f * 4 + i) * 64), ys = [0, 1, 2, 3].map((i) => uv.getY(f * 4 + i) * 64);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), tl: [xs[0], ys[0]] };
}

describe('player model', () => {
  it('maps the standard 64x64 skin layout onto the boxes (head: face at 8,8; top at 8,0; back at 24,8)', () => {
    const head = boxGeometry({ w: 8, h: 8, d: 8, u: 0, v: 0 });
    expect(faceRect(head, 4)).toMatchObject({ x: 8, y: 8, w: 8, h: 8, tl: [8, 8] }); // +Z = front, image top-left at the top-left seen from outside
    expect(faceRect(head, 2)).toMatchObject({ x: 8, y: 0, w: 8, h: 8 }); // top
    expect(faceRect(head, 5)).toMatchObject({ x: 24, y: 8, w: 8, h: 8 }); // back
    expect(faceRect(head, 1)).toMatchObject({ x: 0, y: 8, w: 8, h: 8 }); // -X = character's right side
    expect(faceRect(head, 0)).toMatchObject({ x: 16, y: 8, w: 8, h: 8 }); // +X = character's left side
    const body = boxGeometry({ w: 8, h: 12, d: 4, u: 16, v: 16 });
    expect(faceRect(body, 4)).toMatchObject({ x: 20, y: 20, w: 8, h: 12 });
    expect(faceRect(body, 5)).toMatchObject({ x: 32, y: 20, w: 8, h: 12 });
    // model size: 1.875 blocks tall like vanilla (32 px at 0.9375 scale)
    const innerMat = new THREE.MeshBasicMaterial();
    const m = new PlayerModel({ inner: innerMat, outer: new THREE.MeshBasicMaterial() });
    m.update({ x: 0, y: 0, z: 0 }, 0, 0, 0.016);
    m.group.updateMatrixWorld(true);
    const inner = new THREE.Box3();
    m.group.traverse((o) => { const mesh = o as THREE.Mesh; if (mesh.isMesh && mesh.material === innerMat) inner.expandByObject(mesh); });
    expect(inner.max.y - inner.min.y).toBeCloseTo(1.875, 3);
    expect(inner.min.y).toBeCloseTo(0, 3);
  });

  it('faces the look direction, turns the body after the head, swings the limbs only while moving', () => {
    const m = new PlayerModel({ inner: new THREE.MeshBasicMaterial(), outer: new THREE.MeshBasicMaterial() });
    const pos = { x: 0, y: 64, z: 0 };
    for (let i = 0; i < 60; i++) m.update(pos, 90, 30, 0.016); // standing, looking west (yaw 90 = -X), down 30
    const head = new THREE.Vector3(0, 0, 1).applyQuaternion(m.pivots.head.getWorldQuaternion(new THREE.Quaternion()));
    expect(head.x).toBeCloseTo(-Math.cos(30 * Math.PI / 180), 2); // looks towards -X
    expect(head.y).toBeCloseTo(-Math.sin(30 * Math.PI / 180), 2); // and down
    expect(Math.abs(m.pivots.rightLeg.rotation.x)).toBeLessThan(0.01);
    // turning the head by 40 degrees: the body stays (within 50), then walking forward turns it along
    for (let i = 0; i < 30; i++) m.update(pos, 130, 0, 0.016);
    expect(m.bodyYawDeg).toBeCloseTo(90, 0);
    let maxSwing = 0;
    for (let i = 0; i < 120; i++) {
      pos.x += -Math.sin(130 * Math.PI / 180) * 4.3 * 0.016; pos.z += Math.cos(130 * Math.PI / 180) * 4.3 * 0.016;
      m.update(pos, 130, 0, 0.016);
      maxSwing = Math.max(maxSwing, Math.abs(m.pivots.rightLeg.rotation.x));
      expect(m.pivots.leftLeg.rotation.x).toBeCloseTo(-m.pivots.rightLeg.rotation.x, 6); // legs opposite
    }
    expect(maxSwing).toBeGreaterThan(0.6);
    expect(m.bodyYawDeg).toBeCloseTo(130, 0);
    // walking backwards keeps facing the look direction
    for (let i = 0; i < 120; i++) { pos.x -= -Math.sin(130 * Math.PI / 180) * 3 * 0.016; pos.z -= Math.cos(130 * Math.PI / 180) * 3 * 0.016; m.update(pos, 130, 0, 0.016); }
    expect(m.bodyYawDeg).toBeCloseTo(130, 0);
    // stop: the swing fades out
    for (let i = 0; i < 90; i++) m.update(pos, 130, 0, 0.016);
    expect(Math.abs(m.pivots.rightLeg.rotation.x)).toBeLessThan(0.05);
  });
  it('slim skins: 3 px arms at the vanilla position, same texture origin; switching back restores 4 px arms and materials follow', () => {
    const a = { inner: new THREE.MeshBasicMaterial(), outer: new THREE.MeshBasicMaterial() };
    const b = { inner: new THREE.MeshBasicMaterial(), outer: new THREE.MeshBasicMaterial() };
    const m = new PlayerModel(a, true);
    const px = 0.9375 / 16;
    const armBox = (side: 'rightArm' | 'leftArm') => {
      m.group.updateMatrixWorld(true);
      const box = new THREE.Box3();
      box.expandByObject(m.pivots[side].children[0]!); // inner layer
      return box;
    };
    m.update({ x: 0, y: 0, z: 0 }, 0, 0, 0.016);
    let r = armBox('rightArm');
    expect(r.max.x - r.min.x).toBeCloseTo(3 * px, 4);
    // right arm (character's right = -X): from x=-4 to -7 px, top half a pixel below the 4 px arm (as vanilla)
    expect(r.max.x).toBeCloseTo(-4 * px, 4);
    expect(r.max.y).toBeCloseTo(23.5 * px, 4);
    const l = armBox('leftArm');
    expect(l.min.x).toBeCloseTo(4 * px, 4);
    const uv = ((m.pivots.rightArm.children[0] as THREE.Mesh).geometry.attributes.uv as THREE.BufferAttribute);
    expect(uv.getX(16) * 64).toBeCloseTo(44, 5); // front face starts at u = 40 + d
    expect(uv.getX(17) * 64).toBeCloseTo(47, 5); // 3 px wide
    m.setAppearance(b, false);
    r = armBox('rightArm');
    expect(r.max.x - r.min.x).toBeCloseTo(4 * px, 4);
    expect(r.max.x).toBeCloseTo(-4 * px, 4);
    expect((m.pivots.head.children[0] as THREE.Mesh).material).toBe(b.inner);
    expect((m.pivots.head.children[1] as THREE.Mesh).material).toBe(b.outer);
  });
});
