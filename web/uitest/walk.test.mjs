// What the walk costs, and what it is carried out with.
//
// Two rules decide whether walk mode is a game or a nuisance, and neither of them is
// visible in a screenshot. One is what a fall and a bite are worth: too much and the
// map is lost to a misjudged step, too little and there is no reason to swing at
// anything. The other is the line between the tools that hunt and the tools that carry
// you - a secondary tool that could tag a building would make the division pointless,
// and one the crosshair ignored entirely could not be aimed at the wall it is meant to
// pull you up.

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import './stub.mjs';

const { Health } = await import('../static/walk/health.js');
const { Wind, EFFORT } = await import('../static/walk/wind.js');
const { TOOLS, TOOL_IDS, PRIMARY_IDS, SECONDARY_IDS, hits, isSecondary, toolFor, idleTool, studyTool, DEFAULT_TOOL } = await import('../static/walk/tools.js');
const SWITCH = await import('../static/walk/switcher.js');
const ICONS = await import('../static/walk/icons.js');
const WALK = await import('../static/walk/walk.js');
const SHOTS = await import('../static/walk/shots.js');
const BASE = await import('../static/walk/walkbase.js');
const THREE = await import('../static/vendor/three.module.min.js');
const BALLISTICS = await import('../static/walk/ballistics.js');

// How close two parts of a tool have to be to count as touching, in map units: a
// couple of millimeters at this scale, which forgives a join drawn flush and does not
// forgive a part left hanging beside the one it belongs to.
const TOUCH = 0.004;

/** Health draws into the walk HUD; none of these tests are about the drawing. */
const blind = () => new Health({ querySelector: () => null, classList: { toggle() {} } });

describe('what the walker can take', () => {
  // Verifies: REQ-WALK-027
  it('ignores a short drop and kills on a long one', () => {
    // The walker is half a unit tall, so a unit is about three and a half meters.
    const h = blind();
    h.reset(0);
    // A jump off a terrace wall: the wall (0.28) and the height of the jump (0.39).
    assert.equal(h.fall(0.28 + 0.39), 0, 'jumping down off a terrace wall cost something');
    assert.equal(h.hp, h.max);
    const roof = h.fall(2);
    assert.ok(roof > 0 && !h.dead, `a drop of about seven meters cost ${roof}`);

    // Five units - about seventeen meters - is the end of the walk, and so is
    // anything higher, however full the backpack.
    for (const [caught, height] of [[0, 5], [50, 5], [0, 40]]) {
      const far = blind();
      far.reset(caught);
      far.fall(height);
      assert.ok(far.dead, `a drop of ${height} was survived with ${caught} caught`);
    }
  });

  // Verifies: REQ-WALK-027
  it('costs more the higher the drop, as a share of the walker', () => {
    const cost = (caught, height) => { const h = blind(); h.reset(caught); return h.fall(height) / h.max; };
    assert.ok(cost(0, 1.5) < cost(0, 3) && cost(0, 3) < cost(0, 4.5), 'a higher drop did not cost more');
    // A full backpack is more to lose, not armor against the ground.
    assert.ok(Math.abs(cost(0, 3) - cost(50, 3)) < 0.01, 'the backpack changed what a fall is worth');
  });

  // Verifies: REQ-WALK-028
  it('charges a bite by severity, and takes several of any of them', () => {
    const worst = Health.biteFor('critical');
    assert.ok(worst > Health.biteFor('high'));
    assert.ok(Health.biteFor('high') > Health.biteFor('medium'));
    assert.ok(Health.biteFor('medium') > Health.biteFor('info'));
    assert.equal(Health.biteFor('nonsense'), Health.biteFor('unknown'), 'an unknown severity has no price');

    const h = blind();
    h.reset(0);
    let bites = 0;
    while (!h.dead && bites < 20) { h.bite('critical'); bites++; }
    assert.ok(bites >= 3, `the worst bug on the map killed in ${bites}`);
  });

  // Verifies: REQ-WALK-029
  it('raises the ceiling and mends by as much for every bug in the backpack', () => {
    const h = blind();
    h.reset(0);
    const bare = h.max;
    h.bite('high');
    const hurt = h.hp;
    h.caught(1);
    assert.ok(h.max > bare, 'catching one did not raise the bar');
    assert.equal(h.hp, hurt + (h.max - bare), 'catching one did not mend anything');
    assert.ok(h.hp <= h.max);

    // The ceiling stops somewhere: a full backpack is an advantage, not an ending.
    const full = blind();
    full.reset(10000);
    assert.ok(full.max < 10 * bare);
  });

  // Verifies: REQ-WALK-030
  it('starts every walk whole, however the last one ended', () => {
    const h = blind();
    h.reset(3);
    h.hurt(h.max);
    assert.ok(h.dead);
    h.reset(3);
    assert.ok(!h.dead);
    assert.equal(h.hp, h.max);
  });
});

describe('mending', () => {
  it('puts a walker back together once nothing is happening to them', () => {
    const h = blind();
    h.reset(0);
    h.hurt(50);
    const at = h.hurtAt;
    // Straight away, nothing: being bitten and then standing still is not a cure.
    assert.equal(h.mend(1, at + 500), 0, 'a walker mended while still being hurt');
    assert.equal(h.hp, h.max - 50);
    // After the wait, steadily.
    assert.ok(h.mend(1, at + 8000) > 0, 'a walker never mends');
    assert.ok(h.hp > h.max - 50);
  });

  it('stops at the ceiling and never lifts it', () => {
    const h = blind();
    h.reset(0);
    const ceiling = h.max;
    h.hurt(5);
    for (let i = 0; i < 200; i++) h.mend(1, h.hurtAt + 60000);
    assert.equal(h.hp, ceiling, 'mending overshot or fell short of the ceiling');
    assert.equal(h.max, ceiling, 'mending raised the ceiling, which is the backpack\'s job');
  });

  it('does nothing for the dead', () => {
    const h = blind();
    h.reset(0);
    h.hurt(h.max);
    assert.ok(h.dead);
    assert.equal(h.mend(10, h.hurtAt + 60000), 0, 'a dead walker mended');
    assert.equal(h.hp, 0);
  });

  it('is slow enough that a bad street still costs something', () => {
    // A walk is meant to be survivable, not free: the worst bite must take longer to
    // mend than the bug that gave it takes to come round again and give another.
    const h = blind();
    h.reset(0);
    const bite = Health.biteFor('critical');
    h.hurt(bite);
    let seconds = 0;
    while (h.hp < h.max && seconds < 120) { h.mend(1, h.hurtAt + 60000); seconds++; }
    assert.ok(seconds >= 5, `a critical bite mends in ${seconds}s, which costs nothing`);
    assert.ok(seconds <= 30, `a critical bite takes ${seconds}s to mend, which is a wait`);
  });
});

describe('what running costs', () => {
  /** Wind draws into the walk HUD; none of these tests are about the drawing. */
  const blown = () => new Wind({ querySelector: () => null });

  // Verifies: REQ-WALK-038
  it('runs out after a dash and not after a stride', () => {
    const w = blown();
    w.reset();
    for (let i = 0; i < 20; i++) w.breathe(0.05, true); // a second of it
    assert.ok(w.ready, 'one second of running finished the walker');
    assert.ok(w.share < 1, 'a second of running cost nothing');
    for (let i = 0; i < 400 && w.ready; i++) w.breathe(0.05, true);
    assert.ok(!w.ready, 'a walker could sprint for twenty seconds');
    assert.equal(w.share, 0);
  });

  // Verifies: REQ-WALK-039
  it('holds a winded walker to a walk until they have their breath back', () => {
    const w = blown();
    w.reset();
    while (w.ready) w.breathe(0.05, true);
    // One frame of standing about is not a second wind: without the threshold this is
    // where a walker at nought sprints again, a frame at a time, for ever.
    w.breathe(0.05, false);
    assert.ok(!w.ready, 'one frame of recovery bought another sprint');
    assert.ok(!w.spend(Wind.jumpCost), 'a winded walker jumped');
    for (let i = 0; i < 400 && !w.ready; i++) w.breathe(0.05, false);
    assert.ok(w.ready, 'the walker never got their breath back');
    assert.ok(w.spend(Wind.jumpCost), 'a rested walker could not jump');
  });

  // Verifies: REQ-WALK-038
  it('charges a jump, and lets go of a few of them before it is spent', () => {
    const w = blown();
    w.reset();
    let jumps = 0;
    while (w.spend(Wind.jumpCost) && jumps < 100) jumps++;
    assert.ok(jumps >= 4, `a rested walker managed ${jumps} jumps`);
    assert.ok(jumps <= 12, `a rested walker managed ${jumps} jumps, which is a staircase`);
  });

  // Verifies: REQ-WALK-062
  it('charges a swim more than a walk, and the ring on dry land', () => {
    /** What a frame costs a walker doing this, through walk.js's own effort. */
    const effort = ({ water = false, ring = false, fly = false, spent = false }, running, moving) =>
      WALK.Walker.prototype.effort.call({
        p: { fly }, wind: { spent }, secondary: ring || water ? TOOLS.ring : null, onWater: () => water,
      }, running, moving);
    // Walking costs nothing, and swimming costs something even keeping still.
    assert.equal(effort({}, false, true), 0);
    assert.equal(effort({}, true, true), EFFORT.run);
    const tread = effort({ water: true }, false, false), swim = effort({ water: true }, false, true), crawl = effort({ water: true }, true, true);
    assert.ok(tread > 0 && tread < swim && swim < crawl, `keeping afloat ${tread}, swimming ${swim}, flat out ${crawl}`);
    assert.ok(crawl > EFFORT.run, 'a flat-out swim is no harder than a sprint');
    // The ring out of the water: walking in it tires, running in it more than running.
    assert.ok(effort({ ring: true }, false, true) > 0, 'the ring is free to walk in');
    assert.ok(effort({ ring: true }, true, true) > EFFORT.run, 'the ring is no harder to run in');
    assert.equal(effort({ ring: true }, false, false), 0, 'standing in the ring tires');
    // Flying is the jet's, and a walker out of breath gets it back whatever they do.
    assert.equal(effort({ fly: true }, true, true), 0);
    assert.equal(effort({ water: true, spent: true }, false, true), 0);
    // A gauge drained at a swim's effort runs out sooner than at a walk with the ring on.
    const lasts = cost => {
      const w = blown();
      w.reset();
      let t = 0;
      while (!w.spent && t < 600) { w.breathe(0.05, cost); t += 0.05; }
      return t;
    };
    assert.ok(lasts(swim) < lasts(effort({ ring: true }, false, true)));
    assert.ok(Math.abs(lasts(swim) - Wind.lasts(swim)) < 0.1, `${lasts(swim)} against ${Wind.lasts(swim)}`);
  });

  // Verifies: REQ-TOOL-049, REQ-WALK-062
  it('lets a swimmer out of breath go under', () => {
    const swimmer = { secondary: TOOLS.ring, dry: new Set(), tanks: new Map(), wind: { spent: false }, tank: WALK.Walker.prototype.tank };
    assert.equal(WALK.Walker.prototype.working.call(swimmer, 'floats'), true);
    swimmer.wind.spent = true;
    assert.equal(WALK.Walker.prototype.working.call(swimmer, 'floats'), false, 'the ring held up a swimmer out of breath');
    // Out of breath is the legs', not the jet's.
    assert.equal(WALK.Walker.prototype.working.call({ ...swimmer, secondary: TOOLS.jetpack }, 'flies'), true);
  });

  // Verifies: REQ-WALK-038
  it('fills again, and no further', () => {
    const w = blown();
    w.reset();
    for (let i = 0; i < 40; i++) w.breathe(0.05, true);
    for (let i = 0; i < 400; i++) w.breathe(0.05, false);
    assert.equal(w.share, 1, 'standing about did not fill it, or filled it past full');
    assert.ok(!w.spent);
  });
});

describe('the two kinds of tool', () => {
  // Verifies: REQ-TOOL-021
  it('gives every tool a kind and its own slot', () => {
    const slots = new Set();
    for (const id of TOOL_IDS) {
      const tool = toolFor(id);
      assert.ok(tool.kind === 'primary' || tool.kind === 'secondary', `${id} has no kind`);
      assert.ok(!slots.has(tool.slot), `two tools in slot ${tool.slot}`);
      slots.add(tool.slot);
    }
    assert.equal(TOOL_IDS.length, 11);
    const kinds = TOOL_IDS.map(id => toolFor(id).kind);
    assert.deepEqual(kinds, [...kinds].sort((a, b) => (a === 'primary' ? 0 : 1) - (b === 'primary' ? 0 : 1)));
    assert.equal(toolFor(DEFAULT_TOOL).kind, 'primary', 'walk mode opens with something that carries you');
  });

  // Verifies: REQ-TOOL-022
  it('lets no secondary tool hit anything', () => {
    for (const id of SECONDARY_IDS) {
      const tool = toolFor(id);
      assert.ok(isSecondary(tool));
      assert.equal(hits(tool, 'bugs'), false, `${id} catches bugs`);
      assert.equal(hits(tool, 'buildings'), false, `${id} tags buildings`);
    }
  });

  // Verifies: REQ-TOOL-021
  it('splits the row into the hand each tool goes in', () => {
    assert.deepEqual([...PRIMARY_IDS, ...SECONDARY_IDS], TOOL_IDS, 'the rows do not make up the row');
    assert.equal(PRIMARY_IDS.length, 7);
    assert.equal(SECONDARY_IDS.length, 4);
    for (const id of PRIMARY_IDS) assert.equal(isSecondary(toolFor(id)), false);
  });

  // Verifies: REQ-TOOL-026
  it('leaves three ways to catch a bug on purpose and two by the way', () => {
    const catchers = TOOL_IDS.filter(id => hits(toolFor(id), 'bugs'));
    for (const id of ['net', 'bubbles', 'extinguisher', 'rod', 'nailer', 'camera']) {
      assert.ok(catchers.includes(id), `${id} cannot catch a bug`);
    }
    assert.equal(hits(TOOLS.dart, 'bugs'), false, 'the tracking dart is for buildings');
  });

  // Verifies: REQ-TOOL-047
  it('puts a tank on what carries the walker, and on nothing else', () => {
    // A line does not run out; a jet does, or flying is simply the way you get about and
    // the walk has no shape to it. A swim runs the swimmer out instead (wind.js).
    for (const id of TOOL_IDS) {
      const tool = toolFor(id);
      if (!tool.fuel) continue;
      assert.ok(tool.flies || tool.glides, `${id} has a tank and nothing to spend it on`);
      // A parachute is spent whole in one use, and its tank is only how long it takes
      // to repack.
      if (tool.fuel.once) {
        assert.ok(tool.fuel.fills > 5, `${id} repacks in no time at all`);
        continue;
      }
      assert.ok(tool.fuel.full > 5, `${id} runs out before it is any use`);
      assert.ok(tool.fuel.fills >= tool.fuel.full, `${id} fills faster than it empties`);
    }
    assert.ok(TOOLS.jetpack.fuel, 'the jet should run out');
    assert.ok(!TOOLS.ring.fuel, 'the ring has a tank, where the swimmer is what tires');
    assert.ok(!TOOLS.grapple.fuel, 'a line does not run out');
  });

  // Verifies: REQ-TOOL-023, REQ-TOOL-025
  it('flies and floats on a carried tool and on nothing else', () => {
    assert.deepEqual(TOOL_IDS.filter(id => toolFor(id).flies), ['jetpack']);
    assert.deepEqual(TOOL_IDS.filter(id => toolFor(id).floats), ['ring']);
    // The ring was a pair of water skimmers: a choice saved under that name is the ring.
    assert.equal(toolFor('skimmers').id, 'ring');
    // Afloat in it, the walker is down in the water swimming - over a moment, so coming
    // ashore is climbing out rather than a jump - and out of it, back on their feet.
    const swimmer = { swim: 0, onWater: () => true };
    const once = WALK.Walker.prototype.swimming.call(swimmer, 0.05);
    assert.ok(once > 0 && once < 1, `in the water at once: ${once}`);
    for (let i = 0; i < 40; i++) WALK.Walker.prototype.swimming.call(swimmer, 0.05);
    assert.ok(swimmer.swim > 0.99);
    swimmer.onWater = () => false;
    for (let i = 0; i < 40; i++) WALK.Walker.prototype.swimming.call(swimmer, 0.05);
    assert.ok(swimmer.swim < 0.01);
    // Swimming, there is nothing to jump off; ashore, Space jumps again.
    const jumper = { keys: new Set(['Space']), p: { ground: true }, onWater: () => true };
    assert.equal(WALK.Walker.prototype.jumps.call(jumper), false, 'a swimmer jumped');
    jumper.onWater = () => false;
    assert.equal(WALK.Walker.prototype.jumps.call(jumper), true, 'ashore, Space does not jump');
  });

  // Verifies: REQ-TOOL-027, REQ-TOOL-041
  it('makes the dart and the nail gun opposites rather than near-copies', () => {
    const dart = TOOLS.dart.flight, nail = TOOLS.nailer.flight;
    assert.ok(nail.speed > dart.speed * 2, 'a nail is not markedly faster than a dart');
    // The lob is what their physics make of each at its own reach, not a number set
    // on them: aimed at a mark level with the muzzle, how high each goes on the way.
    const apex = (tool, d) => {
      const start = new THREE.Vector3(0, 1, 0);
      const { path } = BALLISTICS.aim(start, new THREE.Vector3(0, 1, -d), tool.flight, new THREE.Vector3());
      return Math.max(...path.map(p => p.y)) - 1;
    };
    assert.ok(apex(TOOLS.dart, TOOLS.dart.reach) > 10 * apex(TOOLS.nailer, TOOLS.nailer.reach), 'a dart is not markedly more lobbed than a nail');
    assert.ok(dart.track > 0 && !nail.track, 'only the tracking dart tracks');
    assert.ok(nail.spread > 0 && !dart.spread, 'only the nail gun scatters');
    // One is a marksman's tool and the other a hose, which is the whole of the
    // difference: the dart out-ranges the nailer several times over and goes off once
    // per click, the nailer keeps going while the trigger is held.
    assert.ok(TOOLS.dart.reach > 3 * TOOLS.nailer.reach, 'the dart barely out-ranges the nailer');
    assert.ok(!TOOLS.dart.auto, 'the dart should be one aimed shot at a time');
    assert.ok(TOOLS.nailer.auto > 0, 'the nail gun should keep firing while held');
  });

  // Verifies: REQ-TOOL-043
  it('gives a cadence only to the tools that hose rather than aim', () => {
    const held = TOOL_IDS.filter(id => toolFor(id).auto);
    assert.deepEqual(held.sort(), ['extinguisher', 'nailer']);
    for (const id of held) {
      const tool = toolFor(id);
      assert.ok(tool.auto >= 0.08 && tool.auto <= 0.3, `${id} fires at an absurd rate`);
      assert.ok(tool.projectile, `${id} has a cadence but throws nothing`);
    }
  });

  // Verifies: REQ-HUNT-037
  it('keeps what it is pointed at with one tool, and that one is the camera', () => {
    // `keeps` is what makes a use of a tool produce a photograph, and walk.js asks no
    // tool anything else about it. Two tools answering to it would mean two tools
    // filling the stash, which is not what either of them is for.
    const keepers = TOOL_IDS.filter(id => toolFor(id).keeps);
    assert.deepEqual(keepers, ['camera']);
    // ... and it is a tool that can be pointed at either kind of thing, since a
    // photograph of a bug is as good as a photograph of a wall.
    assert.equal(TOOLS.camera.targets, 'both');
  });

  // Verifies: REQ-TOOL-037
  it('builds each tool as one thing, with nothing floating beside it', () => {
    // A viewmodel is a few dozen boxes and cylinders placed by hand, and the failure
    // they have is always the same: a part is put at an angle with a length of its
    // own, the far end lands somewhere nobody measured, and the tool is carried about
    // with a piece hanging in the air next to it. Touching is enough - every part has
    // to reach some other part, and through them the one the hand is closed around.
    for (const id of TOOL_IDS) {
      const vm = TOOLS[id].viewmodel();
      vm.updateMatrixWorld(true);
      const parts = [];
      vm.traverse(o => {
        if (!o.isMesh || !o.geometry?.attributes?.position) return;
        o.geometry.computeBoundingBox();
        parts.push({
          name: o.name || o.geometry.type,
          box: o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld),
        });
      });
      assert.ok(parts.length > 2, `${id} is not much of a tool`);
      // Breadth-first from the part the tool is built around, over "these two touch".
      const touching = (a, b) => a.box.clone().expandByScalar(TOUCH).intersectsBox(b.box);
      const joined = new Set([0]), queue = [0];
      while (queue.length) {
        const i = queue.pop();
        for (let j = 0; j < parts.length; j++) {
          if (joined.has(j) || !touching(parts[i], parts[j])) continue;
          joined.add(j);
          queue.push(j);
        }
      }
      const loose = parts.filter((_, i) => !joined.has(i)).map(p => p.name);
      assert.deepEqual(loose, [], `${id} carries ${loose.length} part(s) that touch nothing: ${loose.join(', ')}`);
    }
  });

  // Verifies: REQ-TOOL-020, REQ-WALK-042
  it('keeps the walk cycle of a held tool steady when the pace changes', () => {
    // The cycle used to be read off the clock as a rate times the elapsed time, which
    // meant a change of rate re-scaled the whole of that time and threw the phase
    // hundreds of radians forward in one frame. It only showed up on a session that
    // had been open a while - which is every session by the time anybody runs.
    const vm = TOOLS.rod.viewmodel();
    let now = 3600 * 1000, was = null, jumped = 0;
    for (let i = 0; i < 400; i++) {
      now += 16;
      idleTool(vm, now, Math.min(1.5, i / 100), 0.016); // easing from a stand into a run
      if (was !== null) jumped = Math.max(jumped, Math.abs(vm.rotation.z - was));
      was = vm.rotation.z;
    }
    assert.ok(jumped < 0.02, `the tool swung ${jumped.toFixed(3)} radians between two frames`);
  });

  // Verifies: REQ-HUNT-046
  it('fits a photograph to the shape of the camera screen, not the picture', () => {
    // A photograph is the shape of the window it was taken through and the screen on
    // the back of the camera is squarer than that, so it is filled to the screen and
    // cropped. Squashing it instead is the one thing a picture must not do.
    const screen = 0.135 / 0.097;
    for (const [w, h] of [[1600, 900], [900, 1600], [1000, 723]]) {
      const vm = TOOLS.camera.viewmodel();
      const shot = new THREE.Texture();
      shot.image = { width: w, height: h };
      TOOLS.camera.shows(vm, shot);
      assert.equal(vm.userData.photo, shot);
      assert.ok(shot.repeat.x <= 1 && shot.repeat.y <= 1, 'the picture was tiled rather than cropped');
      const shown = (w * shot.repeat.x) / (h * shot.repeat.y);
      assert.ok(Math.abs(shown - screen) < 1e-6, `${w}x${h} came out at ${shown.toFixed(3)}, not ${screen.toFixed(3)}`);
    }
  });

  // Verifies: REQ-HUNT-047
  it('draws no second pass over the map while a photograph is up', () => {
    // The live view on the camera's back is the whole map rendered again. A still
    // picture is not, and asking for one while a photograph is up would be a frame's
    // work thrown away every other frame.
    const vm = TOOLS.camera.viewmodel();
    let films = 0;
    const scene = { film: () => { films++; return new THREE.Texture(); } };
    TOOLS.camera.live(vm, scene, null);
    assert.equal(films, 1, 'the live view was not drawn');
    const shot = new THREE.Texture();
    shot.image = { width: 8, height: 6 };
    TOOLS.camera.shows(vm, shot);
    TOOLS.camera.live(vm, scene, null);
    assert.equal(films, 1, 'the map was drawn again for a screen showing a photograph');
    assert.equal(vm.getObjectByName('screen').material.map, shot);
    // ... and taking it off puts the live view back.
    TOOLS.camera.shows(vm, null);
    TOOLS.camera.live(vm, scene, null);
    assert.equal(films, 2, 'the live view never came back');
  });

  // Verifies: REQ-HUNT-043
  it('brings the camera up until the picture is nearly all you can see', () => {
    // What "held up to look at" has to come to: the screen square on to the eye,
    // centered on the line of sight, filling most of the view - and no part of the tool
    // nearer than the screen itself, or the near plane cuts a hole in the picture.
    // These follow from a position and a rotation solved once and written down, so a
    // nudge to either is worth catching here rather than in the street.
    const VIEW_NEAR = 0.5, FOV = 70, NEAR = 0.02, ASPECT = 16 / 9;
    const halfV = Math.tan(((FOV / 2) * Math.PI) / 180), halfH = halfV * ASPECT;

    const held = new THREE.Group(); // walk.js hangs the tool in one of these
    held.scale.setScalar(VIEW_NEAR);
    const vm = TOOLS.camera.viewmodel();
    vm.userData.restY = vm.position.y;
    held.add(vm);
    studyTool(vm, 1);
    held.updateMatrixWorld(true);

    const screen = vm.getObjectByName('screen');
    screen.geometry.computeBoundingBox();
    const b = screen.geometry.boundingBox;
    const corners = [];
    for (const x of [b.min.x, b.max.x]) {
      for (const y of [b.min.y, b.max.y]) {
        corners.push(new THREE.Vector3(x, y, b.min.z).applyMatrix4(screen.matrixWorld));
      }
    }
    const mid = corners
      .reduce((a, c) => a.add(c), new THREE.Vector3())
      .multiplyScalar(1 / corners.length);
    const adrift = Math.hypot(mid.x, mid.y);
    assert.ok(adrift < 0.004, `the picture sits ${adrift.toFixed(3)} off the line of sight`);

    // Square on: its normal within a couple of degrees of looking straight back.
    const facing = new THREE.Vector3(0, 0, 1).transformDirection(screen.matrixWorld);
    const off = (Math.acos(Math.min(1, facing.z)) * 180) / Math.PI;
    assert.ok(off < 3, `the picture is turned ${off.toFixed(0)} degrees away from the eye`);

    const high = Math.max(...corners.map(c => Math.abs(c.y) / (-c.z * halfV)));
    const wide = Math.max(...corners.map(c => Math.abs(c.x) / (-c.z * halfH)));
    assert.ok(high > 0.8 && high <= 1, `the picture covers ${(high * 100).toFixed(0)}% of the view's height`);
    assert.ok(wide > 0.55 && wide <= 1, `the picture covers ${(wide * 100).toFixed(0)}% of the view's width`);

    let near = Infinity;
    vm.traverse(o => {
      if (!o.isMesh || !o.geometry?.attributes?.position) return;
      o.geometry.computeBoundingBox();
      near = Math.min(near, -o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld).max.z);
    });
    assert.ok(near > NEAR * 1.4, `something is ${near.toFixed(3)} from the eye, against a near plane of ${NEAR}`);

    // ... and none of it applies until it is asked for: at rest the tool is untouched.
    const rest = TOOLS.camera.viewmodel();
    const was = rest.position.clone();
    studyTool(rest, 0);
    assert.deepEqual(rest.position.toArray(), was.toArray());
  });

  // Verifies: REQ-TOOL-039
  it('builds everything it throws out of unlit parts', () => {
    // What leaves the hand ends up in the scene, and the scene has no lights in it at
    // all - so a lit material out there is drawn black, which is what a soap bubble and
    // a gout of white foam made impossible to miss.
    const scene = { bendable: m => m };
    for (const id of TOOL_IDS) {
      const tool = toolFor(id);
      if (!tool.projectile) continue;
      tool.projectile(scene).traverse(o => {
        if (o.material) assert.equal(o.material.type, 'MeshBasicMaterial', `${id} throws something lit`);
      });
    }
  });
});

// Changing hands. The wheel is a circle of wedges and a cursor, and both halves of
// that are arithmetic: which wedge an angle falls in, and which tool a ring steps to.
// Neither needs a browser, and both are what a walker feels when they flick the mouse
// - so a wedge that is off by one is a tool taken by mistake in the middle of a chase.
describe('the lights the walk camera carries', () => {
  // Verifies: REQ-TOOL-012
  it('light what is held the same wherever the walker stands and whichever way it faces', () => {
    // A directional light shines from itself toward its target, and a target that is
    // not in the scene graph never has its matrix brought up to date: it stays at the
    // world origin, and the hands are then lit from wherever the middle of the map
    // happens to be. The shading here is worked out as the renderer works it out -
    // the scene's matrices updated, each light's direction taken from its world
    // position to its target's and turned into view space - on a spread of surfaces
    // facing every way in front of the lens.
    const W = WALK.Walker.prototype;
    const scene = { viewScene: new THREE.Scene(), walkCamera: new THREE.PerspectiveCamera() };
    const w = {
      scene, hud: { dataset: {} }, primary: TOOLS.rod, secondary: null, handsOff: false,
      showTool: W.showTool, hideTool: W.hideTool, take: W.take,
    };
    w.showTool();
    const lights = [];
    w.lights.traverse(o => { if (o.isDirectionalLight) lights.push(o); });
    assert.equal(lights.length, 3, 'the key, fill and rim are not all there');
    const normals = [];
    for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
      if (x || y || z) normals.push(new THREE.Vector3(x, y, z).normalize());
    }
    const from = new THREE.Vector3(), to = new THREE.Vector3();
    const seen = (x, y, z, yaw, pitch) => {
      const camera = scene.walkCamera;
      camera.position.set(x, y, z);
      camera.rotation.set(pitch, yaw, 0, 'YXZ');
      scene.viewScene.updateMatrixWorld();
      const directions = lights.map(light => {
        from.setFromMatrixPosition(light.matrixWorld);
        to.setFromMatrixPosition(light.target.matrixWorld);
        return from.sub(to).transformDirection(camera.matrixWorldInverse).clone();
      });
      const shading = normals.map(n => lights.reduce((sum, light, i) => sum + light.intensity * Math.max(0, n.dot(directions[i])), 0));
      return { directions, shading };
    };
    const here = seen(0.4, 0.5, -0.3, 0, 0);
    // The key comes over the left shoulder: from the left, from above, from behind the lens.
    const key = here.directions[0];
    assert.ok(key.x < 0 && key.y > 0 && key.z > 0, `the key light comes from ${key.toArray().map(v => v.toFixed(2))} in view`);
    for (const [x, y, z, yaw, pitch] of [[-310, 2.5, 275, 2.4, -0.3], [520, 40, -480, -1.1, 0.5], [3, 0.5, 900, Math.PI, 0]]) {
      const there = seen(x, y, z, yaw, pitch);
      there.directions.forEach((d, i) => assert.ok(d.distanceTo(here.directions[i]) < 1e-9,
        `light ${i} at (${x}, ${z}) comes from ${d.toArray().map(v => v.toFixed(2))}, not ${here.directions[i].toArray().map(v => v.toFixed(2))}`));
      there.shading.forEach((s, i) => assert.ok(Math.abs(s - here.shading[i]) < 1e-9,
        `a surface facing ${normals[i].toArray().map(v => v.toFixed(2))} is lit ${s.toFixed(3)} at (${x}, ${z}), ${here.shading[i].toFixed(3)} near the middle`));
    }
    w.hideTool();
    assert.equal(scene.walkCamera.parent, null);
  });
});

describe('the tool switcher', () => {
  // Verifies: REQ-TOOL-053
  it('draws the row as one group of slots per hand, the left hand\'s first', () => {
    // Just enough of the page for drawSlots to build the row into: the groups are
    // what style.css keeps whole, so a narrow window puts the left hand's over the
    // right's rather than breaking either.
    const element = tag => {
      const el = {
        tag, className: '', dataset: {}, children: [], attributes: {},
        setAttribute(name, value) { el.attributes[name] = value; },
        append(...kids) { el.children.push(...kids); },
        replaceChildren(...kids) { el.children = kids; },
        querySelectorAll(selector) {
          const name = selector.slice(1), found = [];
          const walk = node => { for (const kid of node.children || []) { if (kid.className === name) found.push(kid); walk(kid); } };
          walk(el);
          return found;
        },
      };
      return el;
    };
    const saved = globalThis.document;
    globalThis.document = { ...saved, createElement: element, createElementNS: (ns, tag) => element(tag) };
    try {
      const row = element('div');
      const w = Object.assign(Object.create(WALK.Walker.prototype), {
        hud: { querySelector: q => (q === '.w-slots' ? row : null) },
        primary: TOOLS.rod, secondary: TOOLS.grapple, bare: false,
      });
      w.drawSlots();
      assert.deepEqual(row.children.map(g => g.className), ['w-hand-group', 'w-hand-group'], 'the row is not two groups');
      const [left, right] = row.children.map(g => g.children.filter(el => el.className === 'w-slot'));
      assert.deepEqual(left.map(el => el.dataset.tool), SECONDARY_IDS, 'the left hand\'s group is not its tools');
      assert.deepEqual(right.map(el => el.dataset.tool), PRIMARY_IDS, 'the right hand\'s group is not its tools');
      assert.equal(row.children[0].children[0].dataset.hand, 'left', 'the left hand\'s group does not start with its hand');
      const lit = row.querySelectorAll('.w-slot').filter(el => el.attributes['aria-selected'] === 'true').map(el => el.dataset.tool);
      assert.deepEqual(lit, ['grapple', 'rod']);
    } finally {
      globalThis.document = saved;
    }
  });

  // Verifies: REQ-TOOL-054, REQ-TOOL-055, REQ-TOOL-070
  it('numbers the row it draws, left to right', () => {
    // The fix this all exists for. The row is laid out with the carried tools on the
    // left, because that is the hand they go in, and the digits are counted along
    // that same list - so the row reads 1 to 0 from left to right rather than
    // 8, 9, 0, 1, 2, which is what assigning them by kind produced. The parachute, the
    // eleventh, has a key of its own, T, and the first slot, and the digits count on
    // from the slot after it.
    const row = SWITCH.rowOrder();
    assert.deepEqual(row, [...SECONDARY_IDS, ...PRIMARY_IDS], 'the row is not laid out by hand');
    assert.deepEqual(row.map(SWITCH.keyFor), ['T', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
    assert.deepEqual(SECONDARY_IDS.map(SWITCH.keyFor), ['T', '1', '2', '3'], 'the left hand is not T, 1, 2, 3');
    assert.deepEqual(PRIMARY_IDS.map(SWITCH.keyFor), ['4', '5', '6', '7', '8', '9', '0']);

    // And every key gets back the tool whose slot wears it.
    const numbered = row.filter(id => !TOOLS[id].key);
    for (const id of numbered) assert.equal(SWITCH.toolForKey(`Digit${SWITCH.keyFor(id)}`), id);
    assert.equal(SWITCH.toolForKey('KeyT'), 'parachute');
    // ... and walk mode keeps every one of those keys from the map, which would
    // otherwise act on it as well: a key it does not own never reaches the walker.
    const owns = code => WALK.Walker.prototype.owns.call({ active: true }, { code, key: '' });
    for (const id of row) {
      const code = TOOLS[id].key?.code ?? `Digit${SWITCH.keyFor(id)}`;
      assert.ok(owns(code), `walk mode does not own ${code}, the key for ${id}`);
    }
    // Ten numbered slots is exactly ten digits, which is the only reason the numbering
    // can be this simple; a tool past the tenth has to bring a key of its own rather
    // than take a digit another one already wears.
    assert.equal(new Set(row.map(SWITCH.keyFor)).size, TOOL_IDS.length, 'two tools share a key');
    assert.equal(numbered.length, 10, 'ten numbered slots no longer fit the ten digits');

    // Nothing that is not one of those keys picks a tool. 'KeyQ'.slice(5) is an empty
    // string and +'' is nought, so an unguarded lookup answers Q with the 0 key -
    // which would have put a nail gun in the hunting hand instead of walking the
    // carried row, and only while somebody was reaching for something else.
    for (const code of ['KeyQ', 'KeyE', 'KeyR', 'KeyW', 'Escape', 'Enter', 'Space', 'Digit', 'DigitX', 'Quote', 'Backslash', 'Backquote', 'KeyY', 'KeyZ']) {
      assert.equal(SWITCH.toolForKey(code), undefined, `${code} picked a tool`);
    }

    // A carried tool answers to its key and to Q, its own key first because that is
    // what its slot shows.
    assert.deepEqual(SWITCH.keysFor('parachute'), ['T', 'Q']);
    assert.deepEqual(SWITCH.keysFor('grapple'), ['1', 'Q']);
    assert.deepEqual(SWITCH.keysFor(PRIMARY_IDS[0]), ['4']);
  });

  // Verifies: REQ-TOOL-056
  it('cycles the off hand back to an empty one', () => {
    const ring = SWITCH.carriedRing();
    assert.deepEqual(ring, [...SECONDARY_IDS, SWITCH.EMPTY], 'nothing is not on the ring');
    // Four presses from empty come back to empty, which is what makes Q safe to lean
    // on: whatever it did, pressing it round again undoes it.
    let at = SWITCH.EMPTY;
    const seen = [];
    for (let i = 0; i < ring.length; i++) { at = SWITCH.cycle(ring, at); seen.push(at); }
    assert.deepEqual(seen, ring);
    assert.equal(at, SWITCH.EMPTY);
    // And backwards, for a ring that is walked the other way.
    assert.equal(SWITCH.cycle(ring, SWITCH.EMPTY, -1), SECONDARY_IDS[SECONDARY_IDS.length - 1]);
  });

  // Verifies: REQ-TOOL-057
  it('cycles the hunting hand and never empties it', () => {
    let at = PRIMARY_IDS[0];
    for (let i = 0; i < PRIMARY_IDS.length; i++) {
      at = SWITCH.cycle(PRIMARY_IDS, at);
      assert.ok(PRIMARY_IDS.includes(at), 'E left the hunting hand holding nothing');
    }
    assert.equal(at, PRIMARY_IDS[0], 'the hunt does not come round');
  });

  // Verifies: REQ-TOOL-058
  it('lays the wheel out the way the walker is', () => {
    const w = SWITCH.wedges();
    assert.equal(w.length, TOOL_IDS.length + 1, 'the wheel has no wedge for an empty hand');
    // Every wedge is somewhere, once, and the two halves are whole: the hunt owns the
    // right, what carries you owns the left, and there is no gap between them.
    for (const id of [...TOOL_IDS, SWITCH.EMPTY]) {
      assert.equal(w.filter(x => x.id === id).length, 1, `${id} is on the wheel ${w.filter(x => x.id === id).length} times`);
    }
    const right = w.filter(x => x.from < 180), left = w.filter(x => x.from >= 180);
    assert.deepEqual(right.map(x => x.id), PRIMARY_IDS, 'the hunt is not down the right side');
    assert.deepEqual(left.map(x => x.id).sort(), SWITCH.carriedRing().slice().sort());
    assert.equal(Math.min(...right.map(x => x.from)), 0);
    assert.equal(Math.max(...right.map(x => x.to)), 180);
    assert.equal(Math.min(...left.map(x => x.from)), 180);
    assert.equal(Math.max(...left.map(x => x.to)), 360);
  });

  // Verifies: REQ-TOOL-060
  it('points at what the cursor is over, and at nothing in the middle', () => {
    // The hub: a wheel opened and let go without moving the mouse changes no hands.
    assert.equal(SWITCH.wedgeAt(0, 0), null);
    assert.equal(SWITCH.wedgeAt(SWITCH.HUB - 1, 0), null, 'the dead zone is not the hub');
    assert.ok(SWITCH.wedgeAt(SWITCH.HUB + 2, 0), 'the ring starts somewhere else than the hub ends');
    // Straight up is the first of the hunt, straight down-left is the bare hand, and
    // the middle of every wedge is the wedge it is the middle of.
    assert.equal(SWITCH.wedgeAt(0, -120).id, PRIMARY_IDS[0]);
    assert.equal(SWITCH.wedgeAt(120, 0).id, PRIMARY_IDS[Math.floor(PRIMARY_IDS.length / 2)]);
    for (const wedge of SWITCH.wedges()) {
      const { x, y } = SWITCH.seatOf(wedge);
      assert.equal(SWITCH.wedgeAt(x, y)?.id, wedge.id, `the middle of ${wedge.id} points at something else`);
    }
    // All the way round, every angle is on exactly one wedge and never on none.
    for (let a = 0; a < 360; a += 0.5) {
      const r = (a - 90) * Math.PI / 180;
      assert.ok(SWITCH.wedgeAt(Math.cos(r) * SWITCH.RING, Math.sin(r) * SWITCH.RING), `${a} degrees is on nothing`);
    }
  });
});


describe('what the tools reach and how long they last', () => {
  // Verifies: REQ-TOOL-042
  it('sends nails across a street and no further, and scatters them round the aim', () => {
    assert.equal(TOOLS.nailer.reach, 9, 'the nail gun reaches further or shorter than a street');
    // The draw is seeded, so the spread measured here is the same on every run.
    let seed = 7;
    const rng = mock.method(Math, 'random', () => (seed = (seed * 16807) % 2147483647) / 2147483647);
    try {
      // Aimed at a point at the far end of its reach, the way walk.js scatters a nail
      // that has a target: by the tool's spread times how far it has to go.
      const aim = new THREE.Vector3(0, 1, -TOOLS.nailer.reach);
      const by = TOOLS.nailer.flight.spread * TOOLS.nailer.reach;
      const hits = Array.from({ length: 400 }, () => {
        const to = aim.clone();
        SHOTS.scatter(to, by);
        return to;
      });
      const mean = hits.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / hits.length);
      assert.ok(mean.distanceTo(aim) < by * 0.15, 'the nails do not land around where they were aimed');
      for (const axis of ['x', 'y', 'z']) {
        const off = hits.map(p => p[axis] - aim[axis]);
        assert.ok(Math.max(...off.map(Math.abs)) <= by + 1e-9, `a nail went wider than the spread along ${axis}`);
        assert.ok(Math.min(...off) < -by / 2 && Math.max(...off) > by / 2, `the nails do not spread along ${axis}`);
      }
      assert.equal(new Set(hits.map(p => p.toArray().join())).size, hits.length, 'two nails landed in one hole');
    } finally {
      rng.mock.restore();
    }
  });

  // Verifies: REQ-TOOL-052
  it('keeps the jet going longer than a swim on a full tank', () => {
    // Seconds of flight a full tank gives, burned a frame at a time the way walk.js does.
    const walker = {
      tanks: new Map(), dry: new Set(), secondary: TOOLS.jetpack, flash() {}, quip() {},
      tank: WALK.Walker.prototype.tank,
    };
    let jet = 0;
    while (walker.tank(TOOLS.jetpack) > 0 && jet < 600) { WALK.Walker.prototype.burn.call(walker, 0.05, true); jet += 0.05; }
    assert.ok(walker.dry.has('jetpack'), 'the jet never ran dry');
    // ... and of swimming a rested walker has in them, a frame at a time the same way.
    const wind = new Wind({ querySelector: () => null });
    let swim = 0;
    while (!wind.spent && swim < 600) { wind.breathe(0.05, EFFORT.swim); swim += 0.05; }
    assert.ok(jet > swim, `the jet lasts ${jet.toFixed(1)}s against a swim's ${swim.toFixed(1)}s`);
  });

  // Verifies: REQ-TOOL-050
  it('brings a tool that ran dry back once it has refilled a quarter, still in the hand', () => {
    const said = [];
    const walker = {
      tanks: new Map([['jetpack', 0]]), dry: new Set(['jetpack']), secondary: TOOLS.jetpack,
      flash: t => said.push(t), quip() {}, tank: WALK.Walker.prototype.tank,
    };
    const burn = () => WALK.Walker.prototype.burn.call(walker, 0.05, false); // held, not flying
    let t = 0;
    while (walker.dry.has('jetpack') && t < 60) { burn(); t += 0.05; }
    const tank = walker.tank(TOOLS.jetpack);
    assert.ok(!walker.dry.has('jetpack'), 'the jet never came back without being taken out again');
    assert.ok(tank >= 0.25 && tank < 0.26, `the jet came back at ${tank}, not at a quarter`);
    assert.ok(said.some(s => /ready again/.test(s)), 'nobody was told the jet was back');
  });
});

describe('a line and a jump', () => {
  // Once the line is cut, step goes on to walking, which is not what is tested here.
  const CUT = Symbol('cut');
  const step = w => { try { w.step(0.016); } catch (e) { if (e !== CUT) throw e; } };

  /** A walker being pulled along a line, with step's own logic and nothing else. */
  function pulled(keys) {
    const W = WALK.Walker.prototype;
    return {
      keys: new Set(keys), p: { x: 0, z: 0, feet: 0, yaw: 0, pitch: 0, vy: 0 }, still: false, cut: [], reeled: 0,
      pull: { to: { x: 0, y: 5, z: -10 }, t: 0, line: { speed: 17, stop: 0.25 }, jumping: keys.includes('Space') },
      cutLine(say) { this.pull = null; this.cut.push(say); throw CUT; }, reel() { this.reeled++; },
      step: W.step,
    };
  }

  // Verifies: REQ-TOOL-066
  it('keeps pulling when Space is still down from the jump the line was cast in', () => {
    const w = pulled(['Space']);
    for (let i = 0; i < 10; i++) step(w);
    assert.equal(w.cut.length, 0, 'a line cast mid-jump was cut as it bit');
    assert.equal(w.reeled, 10, 'the line did not pull');
  });

  // Verifies: REQ-TOOL-066
  it('cuts on a press of Space made once the line is out', () => {
    const w = pulled(['Space']);
    step(w);
    w.keys.delete('Space'); // the jump's Space let go ...
    step(w);
    w.keys.add('Space'); // ... and pressed again
    step(w);
    assert.deepEqual(w.cut, ['Line cut']);

    const fresh = pulled([]);
    step(fresh);
    fresh.keys.add('Space');
    step(fresh);
    assert.deepEqual(fresh.cut, ['Line cut'], 'a jump did not cut a line bitten on the ground');
  });
});

describe('the wheel, flicked', () => {
  /**
   * A walker as far as the wheel concerns it: the hands, and the wheel's own methods
   * off Walker. The wheel's face is marked as built, with stand-ins for the parts it
   * redraws - what it looks like is not what is being tested, what it takes is.
   */
  function walker() {
    const el = { hidden: true, replaceChildren() {} };
    const wheel = Object.assign(new SWITCH.ToolWheel(el), {
      built: true, seats: new Map(), name: {}, says: {},
      dot: { style: {} }, lit: { style: { setProperty() {} } },
    });
    const W = WALK.Walker.prototype;
    return {
      wheel, primary: TOOLS[DEFAULT_TOOL], secondary: null, dry: new Set(), p: {}, hooks: {},
      showing: null, active: false, firing: false, flashed: [],
      setScoped() {}, flying() { return false; }, flash(m) { this.flashed.push(m); }, quip() {},
      openWheel: W.openWheel, holding: W.holding, aimWheel: W.aimWheel,
      releaseWheel: W.releaseWheel, closeWheel: W.closeWheel, setTool: W.setTool,
    };
  }

  // Verifies: REQ-TOOL-059
  it('takes what R is let go on and puts the wheel away', () => {
    // The M31 gesture: R down, the mouse thrown out to the left-hand side where the
    // grapple gun sits, R up. The throw arrives as a handful of movements, as a
    // captured pointer delivers it.
    const w = walker();
    w.openWheel();
    assert.ok(w.wheel.open);
    const { x, y } = SWITCH.seatOf(SWITCH.wedges().find(s => s.id === 'grapple'));
    assert.ok(x < 0, 'the grapple gun is not on the left of the wheel');
    for (let i = 0; i < 4; i++) w.aimWheel(x / 4, y / 4);
    w.releaseWheel();
    assert.equal(w.wheel.open, false, 'the wheel stayed up after a flick');
    assert.equal(w.secondary?.id, 'grapple', 'the off hand does not hold the grapple gun');
    assert.equal(w.primary.id, DEFAULT_TOOL, 'the hunting hand changed as well');
  });

  // Verifies: REQ-TOOL-059
  it('puts a carried tool in the off hand for any flick to the left', () => {
    // However the flick to the left is thrown - level, a little up or a little down -
    // what lands in hand is something carried, in the carrying hand.
    for (const dy of [-60, -20, 0, 20, 60]) {
      const w = walker();
      w.openWheel();
      w.aimWheel(-130, dy);
      w.releaseWheel();
      assert.equal(w.wheel.open, false);
      assert.ok(SECONDARY_IDS.includes(w.secondary?.id), `a flick left by ${dy} put ${w.secondary?.id} in the off hand`);
      assert.equal(w.primary.id, DEFAULT_TOOL);
    }
  });

  // Verifies: REQ-TOOL-059
  it('stays up when let go without pointing anywhere', () => {
    const w = walker();
    w.openWheel();
    w.aimWheel(10, -5); // still in the hub
    w.releaseWheel();
    assert.ok(w.wheel.open, 'a tap shut the wheel');
    assert.equal(w.secondary, null);
    assert.equal(w.primary.id, DEFAULT_TOOL);
  });
});

describe('the tracker', () => {
  // Verifies: REQ-HUNT-021
  it('draws the map faded under the sweep, near the walker and turned with them', async () => {
    const { drawGround } = await import('../static/walk/tracker.js');
    const { box } = await import('./stub.mjs');
    // A drawing context that keeps each fill: its alpha, and the corners of each shape.
    const fills = [];
    let shapes = [], shape = null;
    const g = {
      save() {}, restore() {}, clip() {}, arc() {},
      beginPath() { shapes = []; },
      moveTo(x, y) { shape = [[x, y]]; shapes.push(shape); },
      lineTo(x, y) { shape.push([x, y]); },
      closePath() {},
      fill() { fills.push({ alpha: g.globalAlpha, shapes }); },
    };
    const boxes = [
      box('land', 0, 0, 40, 40),
      box('building', 0, -5, 2, 2), // ahead of a walker facing -z
      box('building', 300, 0, 2, 2), // far off the dial
    ];
    const c = 50, R = 40, k = R / 20;
    drawGround(g, boxes, { px: 0, pz: 0, sin: 0, cos: 1 }, c, R, k, () => '#000');
    assert.equal(fills.length, 2, 'the land and the buildings are not drawn apart');
    const [land, buildings] = fills;
    assert.ok(land.alpha < buildings.alpha && buildings.alpha <= 0.25, 'not faded, or the buildings no stronger than the land');
    assert.equal(land.shapes.length, 1);
    assert.equal(buildings.shapes.length, 1, 'a building off the dial is drawn');
    // Ahead is up the dial.
    const middle = buildings.shapes[0].reduce((m, [x, y]) => [m[0] + x / 4, m[1] + y / 4], [0, 0]);
    assert.ok(Math.abs(middle[0] - c) < 1e-6 && middle[1] < c - 5, `the building ahead is drawn at ${middle}`);
    // Turned about: the same building is behind, down the dial.
    fills.length = 0;
    drawGround(g, boxes, { px: 0, pz: 0, sin: Math.sin(Math.PI), cos: Math.cos(Math.PI) }, c, R, k, () => '#000');
    const behind = fills[1].shapes[0].reduce((m, [x, y]) => [m[0] + x / 4, m[1] + y / 4], [0, 0]);
    assert.ok(behind[1] > c + 5, `turned about, the building is drawn at ${behind}`);
  });
});

describe('the first arrival', () => {
  const land = { x: 3, z: -4, feet: 0.5, yaw: 0.7, pitch: -0.15 };

  // Verifies: REQ-WALK-051
  it('starts over the tallest roof and ends exactly on the landing, facing its way', () => {
    const top = 6;
    const start = WALK.arrivalAt(land, top, 0);
    assert.ok(start.feet > top, `the flight began at ${start.feet}, under the roof at ${top}`);
    assert.ok(Math.hypot(start.x - land.x, start.z - land.z) > 10, 'the flight began on the spot');
    assert.ok(start.pitch < -0.5, 'the flight did not look down over the city');
    const end = WALK.arrivalAt(land, top, 1);
    for (const k of ['x', 'z', 'feet', 'yaw', 'pitch']) assert.ok(Math.abs(end[k] - land[k]) < 1e-9, `${k} ended at ${end[k]}, not ${land[k]}`);
    // Down all the way, never back up.
    let last = start.feet;
    for (let t = 0.05; t <= 1; t += 0.05) {
      const at = WALK.arrivalAt(land, top, t);
      assert.ok(at.feet <= last + 1e-9, `the flight climbed at t=${t.toFixed(2)}`);
      last = at.feet;
    }
  });

  /** A walker as far as the arrival concerns it, with the arrival's own methods. */
  function walker() {
    const W = WALK.Walker.prototype;
    const classes = new Set();
    return {
      p: { ...land, vy: 0 }, boxes: [{ y: 0, h: 6 }], arrival: null, handsOff: false, frozen: false, shown: 0,
      hud: {
        classList: { add: c => classes.add(c), remove: c => classes.delete(c) },
        style: { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } },
      }, classes,
      hideTool() {}, showTool() { this.shown++; }, drawHud() {}, quip() {},
      startArrival: W.startArrival, arrive: W.arrive, endArrival: W.endArrival,
    };
  }

  // Verifies: REQ-WALK-051
  it('lands after its flight, and hides the HUD until then', () => {
    const w = walker();
    w.startArrival();
    assert.ok(w.classes.has('arriving'), 'the HUD was over the flight');
    assert.ok(w.p.feet > 6, 'the walker was not put up in the air');
    for (let i = 0; i < 200 && w.arrival; i++) w.arrive(0.05);
    assert.equal(w.arrival, null, 'the flight never ended');
    assert.ok(!w.classes.has('arriving'), 'the HUD stayed hidden');
    assert.equal(w.shown, 1, 'the tool did not come back');
    assert.deepEqual({ x: w.p.x, z: w.p.z, feet: w.p.feet }, { x: land.x, z: land.z, feet: land.feet });
  });

  // Verifies: REQ-WALK-051
  it('waits at the top while held, for the first walk\'s tour to be read', () => {
    const w = walker();
    w.startArrival();
    const top = { ...w.p };
    w.frozen = true;
    for (let i = 0; i < 200; i++) w.arrive(0.05);
    assert.ok(w.arrival, 'the flight ended under the tour');
    assert.deepEqual(w.p, top, 'the flight moved under the tour');
    w.frozen = false;
    for (let i = 0; i < 200 && w.arrival; i++) w.arrive(0.05);
    assert.equal(w.arrival, null, 'the flight did not go on once the tour was closed');
  });

  // Verifies: REQ-WALK-051
  it('lands at once when cut short, or when walk mode is left', () => {
    const w = walker();
    w.startArrival();
    w.arrive(0.05);
    w.endArrival(true); // a key or a click
    assert.equal(w.arrival, null);
    assert.equal(w.p.feet, land.feet, 'cutting it short did not land the walker');

    const gone = walker();
    gone.startArrival();
    gone.endArrival(false); // exit
    assert.equal(gone.p.feet, land.feet, 'walk mode would remember the walker in mid-air');
    assert.equal(gone.shown, 0, 'the tool came out on the way out of walk mode');
    assert.ok(!gone.classes.has('arriving'));
  });

  // Verifies: REQ-WALK-052
  it('gets up after dying: from the ground looking up, out of the red, onto the spot', () => {
    const start = WALK.revivalAt(land, 0);
    assert.equal(start.x, land.x);
    assert.equal(start.z, land.z);
    assert.ok(start.feet + 0.45 < land.feet + 0.15, 'the eye did not start on the ground');
    assert.ok(start.pitch > 1, 'the revival did not start looking up at the sky');
    const end = WALK.revivalAt(land, 1);
    for (const k of ['x', 'z', 'feet', 'yaw', 'pitch']) assert.ok(Math.abs(end[k] - land[k]) < 1e-9, `${k} ended at ${end[k]}, not ${land[k]}`);

    const w = walker();
    w.startArrival('rise');
    assert.ok(w.classes.has('dead') && w.classes.has('arriving'), 'the red was not over the start of it');
    assert.equal(w.hud.style.props['--dead'], '1.000');
    const reds = [];
    for (let i = 0; i < 100 && w.arrival; i++) { w.arrive(0.05); reds.push(Number(w.hud.style.props['--dead'] ?? 0)); }
    assert.equal(w.arrival, null, 'the revival never ended');
    assert.ok(reds.every((r, i) => i === 0 || r <= reds[i - 1]), 'the red came back on the way up');
    assert.ok(!w.classes.has('dead') && !('--dead' in w.hud.style.props), 'the red stayed after getting up');
    assert.equal(w.shown, 1, 'the tool did not come back');
    assert.equal(w.p.feet, land.feet);
  });

  // Verifies: REQ-WALK-052
  it('gets a drowned walker up on the nearest shore, facing inland, and nobody else', () => {
    const WATER = -0.45;
    // The bay west of x = 10, a shore east of it, and a tall building on the shore
    // nearer to the walker than any street, which is no place to get up.
    const shore = { kind: 'land', x: 30, z: 0, w: 40, d: 200, y: WATER, h: 0.45 };
    const tower = { kind: 'building', x: 6, z: 3, w: 2, d: 2, y: 0, h: 5 };
    const boxes = [shore, tower];
    const inside = (b, x, z) => Math.abs(x - b.x) <= b.w / 2 && Math.abs(z - b.z) <= b.d / 2;
    const W = WALK.Walker.prototype;
    const drowned = (x, z) => ({
      p: { x, z, feet: WATER, yaw: 2, pitch: 0.3, fly: false, vy: 0 },
      height: (px, pz) => boxes.filter(b => inside(b, px, pz)).reduce((m, b) => Math.max(m, b.y + b.h), WATER),
      boxAt: v => boxes.filter(b => inside(b, v.x, v.z) && v.y >= b.y - 0.02 && v.y <= b.y + b.h + 0.02).sort((a, b) => b.y + b.h - (a.y + a.h))[0] || null,
      ashore: W.ashore,
    });
    const w = drowned(4, 0);
    w.ashore();
    assert.ok(w.p.x > 10 && w.p.x < 12, `got up at x=${w.p.x}, not on the shore's edge`);
    assert.ok(Math.abs(w.p.z) < 0.5, `got up at z=${w.p.z}, not the nearest of the shore`);
    assert.equal(w.p.feet, 0, 'did not stand on the shore');
    assert.ok(Math.abs(w.p.yaw - Math.atan2(-1, 0)) < 1e-9, 'did not face inland');

    const dry = drowned(20, 0); // died on the shore itself: left where they fell
    dry.p.feet = 0;
    dry.ashore();
    assert.deepEqual([dry.p.x, dry.p.z, dry.p.yaw], [20, 0, 2]);
  });
});

describe('what a line holds on to', () => {
  const tower = { kind: 'building', x: 0, z: 0, y: 0, w: 1, d: 1, h: 4 };
  const street = { kind: 'land', x: 0, z: 0, y: 0, w: 10, d: 10, h: 0 };
  const grapple = TOOLS.grapple, rod = TOOLS.rod;
  // On the east face at height y, and on the roof a little in from its edge.
  const wall = y => new THREE.Vector3(0.5, y, 0);
  const roof = new THREE.Vector3(0.3, tower.h, 0.1);

  // Verifies: REQ-TOOL-067
  it('closes the grapple near a roof and nowhere lower', () => {
    const edge = tower.y + tower.h;
    assert.ok(BASE.holds(grapple, tower, roof), 'the claw let go of the roof');
    assert.ok(BASE.holds(grapple, tower, wall(edge - grapple.reel.grip + 0.01)), 'the claw let go of the parapet');
    assert.ok(!BASE.holds(grapple, tower, wall(0.2)), 'the claw held the foot of the wall');
    assert.ok(!BASE.holds(grapple, tower, wall(edge - grapple.reel.grip - 0.1)), 'the claw held halfway up');
    // The ground is still the way down off a roof.
    assert.ok(BASE.holds(grapple, street, new THREE.Vector3(3, 0, 3)), 'the claw would not bite the street');
  });

  // Verifies: REQ-TOOL-069
  it('holds the rod on a roof and never on a wall, the same every time', () => {
    for (let i = 0; i < 5; i++) {
      assert.ok(BASE.holds(rod, tower, roof), 'a cast onto the roof did not hold');
      // Even at the top of a wall, where the grapple would hold, a fish hook skips off.
      assert.ok(!BASE.holds(rod, tower, wall(tower.h - 0.05)), 'a cast at the parapet held');
      assert.ok(!BASE.holds(rod, tower, wall(1)), 'a cast at the wall held');
    }
    // What it holds on to it winds the walker up onto, as the grapple does.
    assert.ok(rod.reel.onto, 'the rod leaves the walker hanging off the wall');
    assert.ok(rod.reel.max < grapple.reel.max && rod.reel.speed < grapple.reel.speed,
      'the rod climbs as far and as fast as the grapple');
  });

  // Verifies: REQ-TOOL-067, REQ-TOOL-069
  it('sends a hook that does not hold back off the face it struck', () => {
    const at = (x, y, z) => new THREE.Vector3(x, y, z);
    assert.deepEqual(BASE.faceOf(tower, at(0.5, 1, 0.1)).toArray(), [1, 0, 0], 'the east face');
    assert.deepEqual(BASE.faceOf(tower, at(-0.1, 1, -0.5)).toArray(), [0, 0, -1], 'the north face');
    assert.deepEqual(BASE.faceOf(tower, at(0.1, 4, 0.1)).toArray(), [0, 1, 0], 'the roof');
  });
});

describe('the building in focus while it is read', () => {
  // A box seen from the front and a little above: its eight corners on the screen, as
  // scene.project would give them, the two back-bottom ones hidden behind the rest.
  const corners = [
    { x: 400, y: 500 }, { x: 600, y: 500 }, { x: 400, y: 200 }, { x: 600, y: 200 },
    { x: 430, y: 180 }, { x: 630, y: 180 }, { x: 500, y: 350 }, { x: 560, y: 320 },
  ];

  // Verifies: REQ-WALK-053
  it('outlines what is on screen of the building and nothing inside it', () => {
    const outline = WALK.hull(corners);
    const key = p => `${p.x},${p.y}`;
    assert.deepEqual(new Set(outline.map(key)),
      new Set(['400,500', '600,500', '630,180', '430,180', '400,200']), 'the wrong outline');
  });

  // Verifies: REQ-WALK-053
  it('leaves a clear, softened hole a little larger than the building, and nothing else', () => {
    const svg = WALK.focusMask(corners, 1280, 800);
    assert.match(svg, /^<svg[^>]*width="1280" height="800"/, 'the mask is not the size of the view');
    assert.match(svg, /feGaussianBlur stdDeviation="\d+"/, 'the edge of the hole is hard');
    // The hole is the second part of the path: M x,y L x,y ... Z after the view's own.
    const at = svg.match(/Z M([^Z]+)Z/)[1].split('L').map(p => p.split(',').map(Number));
    const xs = at.map(p => p[0]), ys = at.map(p => p[1]);
    // Pushed out past the building on every side: some of the street stays sharp too.
    assert.ok(Math.min(...xs) < 400 && Math.max(...xs) > 630 && Math.min(...ys) < 180 && Math.max(...ys) > 500,
      `the hole ${JSON.stringify(at)} does not take in the building and around it`);
    assert.ok(Math.max(...xs) - Math.min(...xs) < 400, 'the hole takes in half the view');
    // Too little of it on screen to say where it is: the blur stays whole.
    assert.equal(WALK.focusMask(corners.slice(0, 2), 1280, 800), '');
    assert.equal(WALK.focusMask(corners, 0, 0), '');
  });

  // Verifies: REQ-WALK-053
  it('keeps a bug being caught in a circle that follows it and grows as it comes near', () => {
    const far = WALK.bugFocus({ x: 300, y: 200 }, { x: 300, y: 196 });
    const near = WALK.bugFocus({ x: 640, y: 400 }, { x: 640, y: 340 });
    const close = WALK.bugFocus({ x: 640, y: 400 }, { x: 640, y: 100 });
    assert.deepEqual([far.x, far.y], [300, 200], 'the circle is not on the bug');
    assert.ok(far.r > 0 && far.r < near.r, `a bug across the street (${far.r}) is not ringed tighter than one nearby (${near.r})`);
    assert.ok(far.r >= 50, 'a far bug has no street around it');
    assert.ok(close.r <= 250, `a bug in the hand clears ${close.r}px of the view`);
    assert.equal(WALK.bugFocus(null, null), null, 'a bug off screen is kept in focus');
  });
});

describe('a click on the map while reading', () => {
  /**
   * A walker as far as clicked() needs one: held, with something open that makes
   * hooks.busy say no, and a lockPointer that records whether it would have been let
   * through - which is the whole of what the bug was.
   */
  const reading = (open, noLock = false) => {
    const w = {
      frozen: true, noLock, asked: null, fired: false, open: new Set(open),
      hooks: {
        busy: () => w.open.size > 0,
        onResume: () => { w.open.delete('panel'); w.open.delete('pack'); w.open.delete('stash'); },
      },
      lockPointer() { this.asked = !this.hooks.busy(); if (this.asked) this.frozen = false; },
      setFrozen(on) { this.frozen = on; if (!on) this.hooks.onResume(); },
      fire() { this.fired = true; },
    };
    return w;
  };

  // Verifies: REQ-WALK-021
  it('closes the details and takes the mouse back', () => {
    const w = reading(['panel']);
    WALK.Walker.prototype.clicked.call(w);
    assert.equal(w.open.has('panel'), false, 'the details stayed open');
    assert.equal(w.asked, true, 'the mouse was asked for from under the open details');
    assert.equal(w.fired, false, 'the click also used the tool');
  });

  // Verifies: REQ-WALK-021
  it('leaves a menu that is still open alone, holding the walker', () => {
    const w = reading(['export']);
    WALK.Walker.prototype.clicked.call(w);
    assert.equal(w.asked, false, 'the mouse was taken from under an open menu');
    assert.equal(w.frozen, true, 'the walker walked on with the menu still open');
  });

  // Verifies: REQ-WALK-021, REQ-WALK-047
  it('where the mouse is never given, walks on without using the tool', () => {
    const w = reading(['panel'], true);
    WALK.Walker.prototype.clicked.call(w);
    assert.equal(w.frozen, false);
    assert.equal(w.open.has('panel'), false);
    assert.equal(w.fired, false);
  });
});

describe('banking in flight', () => {
  // Verifies: REQ-WALK-054
  it('leans into a turn and a sideways move, only in the air, and only so far', () => {
    assert.equal(WALK.bankFor(2.2, 0, false), 0, 'turning on the spot on foot leaned the view');
    assert.equal(WALK.bankFor(0, 0, true), 0, 'flying straight is not level');
    const left = WALK.bankFor(1, 0, true), right = WALK.bankFor(-1, 0, true);
    assert.ok(left > 0 && right < 0 && Math.abs(left + right) < 1e-9, 'a left and a right turn do not lean opposite ways');
    assert.ok(WALK.bankFor(2, 0, true) > left, 'a harder turn does not lean further');
    assert.ok(WALK.bankFor(0, 1, true) < 0, 'moving right does not lean right');
    // Never over on its side, however hard the mouse is flicked.
    for (const rate of [20, -20]) assert.ok(Math.abs(WALK.bankFor(rate, 0, true)) <= 0.5, `${rate} rad/s leans too far`);
  });

  // Verifies: REQ-WALK-054
  it('eases into the bank and back out rather than jumping', () => {
    const w = { p: { yaw: 0, fly: true }, keys: new Set(), roll: 0, lastYaw: 0, frozen: false, still: false, arrival: null };
    const frame = () => WALK.Walker.prototype.bank.call(w, 1 / 60);
    w.p.yaw += 2.2 / 60; // one frame of a left turn
    frame();
    const first = w.roll;
    assert.ok(first > 0 && first < WALK.bankFor(2.2, 0, true) / 2, `the first frame leaned ${first} at once`);
    for (let i = 0; i < 120; i++) { w.p.yaw += 2.2 / 60; frame(); }
    assert.ok(Math.abs(w.roll - WALK.bankFor(2.2, 0, true)) < 0.02, `a held turn settled at ${w.roll}`);
    w.p.fly = false; // landed
    for (let i = 0; i < 180; i++) frame();
    assert.ok(Math.abs(w.roll) < 0.01, `still leaning ${w.roll} after landing`);
  });
});

describe('going under', () => {
  // Verifies: REQ-WALK-055
  it('sinks the eye and raises the water as the drowning goes on', () => {
    assert.deepEqual(WALK.drowningView(0, 1), { eye: 0, line: 0, struggle: 0, dip: 0, sway: 0 }, 'dry, and something shows');
    const at = p => WALK.drowningView(p, 0.25, true); // no bob, so the trend is the trend
    assert.ok(at(0.3).eye < 0 && at(0.7).eye < at(0.3).eye && at(1).eye < at(0.7).eye, 'the eye does not keep sinking');
    assert.ok(at(1).eye > -0.45, 'the eye went under the surface, which cannot be drawn');
    assert.ok(at(0.05).line === 0 && at(0.5).line > 0 && at(1).line === 1, 'the water does not rise to cover the view');
    // Moving, the struggle shows and fades as they tire; still, none of it does.
    assert.ok(WALK.drowningView(0.2, 1).struggle > WALK.drowningView(0.9, 1).struggle);
    const still = WALK.drowningView(0.4, 1.3, true);
    assert.equal(still.struggle, 0);
    assert.equal(still.sway, 0);
  });

  // Verifies: REQ-WALK-055
  it('reaches the bottom when the health does, and drains away on reaching a shore', () => {
    const style = new Map();
    const hud = {
      classList: { on: new Set(), toggle(c, v) { v ? this.on.add(c) : this.on.delete(c); } },
      querySelector: () => ({ style: { setProperty: (k, v) => style.set(k, +v) } }),
    };
    const w = { hud, held: null, sinking: true, sinkT: 0, sinkFrom: 90, sunk: 0 };
    const drown = (deltaTime, t) => WALK.Walker.prototype.drown.call(w, deltaTime, t * 1000);
    // 90 health at 45 a second is two seconds of water.
    w.sinkT = 1;
    drown(1 / 60, 1);
    assert.ok(Math.abs(w.sunk - 0.5) < 1e-9, `halfway through the health, ${w.sunk} under`);
    assert.ok(hud.classList.on.has('drowning'));
    w.sinkT = 2;
    drown(1 / 60, 2);
    assert.equal(w.sunk, 1);
    assert.equal(style.get('--sink'), 1, 'at the end the water does not cover the view');
    // Out: a shore reached at the last moment.
    w.sinking = false;
    let t = 2;
    for (let i = 0; i < 30; i++) drown(1 / 60, (t += 1 / 60));
    assert.ok(w.sunk > 0 && w.sunk < 1, 'getting out was a cut rather than the water draining away');
    for (let i = 0; i < 120; i++) drown(1 / 60, (t += 1 / 60));
    assert.equal(w.sunk, 0);
    assert.ok(!hud.classList.on.has('drowning'), 'the water stayed on the screen ashore');
  });
});

describe('Esc while held, and keys during the flight in', () => {
  const W = WALK.Walker.prototype;
  /** A key press as walk mode's listener receives it, recording whether it was taken. */
  const press = code => ({
    code, key: '', repeat: false, target: { closest: () => null }, taken: false,
    preventDefault() { this.taken = true; }, stopImmediatePropagation() {},
  });
  /** A walker as far as its keys concern it, with what it was asked to do recorded. */
  function walker(extra = {}) {
    const did = [];
    return Object.assign({
      active: true, frozen: true, noLock: false, arrival: null, did, flashed: [], keys: new Set(), wheelKey: () => false,
      scene: { renderer: { domElement: {} } },
      hooks: { busy: () => false, onResume: () => did.push('put away') },
      owns: W.owns, keyDown: W.keyDown, escapeHeld: W.escapeHeld,
      exit() { did.push('map'); }, setFrozen(on) { this.frozen = on; did.push(on ? 'held' : 'walk on'); },
      lockPointer() { did.push('lock'); }, flash(m) { this.flashed.push(m); },
      endArrival() { this.arrival = null; did.push('landed'); },
    }, extra);
  }

  // Verifies: REQ-WALK-056
  it('goes back to the map on Esc with nothing open, and never asks for the pointer', () => {
    const w = walker();
    w.keyDown(press('Escape'));
    assert.deepEqual(w.did, ['map']);
  });

  // Verifies: REQ-WALK-056
  it('puts away what is being read first, and stays held', () => {
    // Closing the details lets the walker go (the panel's onClose), which is the
    // state that had no mouse to look with: the walker is held again.
    const w = walker({ hooks: { busy: () => true, onResume() { w.frozen = false; w.did.push('put away'); } } });
    w.keyDown(press('Escape'));
    assert.deepEqual(w.did, ['put away', 'held']);
    assert.equal(w.frozen, true);
    assert.equal(w.flashed.length, 1, 'nothing said how to walk on');
  });

  // Verifies: REQ-WALK-056
  it('holds the walker on the Esc that frees the pointer, before the browser says it has', () => {
    // The browser has let go (no pointerLockElement) but not yet said so: the walker
    // still has it as captured. That Esc is the release, not a second Esc.
    const w = walker({ frozen: false, locked: true });
    w.keyDown(press('Escape'));
    assert.deepEqual(w.did, ['held']);
    // With nothing captured and the walker walking on, Esc goes back to the map.
    const free = walker({ frozen: false, locked: false, noLock: true });
    free.keyDown(press('Escape'));
    assert.deepEqual(free.did, ['map']);
  });

  // Verifies: REQ-WALK-056
  it('walks on from Esc where the pointer is never captured', () => {
    const w = walker({ noLock: true });
    w.keyDown(press('Escape'));
    assert.deepEqual(w.did, ['walk on']);
  });

  // Verifies: REQ-WALK-056
  it('does not give up on the pointer for refusals right after letting it go', () => {
    const w = { lockFails: 0, noLock: false, releasedAt: performance.now(), flash() {}, drawHud() {}, refused: W.refused };
    w.refused(null);
    w.refused(null);
    assert.equal(w.noLock, false, 'the browser winding down a release was taken for a frame that refuses');
    w.releasedAt = -Infinity;
    w.refused(null);
    w.refused(null);
    assert.equal(w.noLock, true, 'two refusals later no longer count');
  });

  // Verifies: REQ-WALK-047
  it('turns the view by how far the pointer went, where movementX says nothing', () => {
    // A drag without the lock as WebKit hands it over from an embedder that makes the
    // events itself: movementX is 0 for every move, and the pointer still went 15
    // pixels right and 4 up. Measured, not taken from movementX.
    const move = (x, y) => ({ clientX: x, clientY: y, movementX: 0, movementY: 0 });
    assert.deepEqual(WALK.pointerStep(move(115, 96), { x: 100, y: 100 }, false), [15, -4]);
    // Nothing seen yet (the first move, or the first after coming back into the page):
    // no step, rather than one from wherever the pointer was last.
    assert.deepEqual(WALK.pointerStep(move(115, 96), null, false), [0, 0]);
    // With the pointer captured it does not move on the screen, and movementX is all
    // there is.
    const held = { clientX: 320, clientY: 200, movementX: -7, movementY: 3 };
    assert.deepEqual(WALK.pointerStep(held, { x: 320, y: 200 }, true), [-7, 3]);
    assert.deepEqual(WALK.pointerStep({ clientX: 0, clientY: 0 }, null, true), [0, 0]);
  });

  // Verifies: REQ-WALK-051
  it('lands on any key during the flight in, not only walk mode\'s', () => {
    for (const code of ['KeyK', 'Digit1', 'KeyW', 'Slash']) {
      const w = walker({ frozen: false, arrival: {} });
      const e = press(code);
      w.keyDown(e);
      assert.deepEqual(w.did, ['landed'], `${code} did not land the walker`);
      assert.ok(e.taken, `${code} went on to do something else as well`);
    }
    const v = walker({ frozen: false, arrival: {} });
    v.keyDown(press('KeyV'));
    assert.deepEqual(v.did, ['landed', 'map'], 'V landed the walker but did not leave');
  });
});

describe('the tools\' icons', () => {
  // Verifies: REQ-TOOL-080
  it('draws every tool and the empty hand, each differently, the same in the row and on the wheel', () => {
    // An element as far as toolIcon needs one: its attributes and its markup.
    const made = [];
    const createElementNS = globalThis.document.createElementNS;
    globalThis.document.createElementNS = (ns, tag) => {
      const el = { ns, tag, attributes: {}, innerHTML: '', setAttribute(k, v) { this.attributes[k] = v; } };
      made.push(el);
      return el;
    };
    try {
      const ids = [...TOOL_IDS, SWITCH.EMPTY];
      for (const id of ids) assert.ok(ICONS.ICON_IDS.includes(id), `${id} has no icon of its own`);
      const drawn = ids.map(id => ICONS.toolIcon(id));
      assert.equal(new Set(drawn.map(svg => svg.innerHTML)).size, ids.length, 'two tools share an icon');
      for (const svg of drawn) {
        assert.equal(svg.tag, 'svg');
        assert.equal(svg.attributes.viewBox, '0 0 24 24');
        assert.equal(svg.attributes['aria-hidden'], 'true', 'an icon is read out beside the name it shows');
      }
    } finally {
      globalThis.document.createElementNS = createElementNS;
    }
  });
});

describe('the depth and the planet from the street', () => {
  // Verifies: REQ-WALK-003
  it('leaves + and - to the map\'s depth and curves the planet on [ ] and the page keys', () => {
    const owns = (code, key) => WALK.Walker.prototype.owns.call({ active: true }, { code, key });
    for (const [code, key] of [['Equal', '+'], ['Equal', '='], ['Minus', '-'], ['Minus', '_'], ['BracketRight', '+'], ['Slash', '-']]) {
      assert.equal(owns(code, key), false, `walk mode took ${key} (${code}) from the map's depth`);
    }
    for (const [code, key] of [['BracketRight', ']'], ['BracketLeft', '['], ['PageUp', 'PageUp'], ['PageDown', 'PageDown']]) {
      assert.equal(owns(code, key), true, `walk mode does not curve the planet on ${key}`);
    }
  });
});

describe('going under, in each style', () => {
  // Verifies: REQ-WALK-055
  it('names the water as the style has it', () => {
    const kind = style => WALK.Walker.prototype.waterKind.call({ scene: { style } });
    assert.match(kind('city').sinking, /water/);
    assert.equal(kind('circuit').cause, 'The backplane');
    assert.equal(kind('galaxy').cause, 'The void');
    assert.equal(kind(undefined).cause, 'The water');
  });
});

describe('the toolbar in the street', () => {
  // Verifies: REQ-WALK-023
  it('keeps the depth buttons and takes away what moves the map\'s own camera', async () => {
    const { readFile } = await import('node:fs/promises');
    const page = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
    const tag = id => page.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0] ?? '';
    const group = page.match(/<div[^>]*aria-label="Expansion"[^>]*>/)?.[0] ?? '';
    assert.ok(group && !group.includes('data-map-only'), 'the depth buttons are hidden while walking');
    for (const id of ['expand-level', 'collapse-level']) assert.ok(tag(id) && !tag(id).includes('data-map-only'));
    for (const id of ['rotate-left', 'rotate-right', 'fit', 'reset-view']) assert.ok(tag(id).includes('data-map-only'), `${id} is offered in the street`);
  });
});

describe('the planet changing size', () => {
  // A walker as far as the radius concerns it: a scene that records what it is told.
  function walker() {
    const drawn = [];
    const w = Object.assign(Object.create(WALK.Walker.prototype), {
      radius: 40, shownRadius: 40, p: { feet: 0 }, limits: null,
      scene: { setRadius: r => drawn.push(r), scene: { fog: {} } }, drawHud() {},
    });
    return { w, drawn };
  }

  // Verifies: REQ-WALK-009
  it('eases the curvature to the new radius rather than jumping to it', () => {
    const { w, drawn } = walker();
    w.setRadius(50, true);
    assert.equal(w.radius, 50, 'the radius asked for is not the one shown on the HUD');
    assert.equal(drawn.length, 0, 'the planet changed size in the frame the key was pressed');
    w.easeRadius(1 / 60);
    assert.ok(drawn[0] > 40 && drawn[0] < 50, `the first frame drew ${drawn[0]}`);
    for (let i = 0; i < 60; i++) w.easeRadius(1 / 60);
    assert.equal(w.shownRadius, 50, 'the planet never settled on the radius asked for');
    const frames = drawn.length;
    w.easeRadius(1 / 60);
    assert.equal(drawn.length, frames, 'a settled planet is still being redrawn');
  });

  // Verifies: REQ-WALK-009
  it('changes at once where it is not eased', () => {
    const { w, drawn } = walker();
    w.setRadius(80);
    assert.deepEqual(drawn, [80]);
    assert.equal(w.shownRadius, 80);
  });
});

describe('the walker in the wind', () => {
  // A walker as far as a stride concerns it, on flat open ground.
  function walker(p) {
    return Object.assign(Object.create(WALK.Walker.prototype), {
      p: { x: 0, z: 0, feet: 0, ground: true, fly: false, ...p }, airNow: new THREE.Vector3(2, 0, 0),
      height: () => 0, railed: () => false, spans: new Map(), secondary: null, dry: new Set(),
    });
  }
  const still = { x: 0, y: 0, z: 0, magnitude: 0 }, ahead = { x: 0, y: 0, z: -1, magnitude: 1 };

  // Verifies: REQ-TOOL-081
  it('leaves somebody standing where they stand, and leans on them more the less they hold on', () => {
    const standing = walker(), walking = walker(), jumping = walker({ ground: false, feet: 0.3 }), flying = walker({ fly: true, ground: false, feet: 3 });
    // A jet strapped on, standing on the ground: their feet hold them, not the jet.
    const parked = walker({ fly: true });
    parked.stride(still, 10, 1);
    assert.equal(parked.p.x, 0, 'the wind moved somebody standing on the ground with a jet on');
    standing.stride(still, 3.2, 1);
    walking.stride(ahead, 3.2, 1);
    jumping.stride(ahead, 3.2, 1);
    flying.stride(ahead, 10, 1);
    assert.equal(standing.p.x, 0, 'the wind moved somebody standing still');
    assert.ok(walking.p.x > 0 && walking.p.x < jumping.p.x && jumping.p.x < flying.p.x,
      `carried ${walking.p.x} walking, ${jumping.p.x} in the air, ${flying.p.x} under a jet`);
    assert.ok(flying.p.x < 2, 'a jet held nothing against the wind');
  });
});

describe('the tracker closing in', () => {
  // A walker as far as the sweep's zoom concerns it: at the origin, a dial to scale.
  function sweep() {
    const canvas = { width: 0, height: 0, style: {} };
    const w = Object.assign(Object.create(WALK.Walker.prototype), { p: { x: 0, z: 0 }, radarRange: 100, radarZoom: 1 });
    return { w, at: d => { for (let i = 0; i < 200; i++) w.zoomRadar(canvas, [{ x: 0, z: -d }, { x: 0, z: -300 }], 0.05); return w; } };
  }

  // Verifies: REQ-HUNT-025
  it('grows as soon as a target is some way off, and most the nearer it is', () => {
    const far = sweep().at(60).radarZoom, mid = sweep().at(30).radarZoom, near = sweep().at(6).radarZoom;
    assert.equal(far.toFixed(2), '1.00', 'the dial grew for a target a long way off');
    assert.ok(mid > 1.35, `the dial is at ${mid.toFixed(2)} with a target thirty units off`);
    assert.ok(near > mid && near < 1.9, `the dial is at ${near.toFixed(2)} next to a target`);
    // And the range pulls in round the nearest rather than holding the whole map.
    assert.ok(sweep().at(30).radarRange < 80);
  });
});

const { Shadows, shadowOf } = await import('../static/walk/shadows.js');

describe('shadows of what moves', () => {
  /** Shadows over a flat street at `ground`, a ramp rising along x past x = 5. */
  function shadows(ground = 0) {
    const added = [];
    const s = new Shadows({ scene: { add: o => added.push(o) }, bendable: m => m });
    const w = {
      p: { x: 0, z: 0, feet: ground, ground: true },
      body: { group: { visible: true } },
      balls: new Map(),
      bugs: null,
      height: (x) => ground + Math.max(0, x - 5) * 0.3,
    };
    return { s, w, added };
  }
  const placed = (s, i) => {
    const m = new THREE.Matrix4(), at = new THREE.Vector3(), turn = new THREE.Quaternion(), size = new THREE.Vector3();
    s.mesh.getMatrixAt(i, m);
    m.decompose(at, turn, size);
    return { at, turn, size, dark: s.dark.array[i] };
  };

  // Verifies: REQ-WALK-064
  it('fades and widens a shadow the higher its caster, gone at its height', () => {
    const near = shadowOf(0, 0.1, 2), mid = shadowOf(1, 0.1, 2), gone = shadowOf(2, 0.1, 2);
    assert.equal(near.dark, 1);
    assert.ok(mid.dark < near.dark && mid.dark > 0 && mid.size > near.size, `half way up ${JSON.stringify(mid)}`);
    assert.equal(gone.dark, 0);
    assert.equal(shadowOf(-1, 0.1, 2).dark, 1, 'below the ground');
  });

  // Verifies: REQ-WALK-064
  it('lays the walker\'s shadow under their feet, fainter in the air, on the slope of a ramp', () => {
    const { s, w, added } = shadows(0.28);
    assert.ok(added.includes(s.mesh));
    s.update(w);
    assert.equal(s.mesh.count, 1);
    const standing = placed(s, 0);
    assert.ok(Math.abs(standing.at.y - 0.28) < 1e-6 && standing.dark === 1, `standing ${JSON.stringify(standing)}`);
    // Jumping, the shadow stays on the ground, fainter and wider.
    Object.assign(w.p, { feet: 0.28 + 0.4, ground: false });
    s.update(w);
    const up = placed(s, 0);
    assert.ok(Math.abs(up.at.y - 0.28) < 1e-6, 'the shadow went up with the walker');
    assert.ok(up.dark < 1 && up.size.x > standing.size.x, `in the air ${JSON.stringify(up)}`);
    // On the ramp, it lies along its slope rather than flat into it.
    Object.assign(w.p, { x: 7, feet: w.height(7), ground: true });
    s.update(w);
    const tilt = new THREE.Vector3(0, 1, 0).applyQuaternion(placed(s, 0).turn);
    assert.ok(tilt.x < -0.2, `flat on a ramp ${tilt.toArray()}`);
    // No body drawn, no shadow; out of walk mode, none at all.
    w.body.group.visible = false;
    s.update(w);
    assert.equal(s.mesh.count, 0);
    assert.equal(s.mesh.visible, false);
  });

  // Verifies: REQ-WALK-064
  it('casts a ball\'s and a bug\'s shadow, a bug on a wall onto the wall', () => {
    const { s, w } = shadows();
    w.body.group.visible = false;
    w.balls.set('court', { r: 0.05, mesh: { visible: true, position: new THREE.Vector3(1, 0.05, 1) } });
    const wall = { position: new THREE.Vector3(2, 1, 0), up: new THREE.Vector3(1, 0, 0), scale: 1, caught: false };
    const caught = { position: new THREE.Vector3(2, 1, 1), up: new THREE.Vector3(0, 1, 0), scale: 1, caught: true };
    const far = { position: new THREE.Vector3(200, 0, 0), up: new THREE.Vector3(0, 1, 0), scale: 1, caught: false };
    w.bugs = { group: { visible: true }, bugs: [wall, caught, far] };
    s.update(w);
    assert.equal(s.mesh.count, 2, 'a caught bug or one far off casts a shadow');
    const ball = placed(s, 0), bug = placed(s, 1);
    assert.ok(ball.dark === 1 && Math.abs(ball.at.x - 1) < 1e-6, `the ball's ${JSON.stringify(ball)}`);
    const facing = new THREE.Vector3(0, 1, 0).applyQuaternion(bug.turn);
    assert.ok(facing.x > 0.99, `a bug on a wall casts onto ${facing.toArray()}`);
    assert.ok(bug.at.x < 2, 'the shadow is not on the wall under the bug');
    s.hide();
    assert.equal(s.mesh.visible, false);
  });
});
