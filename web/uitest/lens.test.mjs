// The finishing pass (lens.js) and what the scene does for it: which passes a frame
// takes, that only what gives light is drawn brighter than white, and the speed lines'
// inputs.
//
// The drawing is WebGL's; checked here is the order of the passes, their targets and
// blending, and the shader text the emitters are compiled with.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import './stub.mjs';

const THREE = await import('../static/vendor/three.module.min.js');
const { Lens, LEVELS } = await import('../static/map/lens.js');
const { MapScene } = await import('../static/map/scene.js');

let still = false;
globalThis.matchMedia = () => ({ matches: still });
afterEach(() => { still = false; });

// A renderer that records where each pass is drawn, with which material.
function recorder() {
  const passes = [];
  let target = null;
  return {
    passes, autoClear: true,
    setRenderTarget(t) { target = t; },
    getClearAlpha: () => 1, setClearAlpha() {},
    render(scene) { passes.push({ target, material: scene.material, clear: this.autoClear }); },
  };
}

describe('the finishing pass', () => {
  // Verifies: REQ-MAP-071
  it('blooms down and back up a chain of halves, then composites onto the canvas', () => {
    const lens = new Lens(), r = recorder();
    lens.begin(r, 640, 360);
    assert.equal(lens.scene.width, 640);
    assert.equal(lens.scene.texture.type, THREE.HalfFloatType, 'light brighter than white would be clipped');
    assert.deepEqual(lens.chain.map(t => t.width), [320, 160, 80, 40, 20]);
    lens.finish(r);
    const names = r.passes.map(p => p.material === lens.bright ? 'bright' : p.material === lens.down ? 'down' : p.material === lens.up ? 'up' : 'composite');
    assert.deepEqual(names, ['bright', ...Array(LEVELS).fill('down'), ...Array(LEVELS).fill('up'), 'composite']);
    // Back up, each level added onto the one above and not clearing it.
    for (const p of r.passes.filter(p => p.material === lens.up)) {
      assert.equal(p.clear, false);
      assert.equal(p.material.blending, THREE.CustomBlending);
      assert.equal(p.material.blendDst, THREE.OneFactor);
    }
    assert.equal(r.passes.at(-1).target, null, 'the composite is not drawn onto the canvas');
    // The composite converts to the output's color space, and grades nothing.
    assert.match(lens.composite.fragmentShader, /#include <colorspace_fragment>/);
    assert.doesNotMatch(lens.composite.fragmentShader, /saturat|contrast|grade/i);
  });

  // Verifies: REQ-MAP-071
  it('leaves the bloom out when asked, and the same size is not made again', () => {
    const lens = new Lens(), r = recorder();
    lens.begin(r, 300, 200);
    const picture = lens.scene;
    lens.finish(r, { bloom: false });
    assert.equal(r.passes.length, 1);
    assert.equal(lens.uniforms.uBloomStrength.value, 0);
    lens.begin(r, 300, 200);
    assert.equal(lens.scene, picture);
    lens.begin(r, 301, 200);
    assert.notEqual(lens.scene, picture);
  });
});

describe('light for the finishing pass', () => {
  const compile = material => {
    const shader = {
      uniforms: {},
      vertexShader: 'void main() {\n#include <project_vertex>\n}',
      fragmentShader: 'void main() {\nvec3 outgoingLight = vec3(1.0);\n#include <opaque_fragment>\n}',
    };
    material.onBeforeCompile(shader);
    return shader;
  };
  const self = () => Object.assign(Object.create(MapScene.prototype), { curve: { uEmit: { value: 1 } }, roads: {}, style: 'city' });

  // Verifies: REQ-MAP-071
  it('is drawn brighter than white only by what gives it', () => {
    const scene = self();
    const lamp = scene.bendable(new THREE.MeshBasicMaterial({ userData: { emits: true } }));
    const wall = scene.bendable(new THREE.MeshBasicMaterial());
    assert.match(compile(lamp).fragmentShader, /outgoingLight \*= uEmit;\s*#include <opaque_fragment>/);
    assert.doesNotMatch(compile(wall).fragmentShader, /uEmit/);
    assert.notEqual(lamp.customProgramCacheKey(), wall.customProgramCacheKey(), 'the two would share a program');
  });

  // Verifies: REQ-WALK-065
  it('rushes only while the page may move', () => {
    const scene = Object.assign(Object.create(MapScene.prototype), { rush: { amount: 0, focus: new THREE.Vector2() } });
    scene.setRush(0.8, new THREE.Vector2(0.2, -0.1));
    assert.equal(scene.rush.amount, 0.8);
    assert.deepEqual(scene.rush.focus.toArray(), [0.2, -0.1]);
    scene.setRush(3);
    assert.equal(scene.rush.amount, 1);
    still = true;
    scene.setRush(0.8);
    assert.equal(scene.rush.amount, 0);
  });

  // Verifies: REQ-MAP-071
  it('is not drawn where the GPU cannot draw into half floats', () => {
    const scene = extensions => Object.assign(Object.create(MapScene.prototype), {
      glow: 'auto', lens: null, renderer: { extensions: { has: name => extensions.includes(name) }, capabilities: { maxSamples: 2 } },
    });
    assert.equal(scene([]).lensFor(), null);
    const able = scene(['EXT_color_buffer_float']);
    assert.equal(able.lensFor().samples, 2, 'more samples asked for than the GPU has');
    able.glow = 'off';
    assert.equal(able.lensFor(), null);
  });

  // Verifies: REQ-MAP-071
  it('is let go of when the setting is off', () => {
    let disposed = false;
    const scene = Object.assign(Object.create(MapScene.prototype), { lens: { dispose() { disposed = true; } }, requestRender() {} });
    scene.setGlow('dazzle');
    assert.equal(scene.glow, 'auto');
    scene.setGlow('off');
    assert.ok(disposed);
    assert.equal(scene.lens, null);
  });
});
