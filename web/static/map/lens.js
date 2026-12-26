// The finishing pass: what the picture goes through between the scene and the screen
// when the Glow setting allows it (scene.js lensFor).
//
// The scene is drawn into an offscreen picture in half floats, so what is brighter
// than white stays brighter than white. Only what emits light is drawn that bright -
// the galaxy's conduits, lit windows at night, lamps, flames, the arcs' cores on a
// dark map (scene.js setEmit) - so only that blooms, and no building or roof does,
// however light its color. The bloom is a chain of ever smaller copies of what
// exceeds white, blurred as they are made and added back up again, which spreads a
// light over a wide area for a few cheap passes at a quarter of the pixels and less.
//
// The composite then adds the bloom, darkens the corners a little (the same share of
// every channel, so no hue moves), and dithers by half a step of the eight-bit output
// so that a sky's or a sea's gradient does not band. Nothing grades color: the data
// palette reaches the screen as it was painted (REQ-A11Y-001, REQ-MAP-051).
//
// In flight (walk.js) it also draws speed lines and blurs the edges of the picture
// along the way the walker is going, leaving the middle sharp (setRush).
//
// Nothing here runs unless a frame is drawn: the map still renders on demand.
//
// Implements: REQ-MAP-071, REQ-WALK-065

import * as THREE from '../vendor/three.module.min.js';

/** How many times the bloom halves the picture after the first half. */
export const LEVELS = 4;
/** How much of the bloom is added back, and how dark the corners go. */
export const BLOOM = 0.55, VIGNETTE = 0.07;

export class Lens {
  /** `samples`: the multisampling of the scene's picture, as many as the GPU allows of four. */
  constructor(samples = 4) {
    this.samples = samples;
    this.scene = null;  // the picture the scene is drawn into
    this.chain = [];    // the bloom's levels, the first at half the size
    this.size = new THREE.Vector2();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.uniforms = {
      uSource: { value: null }, uTexel: { value: new THREE.Vector2() },
      uScene: { value: null }, uBloom: { value: null }, uBloomStrength: { value: BLOOM },
      uVignette: { value: VIGNETTE }, uFrame: { value: 0 },
      uRush: { value: 0 }, uFocus: { value: new THREE.Vector2() }, uLines: { value: 0 }, uAspect: { value: 1 },
    };
    this.bright = pass(this.uniforms, BRIGHT_FRAG);
    this.down = pass(this.uniforms, DOWN_FRAG);
    this.up = pass(this.uniforms, UP_FRAG, true);
    this.composite = pass(this.uniforms, COMPOSITE_FRAG);
  }

  /**
   * Readies the picture for a frame drawn `width` by `height` pixels and makes it the
   * renderer's target: the scene's passes that follow are drawn into it.
   */
  begin(renderer, width, height) {
    if (!this.scene || this.size.x !== width || this.size.y !== height) this.resize(width, height);
    renderer.setRenderTarget(this.scene);
  }

  resize(width, height) {
    this.dispose(false);
    this.size.set(width, height);
    this.scene = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples: this.samples });
    let w = width, h = height;
    for (let k = 0; k <= LEVELS; k++) {
      w = Math.max(1, w >> 1);
      h = Math.max(1, h >> 1);
      this.chain.push(new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false }));
    }
  }

  /**
   * Finishes the frame begun: the bloom (unless `bloom` is false), then the composite
   * onto the canvas. `rush` 0 to 1: how fast the walker flies, for the speed lines and
   * the blur; `focus`: where on the screen they are heading, -1 to 1 each way;
   * `lines`: the speed lines' frame, which changes only twelve times a second.
   */
  finish(renderer, { bloom = true, rush = 0, focus = null, lines = 0 } = {}) {
    const u = this.uniforms;
    const clearAlpha = renderer.getClearAlpha();
    if (bloom) {
      this.draw(renderer, this.bright, this.scene.texture, this.chain[0]);
      for (let k = 1; k < this.chain.length; k++) this.draw(renderer, this.down, this.chain[k - 1].texture, this.chain[k]);
      // Back up, each level added onto the one above it.
      for (let k = this.chain.length - 1; k > 0; k--) this.draw(renderer, this.up, this.chain[k].texture, this.chain[k - 1], false);
    }
    u.uScene.value = this.scene.texture;
    u.uBloom.value = this.chain[0].texture;
    u.uBloomStrength.value = bloom ? BLOOM : 0;
    u.uTexel.value.set(1 / this.size.x, 1 / this.size.y);
    u.uAspect.value = this.size.x / Math.max(1, this.size.y);
    u.uFrame.value = (u.uFrame.value + 1) % 64;
    u.uRush.value = rush;
    u.uLines.value = lines;
    u.uFocus.value.copy(focus || ORIGIN);
    this.quad.material = this.composite;
    renderer.setRenderTarget(null);
    renderer.render(this.quad, this.camera);
    renderer.setClearAlpha(clearAlpha);
  }

  // One full-screen pass of `material` from `source` into `target`.
  draw(renderer, material, source, target, clear = true) {
    const u = this.uniforms;
    u.uSource.value = source;
    u.uTexel.value.set(1 / source.image.width, 1 / source.image.height);
    this.quad.material = material;
    renderer.setRenderTarget(target);
    const auto = renderer.autoClear;
    renderer.autoClear = clear;
    renderer.render(this.quad, this.camera);
    renderer.autoClear = auto;
  }

  /** Frees the pictures; `all` the materials too, for good. */
  dispose(all = true) {
    this.scene?.dispose();
    for (const t of this.chain) t.dispose();
    this.scene = null;
    this.chain = [];
    if (all) {
      for (const m of [this.bright, this.down, this.up, this.composite]) m.dispose();
      this.quad.geometry.dispose();
    }
  }
}

const ORIGIN = new THREE.Vector2();

function pass(uniforms, fragmentShader, add = false) {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: QUAD_VERT,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
    ...(add ? { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor } : { blending: THREE.NoBlending }),
  });
}

const QUAD_VERT = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// What exceeds white, at half the size: four bilinear taps (sixteen pixels), each
// weighed down the brighter it is, so that one pixel far brighter than the rest
// does not flicker into a blob as the view moves.
const BRIGHT_FRAG = `
uniform sampler2D uSource;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 over(vec2 at) {
  vec3 c = texture2D(uSource, at).rgb;
  float l = max(c.r, max(c.g, c.b));
  // Nothing up to white blooms at all, so no surface of the map does; above it a
  // soft knee, so what is only just brighter blooms only a little.
  float over = max(l - 1.0, 0.0);
  float excess = over * over / (over + 0.15);
  return c * (excess / max(l, 1e-4)) / (1.0 + excess * 0.5);
}
void main() {
  vec2 o = uTexel * 0.5;
  vec3 c = over(vUv + vec2(-o.x, -o.y)) + over(vUv + vec2(o.x, -o.y)) + over(vUv + vec2(-o.x, o.y)) + over(vUv + vec2(o.x, o.y));
  gl_FragColor = vec4(min(c * 0.25, vec3(32.0)), 1.0);
}
`;

// Halving: a box of four bilinear taps between the texels, sixteen texels in all.
const DOWN_FRAG = `
uniform sampler2D uSource;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 o = uTexel;
  vec3 c = texture2D(uSource, vUv + vec2(-o.x, -o.y)).rgb + texture2D(uSource, vUv + vec2(o.x, -o.y)).rgb
    + texture2D(uSource, vUv + vec2(-o.x, o.y)).rgb + texture2D(uSource, vUv + vec2(o.x, o.y)).rgb;
  gl_FragColor = vec4(c * 0.25, 1.0);
}
`;

// Doubling: a tent of nine taps, added onto the level above.
const UP_FRAG = `
uniform sampler2D uSource;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 o = uTexel;
  vec3 c = texture2D(uSource, vUv).rgb * 4.0;
  c += (texture2D(uSource, vUv + vec2(o.x, 0.0)).rgb + texture2D(uSource, vUv - vec2(o.x, 0.0)).rgb
    + texture2D(uSource, vUv + vec2(0.0, o.y)).rgb + texture2D(uSource, vUv - vec2(0.0, o.y)).rgb) * 2.0;
  c += texture2D(uSource, vUv + o).rgb + texture2D(uSource, vUv - o).rgb
    + texture2D(uSource, vUv + vec2(o.x, -o.y)).rgb + texture2D(uSource, vUv + vec2(-o.x, o.y)).rgb;
  gl_FragColor = vec4(c / 16.0, 1.0);
}
`;

const COMPOSITE_FRAG = `
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform float uBloomStrength;
uniform float uVignette;
uniform float uFrame;
uniform float uRush;
uniform vec2 uFocus;
uniform float uLines;
uniform float uAspect;
varying vec2 vUv;
float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  vec2 screen = vUv * 2.0 - 1.0;
  vec2 fromFocus = screen - uFocus;
  vec3 c = texture2D(uScene, vUv).rgb;
  // In flight: the edges smeared along the way the picture streams past, away from
  // where the walker is heading; the middle stays sharp.
  if (uRush > 0.0) {
    // The middle of the screen stays sharp wherever the walker is heading.
    float edge = smoothstep(0.45, 1.25, length(screen * vec2(1.0, 1.0 / uAspect)) * 1.1);
    vec2 smear = fromFocus * 0.5 * 0.035 * uRush * edge;
    float jitter = hash(gl_FragCoord.xy + uFrame) - 0.5;
    vec3 sum = c;
    for (int k = 1; k <= 4; k++) sum += texture2D(uScene, vUv - smear * (float(k) + jitter) * 0.5).rgb;
    c = sum / 5.0;
  }
  c += texture2D(uBloom, vUv).rgb * uBloomStrength;
  // Corners: the same share off every channel.
  c *= 1.0 - uVignette * smoothstep(0.6, 1.5, length(screen * vec2(1.0, 0.8)));
  if (uRush > 0.0) {
    // Speed lines: thin rays out from the focus, a few of the many directions at a
    // time, changing only twelve times a second, kept out of the middle.
    float angle = atan(fromFocus.y, fromFocus.x * uAspect);
    float slot = angle * 240.0 / 6.2831853;
    float ray = floor(slot);
    float on = step(0.9, hash(vec2(ray, uLines)));
    // Thinner toward the middle, where a ray's slot is narrow on the screen anyway.
    float across = abs(fract(slot) - 0.5);
    float thin = 1.0 - smoothstep(0.04, 0.12, across);
    float r = length(screen * vec2(1.0, 1.0 / uAspect)) * 1.1;
    float reach = smoothstep(0.7 + 0.25 * hash(vec2(ray, uLines + 7.0)) - 0.15 * uRush, 1.3, r);
    c = mix(c, vec3(1.0), on * thin * reach * 0.4 * uRush);
  }
  gl_FragColor = vec4(c, 1.0);
  #include <colorspace_fragment>
  // Half a step of eight bits either way, against banding.
  gl_FragColor.rgb += (hash(gl_FragCoord.xy + uFrame * 7.0) - 0.5) / 255.0;
}
`;
