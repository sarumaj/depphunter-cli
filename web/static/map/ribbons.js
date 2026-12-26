// The dependency arcs of a selection, drawn as ribbons of light: one mesh and one draw
// call for all of them, however many there are.
//
// Each arc is a raised quadratic curve from its source's roof to its target's, laid
// down as a strip of vertex pairs along the curve. The vertex shader turns every pair
// to face the camera and spreads it to the arc's width - never narrower on screen than
// MIN_PX, so a thin arc seen from far away stays a line instead of breaking into
// dashes, and one drawn wider than it is grows fainter instead of heavier. The strip
// is wider than the arc itself: the fragment shader paints a solid core in the middle,
// antialiased by its own pixel footprint, and a soft halo around it, laid on like
// paint over a light map and added like light over a dark one.
//
// Direction is told by shape as well as by color (REQ-A11Y-002): chevrons along the
// core point at the target, and the arc widens into an arrow head just before it.
// For a moment after a selection they flow toward the target (scene.js setArcs); with
// reduced motion they stand still, which still says which way the arc runs.
//
// Implements: REQ-MAP-009, REQ-MAP-026

import * as THREE from '../vendor/three.module.min.js';

/** The narrowest an arc's core is drawn, in CSS pixels. */
export const MIN_PX = 1.6;
/** How far the halo reaches, in core half-widths from the middle. */
export const HALO = 2.4;
/** Segments along an arc's body, and the head's width over the body's. */
export const SEGMENTS = 32, HEAD_WIDTH = 2.6;
/** How many seconds the chevrons flow toward the target after a selection. */
export const FLOW_SECONDS = 2;

/**
 * An arc's curve: from the top of `from` to the top of `to`, raised above both by a
 * share of the distance, so a long arc clears the buildings in between.
 */
export function arcCurve(a) {
  const p0 = new THREE.Vector3(a.from.x, a.from.y + a.from.h, a.from.z);
  const p2 = new THREE.Vector3(a.to.x, a.to.y + a.to.h, a.to.z);
  const mid = p0.clone().add(p2).multiplyScalar(0.5);
  mid.y = Math.max(p0.y, p2.y) + 1.5 + p0.distanceTo(p2) * 0.3;
  return new THREE.QuadraticBezierCurve3(p0, mid, p2);
}

/** An arc's half-width in world units: a little wider the more imports it stands for. */
export const arcWidth = count => 0.05 + 0.035 * Math.log2(1 + count);

/**
 * One geometry for every arc. Per vertex: `position` on the curve, `aTangent` along
 * it, `aSide` -1 or 1 across it, `aAlong` the distance from the source, `aWidth` the
 * arc's half-width, `aShape` the width's multiplier (1 on the body, flaring to
 * HEAD_WIDTH and back to 0 over the head) and `aColor` in linear light.
 */
export function ribbonGeometry(arcs) {
  const perArc = (SEGMENTS + 3) * 2;
  const n = arcs.length * perArc;
  const position = new Float32Array(n * 3), tangent = new Float32Array(n * 3), color = new Float32Array(n * 3);
  const side = new Float32Array(n), along = new Float32Array(n), width = new Float32Array(n), shape = new Float32Array(n);
  const index = [];
  const c = new THREE.Color(), p = new THREE.Vector3(), t = new THREE.Vector3();
  let v = 0;
  for (const a of arcs) {
    const curve = arcCurve(a), length = curve.getLength(), w = arcWidth(a.count);
    c.set(a.color);
    // The head is as long as a few widths, but never most of a short arc.
    const head = Math.min(0.3, Math.max(0.04, (w * 8) / Math.max(length, 1e-6)));
    const stations = [];
    for (let k = 0; k <= SEGMENTS; k++) stations.push([(k / SEGMENTS) * (1 - head), 1]);
    stations.push([1 - head, HEAD_WIDTH], [1, 0]);
    const first = v;
    for (const [u, s] of stations) {
      curve.getPointAt(u, p);
      curve.getTangentAt(u, t);
      for (const across of [-1, 1]) {
        position.set([p.x, p.y, p.z], v * 3);
        tangent.set([t.x, t.y, t.z], v * 3);
        color.set([c.r, c.g, c.b], v * 3);
        side[v] = across;
        along[v] = u * length;
        width[v] = w;
        shape[v] = s;
        v++;
      }
    }
    for (let k = 0; k < stations.length - 1; k++) {
      const i = first + k * 2;
      index.push(i, i + 1, i + 2, i + 1, i + 3, i + 2);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('aTangent', new THREE.BufferAttribute(tangent, 3));
  geometry.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
  geometry.setAttribute('aAlong', new THREE.BufferAttribute(along, 1));
  geometry.setAttribute('aWidth', new THREE.BufferAttribute(width, 1));
  geometry.setAttribute('aShape', new THREE.BufferAttribute(shape, 1));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(color, 3));
  geometry.setIndex(n > 65535 ? new THREE.Uint32BufferAttribute(index, 1) : new THREE.Uint16BufferAttribute(index, 1));
  return geometry;
}

/**
 * The uniforms every ribbon material shares, set by the scene per frame: `uViewport`
 * the canvas's size in CSS pixels, `uFlow` how far the chevrons have flowed, `uGlow`
 * 1 where the halo is light added to a dark map and 0 where it is paint.
 */
export const ribbonUniforms = () => ({
  uViewport: { value: new THREE.Vector2(1, 1) },
  uFlow: { value: 0 },
  uGlow: { value: 0 },
});

/**
 * The ribbons' material. `uniforms`: ribbonUniforms() and the scene's bend uniforms;
 * `bend`: the GLSL that defines bendWorld (scene.js), so the ribbons curve onto the
 * planet in walk mode like everything else.
 */
export function ribbonMaterial(uniforms, bend) {
  return new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    // Premultiplied: where the fragment gives alpha it is laid on like paint, where it
    // gives color without alpha it is added like light.
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    vertexShader: bend + RIBBON_VERT,
    fragmentShader: RIBBON_FRAG,
  });
}

const RIBBON_VERT = `
uniform vec2 uViewport;
attribute vec3 aTangent;
attribute float aSide;
attribute float aAlong;
attribute float aWidth;
attribute float aShape;
attribute vec3 aColor;
varying vec3 vColor;
varying float vAcross;
varying float vShape;
varying float vAlong;
varying float vFade;
varying float vHead;
void main() {
  vec3 world = bendWorld((modelMatrix * vec4(position, 1.0)).xyz);
  vec3 ahead = bendWorld((modelMatrix * vec4(position + aTangent * 0.05, 1.0)).xyz);
  vec4 view = viewMatrix * vec4(world, 1.0);
  vec3 forward = (viewMatrix * vec4(ahead - world, 0.0)).xyz;
  vec3 toEye = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(-view.xyz);
  vec3 across = cross(forward, toEye);
  float l = length(across);
  across = l > 1e-8 ? across / l : vec3(1.0, 0.0, 0.0);
  // One CSS pixel, in world units at this depth.
  float pixel = isOrthographic
    ? 2.0 / (projectionMatrix[0][0] * uViewport.x)
    : 2.0 * max(-view.z, 1e-3) / (projectionMatrix[1][1] * uViewport.y);
  float least = 0.5 * ${MIN_PX.toFixed(2)} * pixel;
  float halfWidth = max(aWidth, least);
  vFade = clamp(aWidth / least, 0.0, 1.0);
  // Across the strip, times the width's multiplier: divided by vShape again per
  // fragment, so the head's triangle, whose tip has no width, still runs straight
  // down its middle.
  vAcross = aSide * aShape * ${HALO.toFixed(2)};
  vShape = aShape;
  // Seen in perspective the least width changes along the arc, and the chevrons
  // are spaced in world units there so that they never run backward.
  vAlong = aAlong / (isOrthographic ? halfWidth : aWidth);
  vHead = aShape == 1.0 ? 0.0 : 1.0;
  vColor = aColor;
  view.xyz += across * aSide * halfWidth * aShape * ${HALO.toFixed(2)};
  gl_Position = projectionMatrix * view;
}
`;

const RIBBON_FRAG = `
uniform float uFlow;
uniform float uGlow;
uniform float uEmit;
varying vec3 vColor;
varying float vAcross;
varying float vShape;
varying float vAlong;
varying float vFade;
varying float vHead;
void main() {
  float d = abs(vAcross) / max(vShape, 1e-4);
  float aa = max(fwidth(d), 1e-4);
  float core = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, d);
  float halo = 1.0 - smoothstep(1.0, ${HALO.toFixed(2)}, d);
  halo *= halo * (1.0 - core) * (1.0 - vHead);
  // Chevrons: stripes across the core, bent forward in the middle so each one points
  // at the target, a few widths apart; uFlow moves them along.
  float spacing = 7.0;
  float k = fract((vAlong + min(d, 1.0) * 1.6) / spacing - uFlow);
  float ak = max(fwidth(vAlong / spacing) * 1.5, 1e-3);
  float stripe = smoothstep(0.0, ak, k) * (1.0 - smoothstep(0.32 - ak, 0.32, k)) * core * (1.0 - vHead);
  // Lighter stripes on a dark arc and darker on a light one, so they show on either.
  float light = dot(vColor, vec3(0.2126, 0.7152, 0.0722));
  vec3 c = mix(vColor, light > 0.35 ? vColor * 0.35 : mix(vColor, vec3(1.0), 0.55), stripe * 0.8);
  gl_FragColor = vec4(c, 1.0);
  #include <colorspace_fragment>
  c = gl_FragColor.rgb;
  float a = core * vFade;
  // The glow is light, and blooms where the finishing pass is on (lens.js); the core
  // is the arc's color and stays it.
  float h = halo * vFade * mix(0.28, 0.55 * uEmit, uGlow);
  gl_FragColor = vec4(c * a + c * h, a + h * (1.0 - uGlow));
}
`;
