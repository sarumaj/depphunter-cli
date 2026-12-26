// The selection's ribbons (ribbons.js), the ink line around what is selected and
// pointed at (ink.js), and the camera's glides (MapScene.glide).
//
// The drawing is WebGL's; checked here is what is handed to it - the geometry, the
// instances and their widths, the uniforms - and the view the camera passes through
// on its way to where it is going.

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import './stub.mjs';

const THREE = await import('../static/vendor/three.module.min.js');
const { MapScene } = await import('../static/map/scene.js');
const { ribbonGeometry, arcWidth, SEGMENTS, HEAD_WIDTH } = await import('../static/map/ribbons.js');
const { SELECTED_PX, HOVERED_PX } = await import('../static/map/ink.js');

const box = (x, z, h = 1) => ({ x, y: 0, z, w: 1, d: 1, h, kind: 'building' });

// Whether the page asks for reduced motion, as matchMedia answers it.
let still = false;
globalThis.matchMedia = () => ({ matches: still });
afterEach(() => { still = false; });

describe('ribbons', () => {
  // Verifies: REQ-MAP-070
  it('lay every arc down as one strip of vertex pairs, from roof to roof', () => {
    const a = box(0, 0, 2), b = box(10, 0, 1), c = box(0, 8, 3);
    const arcs = [{ from: a, to: b, color: '#000000', count: 1 }, { from: c, to: a, color: '#898781', count: 7 }];
    const geometry = ribbonGeometry(arcs);
    const at = geometry.getAttribute('position'), side = geometry.getAttribute('aSide');
    const perArc = (SEGMENTS + 3) * 2;
    assert.equal(at.count, perArc * arcs.length);
    assert.equal(geometry.index.count, (SEGMENTS + 2) * 6 * arcs.length, 'a strip is not two triangles a step');
    arcs.forEach((arc, i) => {
      const first = i * perArc, last = first + perArc - 1;
      assert.ok(Math.abs(at.getX(first) - arc.from.x) < 1e-6 && Math.abs(at.getY(first) - arc.from.h) < 1e-6, `arc ${i} does not leave its source's roof`);
      assert.ok(Math.abs(at.getX(last) - arc.to.x) < 1e-6 && Math.abs(at.getY(last) - arc.to.h) < 1e-6, `arc ${i} does not end on its target's roof`);
      assert.deepEqual([side.getX(first), side.getX(first + 1)], [-1, 1], 'a pair is not one vertex either side');
    });
    // Wider for more imports, and flaring into a head that closes at the target.
    const width = geometry.getAttribute('aWidth'), shape = geometry.getAttribute('aShape');
    assert.equal(width.getX(0), Math.fround(arcWidth(1)));
    assert.ok(width.getX(perArc) > width.getX(0));
    assert.equal(shape.getX(perArc - 4), Math.fround(HEAD_WIDTH));
    assert.equal(shape.getX(perArc - 1), 0);
    // Distances along the arc rise from the source, for the chevrons to run along.
    const along = geometry.getAttribute('aAlong');
    for (let v = 2; v < perArc; v += 2) assert.ok(along.getX(v) >= along.getX(v - 2));
  });

  function fakeScene() {
    const wants = [];
    return {
      wants, edgeGroup: new THREE.Group(), ribbonUniforms: {}, bendable: m => m, requestRender() {},
      setAnimated(on, why) { wants.push([on, why]); },
    };
  }
  const arcs = () => [{ from: box(0, 0), to: box(5, 5), color: '#000000', count: 1 }];

  // Verifies: REQ-MAP-070
  it('flow for a moment after a selection, then hold still', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const fake = fakeScene();
      MapScene.prototype.setArcs.call(fake, arcs());
      assert.deepEqual(fake.wants.at(-1), [true, 'arcs']);
      assert.ok(fake.flowStarted > -Infinity);
      mock.timers.tick(5000);
      assert.deepEqual(fake.wants.at(-1), [false, 'arcs'], 'the map is left drawing itself');
    } finally {
      mock.timers.reset();
    }
  });

  // Verifies: REQ-MAP-070
  it('stand still when the page is asked to keep still, and stop with the selection', () => {
    const fake = fakeScene();
    MapScene.prototype.setArcs.call(fake, arcs());
    clearTimeout(fake.flowTimer);
    // Asked to keep still while the last selection's arcs were still flowing.
    still = true;
    MapScene.prototype.setArcs.call(fake, arcs());
    assert.deepEqual(fake.wants.at(-1), [false, 'arcs'], 'the map was left animating');
    assert.equal(fake.flowStarted, -Infinity);
    still = false;
    MapScene.prototype.setArcs.call(fake, arcs());
    clearTimeout(fake.flowTimer);
    MapScene.prototype.setArcs.call(fake, []);
    assert.deepEqual(fake.wants.at(-1), [false, 'arcs'], 'a cleared selection left the map animating');
  });
});

describe('ink line', () => {
  function fakeScene(flat = false) {
    const boxes = [box(0, 0, 2), box(3, 0, 4), box(6, 0, 1)];
    boxes.forEach((b, i) => { b.i = i; });
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), boxes.length);
    const m = new THREE.Matrix4();
    boxes.forEach((b, i) => mesh.setMatrixAt(i, m.makeScale(b.w, b.h, b.d).setPosition(b.x, b.y, b.z)));
    const added = [];
    return Object.assign(Object.create(MapScene.prototype), {
      flat, boxes, mesh, tiers: null, inked: [null, null], ink: null, walking: false,
      ribbonUniforms: { uViewport: { value: new THREE.Vector2() } },
      curve: { uCenter: { value: new THREE.Vector3() }, uRadius: { value: 40 }, uBend: { value: 0 } },
      scene: { add: o => added.push(o) }, added, requestRender() {},
    });
  }

  // Verifies: REQ-MAP-068
  it('rims the selection wider than what is pointed at, each where its box stands', () => {
    const self = fakeScene();
    self.setInk(self.boxes[1], self.boxes[2], '#0b0b0b');
    const ink = self.added[0];
    assert.equal(ink.count, 2);
    assert.deepEqual([0, 1].map(n => ink.geometry.getAttribute('aInk').getX(n)), [SELECTED_PX, HOVERED_PX]);
    const m = new THREE.Matrix4(), want = new THREE.Matrix4();
    ink.getMatrixAt(0, m);
    self.mesh.getMatrixAt(1, want);
    assert.deepEqual(m.elements, want.elements, 'the rim is not around the selected box');
    assert.equal(ink.material.side, THREE.BackSide, 'the hull is not drawn from the inside');
    assert.equal(ink.material.uniforms.uInk.value.getHexString(), new THREE.Color('#0b0b0b').getHexString());

    // Pointing at the selection draws it once; pointing away leaves the selection.
    self.setInk(self.boxes[1], self.boxes[1], '#0b0b0b');
    assert.equal(ink.count, 1);
    self.setInk(null, null, '#0b0b0b');
    assert.equal(ink.count, 0);
    assert.equal(ink.visible, false);
  });

  // Verifies: REQ-MAP-068
  it('is not drawn in walk mode nor without WebGL', () => {
    const walking = fakeScene();
    walking.walking = true;
    walking.setInk(walking.boxes[0], null, '#fff');
    assert.equal(walking.added[0].visible, false);
    const flat = fakeScene(true);
    flat.setInk(flat.boxes[0], null, '#fff');
    assert.equal(flat.added.length, 0, 'a hull was made for the map without WebGL');
  });
});

describe('camera glides', () => {
  function fakeScene() {
    const camera = new THREE.OrthographicCamera(-640, 640, 400, -400, -2000, 4000);
    camera.zoom = 20;
    camera.updateProjectionMatrix();
    const self = Object.assign(Object.create(MapScene.prototype), {
      camera, walking: false, flat: false, renders: 0, limits: null,
      container: { clientWidth: 1280, clientHeight: 800 },
      controls: { target: new THREE.Vector3(), update() {} },
    });
    self.requestRender = () => { self.renders++; };
    self.setIso(0);
    return self;
  }
  const close = (a, b, epsilon = 1e-6) => Math.abs(a - b) < epsilon;

  // Verifies: REQ-MAP-069
  it('ease the view to where the move would have put it, and stop there', () => {
    const self = fakeScene();
    const start = self.viewState();
    self.glide(() => {
      self.setIso(1);
      self.centerOn(10, 0, -4);
    });
    // Nothing has moved yet: the move was taken back, to be eased.
    const now = self.viewState();
    assert.ok(close(now.azimuth, start.azimuth) && now.target.length() < 1e-9);
    const t0 = self.glideTo.started;
    self.stepGlide(t0 + 16);
    const step = self.viewState();
    assert.ok(step.target.x > 0 && step.target.x < 10, 'the first frame did not move part of the way');
    let t = t0 + 16;
    while (self.glideTo && t < t0 + 2000) self.stepGlide(t += 16);
    assert.equal(self.glideTo, null, 'the glide does not end');
    assert.ok(t - t0 <= 450, `the glide took ${t - t0} ms`);
    const end = self.viewState();
    assert.ok(end.target.distanceTo(new THREE.Vector3(10, 0, -4)) < 1e-9);
    assert.ok(close(end.azimuth, start.azimuth + Math.PI / 2));
    assert.equal(self.quarter, 1);
  });

  // Verifies: REQ-MAP-069
  it('turn the short way round, and zoom by ratio', () => {
    const self = fakeScene();
    self.setIso(3);
    const from = self.viewState();
    self.glide(() => {
      self.setIso(0);
      self.camera.zoom = 80;
    });
    const t0 = self.glideTo.last = self.glideTo.started;
    self.stepGlide(t0 + 30);
    let turn = self.viewState().azimuth - from.azimuth;
    turn -= Math.round(turn / (2 * Math.PI)) * 2 * Math.PI;
    assert.ok(turn > 0 && turn < Math.PI / 2, `turned ${turn} rather than toward the next quarter`);
    // The zoom closes the same share of its ratio as everything else of its gap.
    const k = Math.exp(-16 * 30 / 1000);
    assert.ok(Math.abs(self.camera.zoom - 80 * Math.pow(20 / 80, k)) < 1e-6, `zoom ${self.camera.zoom} is not eased by its ratio`);
  });

  // Verifies: REQ-MAP-069
  it('jump at once when the page is asked to keep still, or while walking', () => {
    for (const [keepStill, walking] of [[true, false], [false, true]]) {
      still = keepStill;
      const self = fakeScene();
      self.walking = walking;
      self.glide(() => self.centerOn(5, 0, 5));
      assert.equal(self.glideTo, null);
      assert.ok(self.controls.target.distanceTo(new THREE.Vector3(5, 0, 5)) < 1e-9);
    }
  });

  // Verifies: REQ-MAP-069
  it('start a new move from where the last one was going', () => {
    const self = fakeScene();
    self.glide(() => self.centerOn(10, 0, 0));
    self.glide(() => self.setIso(1));
    // The second move turned the view about the first one's target.
    assert.ok(self.glideTo.to.target.distanceTo(new THREE.Vector3(10, 0, 0)) < 1e-9);
  });
});
