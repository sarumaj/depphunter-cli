// The sea's reflection (walk/mirror.js, MapScene.reflect): where the mirror camera
// stands, what its picture holds, and when it is drawn at all.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import './stub.mjs';

const THREE = await import('../static/vendor/three.module.min.js');
const { Mirror, SHARE } = await import('../static/walk/mirror.js');
const { MapScene } = await import('../static/map/scene.js');
const { waterMaterial } = await import('../static/map/city.js');

const LEVEL = -0.45;
function eye() {
  const camera = new THREE.PerspectiveCamera(70, 1.6, 0.02, 3000);
  camera.rotation.order = 'YXZ';
  camera.position.set(0, 2, 0);
  camera.rotation.set(-0.2, 0.5, 0.05);
  camera.updateMatrixWorld();
  return camera;
}
const clip = (matrix, p) => new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(matrix);

describe('the mirror', () => {
  // Verifies: REQ-WALK-068
  it('sees, through each point of the water, what the eye sees reflected there', () => {
    const camera = eye(), mirror = new Mirror();
    mirror.place(camera, LEVEL);
    for (const p of [new THREE.Vector3(3, 1.5, -8), new THREE.Vector3(-6, 4, -20), new THREE.Vector3(1, 0.2, -3)]) {
      // Where the eye's ray to p's image under the water meets the water.
      const image = p.clone().setY(2 * LEVEL - p.y);
      const ray = image.clone().sub(camera.position);
      const water = camera.position.clone().addScaledVector(ray, (LEVEL - camera.position.y) / ray.y);
      const a = clip(mirror.matrix, water), b = clip(mirror.matrix, p);
      assert.ok(Math.abs(a.x / a.w - b.x / b.w) < 1e-6 && Math.abs(a.y / a.w - b.y / b.w) < 1e-6,
        `the water at ${water.toArray()} does not show ${p.toArray()}`);
    }
  });

  // Verifies: REQ-WALK-068
  it('draws nothing under the water, and its picture is a quarter of the frame', () => {
    const mirror = new Mirror();
    mirror.place(eye(), LEVEL);
    const under = clip(mirror.matrix, new THREE.Vector3(3, -1, -8)), over = clip(mirror.matrix, new THREE.Vector3(3, 1, -8));
    assert.ok(under.z / under.w < -1, 'a point under the water is inside the mirror\'s view');
    assert.ok(Math.abs(over.z / over.w) <= 1, 'a point over the water is cut off');
    const target = mirror.size(1280, 800);
    assert.deepEqual([target.width, target.height], [1280 * SHARE, 800 * SHARE]);
    assert.equal(target.texture.colorSpace, THREE.SRGBColorSpace);
    assert.equal(mirror.size(1280, 800), target);
  });
});

describe('the mirror looking up', () => {
  // Verifies: REQ-WALK-068
  it('gives no picture where all it would see is under the water', () => {
    const mirror = new Mirror(), camera = eye();
    for (const [pitch, want] of [[-0.6, true], [0, true], [0.3, true], [0.9, false], [1.4, false]]) {
      camera.rotation.set(pitch, 0.5, 0);
      camera.updateMatrixWorld();
      assert.equal(mirror.place(camera, LEVEL), want, `looking up ${pitch}`);
    }
  });
});

describe('the reflection', () => {
  function scene(options = {}) {
    const passes = [];
    let target = null;
    const self = Object.assign(Object.create(MapScene.prototype), {
      walking: true, flat: false, style: 'city', glow: 'auto', mirror: new Mirror(), walkCamera: eye(),
      resolution: { scale: 1 }, container: { clientHeight: 800 }, scene: new THREE.Scene(),
      planet: { visible: true }, sky: { visible: true }, props: null,
      mirrorUniforms: { uMirror: { value: null }, uMirrorMatrix: { value: null }, uMirrorOn: { value: 0 } },
      renderer: {
        getDrawingBufferSize: v => v.set(1280, 800),
        getRenderTarget: () => target, setRenderTarget(t) { target = t; },
        render: (s, camera) => passes.push({ target, camera, planet: self.planet.visible, sky: self.sky.visible }),
      },
      ...options,
    });
    return { self, passes };
  }

  // Verifies: REQ-WALK-068
  it('is drawn walking in the city, without the water and the sky, into the mirror\'s picture', () => {
    const { self, passes } = scene();
    self.reflect();
    assert.equal(passes.length, 1);
    assert.equal(passes[0].target, self.mirror.target);
    assert.equal(passes[0].camera, self.mirror.camera);
    assert.deepEqual([passes[0].planet, passes[0].sky], [false, false]);
    assert.deepEqual([self.planet.visible, self.sky.visible], [true, true]);
    assert.equal(self.renderer.getRenderTarget(), null);
    assert.equal(self.mirrorUniforms.uMirrorOn.value, 1);
    assert.equal(self.mirrorUniforms.uMirror.value, self.mirror.target.texture);
  });

  // Verifies: REQ-WALK-068
  it('is not drawn off the street, in another style, with Glow off, nor once frames fell behind', () => {
    for (const options of [{ walking: false }, { style: 'galaxy' }, { glow: 'off' }, { flat: true }]) {
      const { self, passes } = scene(options);
      self.reflect();
      assert.equal(passes.length, 0, `drawn with ${JSON.stringify(options)}`);
      assert.equal(self.mirrorUniforms.uMirrorOn.value, 0);
    }
    const { self, passes } = scene({ resolution: { scale: 0.85 } });
    self.reflect();
    self.resolution.scale = 1;
    self.reflect();
    assert.equal(passes.length, 0, 'the reflection came back with the frame rate');
  });

  // Verifies: REQ-WALK-068
  it('is left out of the camera tool\'s picture, which is seen from elsewhere', () => {
    const on = { value: 1 }, seen = [];
    const self = Object.assign(Object.create(MapScene.prototype), {
      filmTarget: { texture: 'film' }, scene: new THREE.Scene(), props: null, mirrorUniforms: { uMirrorOn: on }, container: { clientHeight: 800 },
      renderer: { setRenderTarget() {}, render: () => seen.push(on.value) },
    });
    self.film(eye());
    assert.deepEqual(seen, [0]);
    assert.equal(on.value, 1, 'the reflection stayed off for the frame');
  });

  // Verifies: REQ-WALK-068
  it('is looked up by the planet\'s water alone', () => {
    const planet = waterMaterial({}, { uMirror: { value: null } }), sea = waterMaterial({});
    assert.ok('MIRROR' in planet.defines);
    assert.ok(!sea.defines || !('MIRROR' in sea.defines));
    assert.notEqual(planet.customProgramCacheKey(), sea.customProgramCacheKey());
  });
});
