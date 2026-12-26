// Walk mode's haze: the fog every material draws (three.js's fog chunks), warmed
// toward the sun's color where the view looks toward the sun, so that far blocks melt
// into the sky the way air lit from one side looks, instead of into one flat color.
//
// The fog is three.js's own, which every material already draws and the walker's
// height already thins (walk.js setFog, REQ-WALK-017); only its color is changed, per
// pixel, by which way that pixel looks. The sun stands where the sky draws it
// (city.js makeSky), so the haze needs nothing new from any material: no uniform, no
// program of its own. The isometric map has no fog and so no haze.
//
// Implements: REQ-WALK-066

import * as THREE from '../vendor/three.module.min.js';

/** Where the sun is, as the sky draws it by day (city.js makeSky). */
export const SUN = new THREE.Vector3(-0.45, 0.45, -0.78).normalize();

const HAZE_PARS = `
#ifdef USE_FOG
varying vec3 vHazeView;
// The fog's color, warmed where the view looks toward the sun, and by less the darker
// the fog is: a night's fog has no sun in it.
vec3 haze(vec3 fog) {
  vec3 view = normalize(vHazeView);
  float toSun = pow(max(dot(view, vec3(${SUN.x.toFixed(4)}, ${SUN.y.toFixed(4)}, ${SUN.z.toFixed(4)})), 0.0), 6.0);
  float lit = smoothstep(0.08, 0.35, dot(fog, vec3(0.2126, 0.7152, 0.0722)));
  vec3 warm = fog * vec3(1.14, 1.02, 0.82) + vec3(0.06, 0.04, 0.0);
  // Below the eye the air is looked down through, and is a little denser and cooler.
  vec3 low = fog * vec3(0.96, 0.98, 1.02);
  return mix(mix(fog, low, smoothstep(0.0, 0.4, -view.y)), warm, toSun * lit);
}
#endif
`;

const installed = new WeakSet();

/** Patches three.js's fog chunks, once; true if they read as this was written for. */
export function installHaze(chunks = THREE.ShaderChunk) {
  if (installed.has(chunks)) return true;
  const mixing = 'mix( gl_FragColor.rgb, fogColor, fogFactor )';
  if (!chunks.fog_fragment.includes(mixing) || !chunks.fog_vertex.includes('mvPosition')) return false;
  chunks.fog_pars_vertex += '\n#ifdef USE_FOG\nvarying vec3 vHazeView;\n#endif\n';
  // The direction from the eye in world space: the view matrix only turns and moves,
  // so its transpose turns a view-space direction back.
  chunks.fog_vertex += '\n#ifdef USE_FOG\nvHazeView = (vec4(mvPosition.xyz, 0.0) * viewMatrix).xyz;\n#endif\n';
  chunks.fog_pars_fragment += HAZE_PARS;
  chunks.fog_fragment = chunks.fog_fragment.replace(mixing, 'mix( gl_FragColor.rgb, haze( fogColor ), fogFactor )');
  installed.add(chunks);
  return true;
}
