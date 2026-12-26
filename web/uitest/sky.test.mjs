// Walk mode's sky painted once (skybake.js), its haze warmed toward the sun (haze.js)
// and the two bands of light on its walls (cityglsl.js sunlit).
//
// The drawing is WebGL's; checked here is what is drawn when, into what, with which
// shader text, and that the renderer is left as it was found.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import './stub.mjs';

const THREE = await import('../static/vendor/three.module.min.js');
const { bakeSky, FULL } = await import('../static/walk/skybake.js');
const { installHaze, SUN } = await import('../static/map/haze.js');
const { makeSky, SKY_GLSL } = await import('../static/map/city.js');
const { CITY_FRAG_HEAD } = await import('../static/map/cityglsl.js');
const { MapScene } = await import('../static/map/scene.js');

function recorder() {
  const passes = [];
  let target = 'canvas';
  return {
    passes, autoClear: false,
    getRenderTarget: () => target,
    setRenderTarget(t) { target = t; },
    render(scene) { passes.push({ target, material: scene.material, clear: this.autoClear }); },
  };
}

const curve = () => ({ uNight: { value: 0 }, uTime: { value: 0 }, uStyle: { value: 0 } });

describe('the sky painted once', () => {
  // Verifies: REQ-WALK-067
  it('is drawn into an equirectangular picture, painted, and leaves the renderer as it was', () => {
    const r = recorder(), sky = makeSky(curve());
    const target = bakeSky(r, sky, FULL);
    // Two halves, each an equirectangular picture: the still sky and the clouds.
    assert.equal(target.width, FULL);
    assert.equal(target.height, FULL);
    assert.equal(target.texture.wrapS, THREE.RepeatWrapping, 'the seam at the back would show');
    assert.equal(target.texture.generateMipmaps, false);
    assert.equal(r.passes.length, 1);
    assert.equal(r.passes[0].target, target);
    assert.ok('PAINTED' in r.passes[0].material.defines);
    assert.match(r.passes[0].material.fragmentShader, /clouds \? skyClouds\(d\) : vec4\(skyStill\(d\), 0\.0\)/);
    assert.equal(r.getRenderTarget(), 'canvas');
    assert.equal(r.autoClear, false);
    // The same size again is the same picture; another is a new one.
    assert.equal(bakeSky(r, sky, FULL, target), target);
    assert.notEqual(bakeSky(r, sky, FULL / 2, target).width, FULL);
  });

  // Verifies: REQ-WALK-067
  it('is painted again only when what it shows changes', () => {
    let bakes = 0;
    const sky = makeSky(curve());
    const scene = Object.assign(Object.create(MapScene.prototype), {
      flat: false, colors: {}, style: 'city', sky, curve: curve(),
      renderer: Object.assign(recorder(), { render() { bakes++; }, extensions: { has: () => true } }),
    });
    scene.paintSky();
    scene.paintSky();
    assert.equal(bakes, 1, 'a sky that has not changed was painted again');
    assert.ok('BAKED' in sky.material.defines, 'the dome does not look the painting up');
    assert.equal(sky.material.uniforms.uBaked.value, scene.skyTarget.texture);
    sky.material.uniforms.uTop.value.set('#03060d');
    scene.paintSky();
    assert.equal(bakes, 2);
    scene.style = 'galaxy';
    scene.paintSky();
    assert.equal(bakes, 3);
    // Where half floats cannot be drawn into, the sky stays worked out live.
    const plain = makeSky(curve());
    Object.assign(scene, { sky: plain, skyPainted: null, renderer: Object.assign(recorder(), { extensions: { has: () => false } }) });
    scene.paintSky();
    assert.ok(!('BAKED' in plain.material.defines));
  });

  // Verifies: REQ-WALK-067
  it('is tried again after a painting that failed, and the renderer is put back', () => {
    const sky = makeSky(curve()), r = recorder();
    r.render = () => { throw new Error('lost'); };
    const scene = Object.assign(Object.create(MapScene.prototype), {
      flat: false, colors: {}, style: 'city', sky, curve: curve(), renderer: Object.assign(r, { extensions: { has: () => true } }),
    });
    assert.throws(() => scene.paintSky());
    assert.equal(scene.skyPainted, undefined);
    assert.equal(r.getRenderTarget(), 'canvas');
    assert.equal(r.autoClear, false);
  });

  // Verifies: REQ-WALK-067
  it('draws the stars and the sun live, over the painting', () => {
    const sky = makeSky(curve());
    // The clouds turn with the wind; the still half, with the sun's glow and the
    // galaxy, does not, so it stays under the live sun and stars.
    assert.match(sky.material.fragmentShader, /texture2D\(uBaked, vec2\(uv\.x \+ uSpin, 0\.5 \+ uv\.y \* 0\.5\)\)/);
    assert.match(sky.material.fragmentShader, /texture2D\(uBaked, vec2\(uv\.x, uv\.y \* 0\.5\)\)/);
    assert.match(sky.material.fragmentShader, /skyDetail\(d, base\)/);
    // The stars are not in the painting.
    const base = SKY_GLSL.slice(SKY_GLSL.indexOf('vec3 skyStill'), SKY_GLSL.indexOf('vec3 skyDetail'));
    assert.doesNotMatch(base, /stars\(|hash13\(floor\(d \* 420/);
  });
});

describe('the haze', () => {
  // Verifies: REQ-WALK-066
  it('warms the fog toward the sun without a uniform of its own', () => {
    const chunks = {
      fog_pars_vertex: '#ifdef USE_FOG\n\tvarying float vFogDepth;\n#endif',
      fog_vertex: '#ifdef USE_FOG\n\tvFogDepth = - mvPosition.z;\n#endif',
      fog_pars_fragment: '#ifdef USE_FOG\n\tuniform vec3 fogColor;\n#endif',
      fog_fragment: '#ifdef USE_FOG\n\tgl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );\n#endif',
    };
    assert.ok(installHaze(chunks));
    assert.match(chunks.fog_fragment, /mix\( gl_FragColor\.rgb, haze\( fogColor \), fogFactor \)/);
    assert.match(chunks.fog_vertex, /vHazeView = \(vec4\(mvPosition\.xyz, 0\.0\) \* viewMatrix\)\.xyz/);
    assert.match(chunks.fog_pars_fragment, new RegExp(SUN.x.toFixed(4)));
    assert.doesNotMatch(chunks.fog_pars_fragment, /uniform (?!vec3 fogColor)/, 'the haze asks every material for a uniform');
  });
});

describe('two bands of light', () => {
  // Verifies: REQ-WALK-066
  it('are walk mode\'s alone and scale brightness, tinting only the ground\'s own surfaces', () => {
    const color = CITY_FRAG_HEAD.slice(CITY_FRAG_HEAD.indexOf('vec3 cityColor(vec3 base) {'));
    assert.match(color, /bool banded = uBend > 0\.5 && abs\(n\.y\) <= 0\.5;/, 'the isometric map or a roof is banded');
    // The face's own shade comes off before the wall is painted, and the sun's goes on after.
    assert.match(color, /if \(banded\) base \/= abs\(n\.x\) > 0\.5 \? 0\.62 : 0\.78;/);
    assert.match(color, /return banded \? sunlit\(c, n, floor\(vKind \+ 0\.5\)\) : c;/);
    const body = CITY_FRAG_HEAD.slice(CITY_FRAG_HEAD.indexOf('vec3 sunlit(vec3 c, vec3 n, float kind) {'));
    // A data color is multiplied by one number; only kinds 0, 1 and 6 (land, streets,
    // terraces) are tinted.
    assert.match(body, /vec3 banded = c \* mix\(/);
    assert.match(body, /if \(kind < 1\.5 \|\| kind > 5\.5\) banded = mix\(banded, banded \* vec3/);
  });
});
