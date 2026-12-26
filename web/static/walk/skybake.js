// Walk mode's sky, painted once into a picture instead of worked out again for every
// pixel of it in every frame.
//
// The sky's base is drawn into an equirectangular picture when the street is entered
// and again when the style or the theme changes, in two halves: below, what holds
// still - the gradient, the glow round the sun, the galaxy's band and nebulae - and
// above, the clouds as a layer, their light laid on in four flat tones (city.js
// SKY_GLSL, PAINTED). The dome then looks up one texel of each per pixel, the clouds
// turned as far round as the wind has blown them, and draws only what is finer than a
// texel live: the stars and the sun's disc. The sky was the one thing in walk mode
// whose cost was all noise, every frame, on every pixel not covered by the city.
//
// Implements: REQ-WALK-067

import * as THREE from '../vendor/three.module.min.js';
import { SKY_GLSL } from '../map/city.js';

/** The picture's width, each half being half as tall: 2048, or half that on a touch device. */
export const FULL = 2048, LITE = 1024;

let quad = null, camera = null;

/**
 * Paints the base of `sky` (makeSky), with its current uniforms, into `target` - made,
 * or remade at another `width`, as needed - and returns the target: all of it, or the
 * `strip`th of `strips` strips of it from the bottom. The renderer's target and clear
 * settings are left as they were found.
 */
export function bakeSky(renderer, sky, width, target = null, strip = 0, strips = 1) {
  if (!target || target.width !== width) {
    target?.dispose();
    target = new THREE.WebGLRenderTarget(width, width, {
      type: THREE.HalfFloatType, depthBuffer: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping, wrapT: THREE.ClampToEdgeWrapping, generateMipmaps: false,
    });
  }
  camera ||= new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  quad ||= new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    defines: { PAINTED: '' },
    depthTest: false,
    depthWrite: false,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }`,
    fragmentShader: SKY_GLSL + `
      varying vec2 vUv;
      void main() {
        // skyUv, the other way round, in each half.
        bool clouds = vUv.y >= 0.5;
        float lon = (vUv.x - 0.5) * 6.2831853, lat = (fract(vUv.y * 2.0) - 0.5) * 3.1415927;
        vec3 d = vec3(cos(lat) * sin(lon), sin(lat), -cos(lat) * cos(lon));
        // Linear, into half floats; the still half covers nothing.
        gl_FragColor = clouds ? skyClouds(d) : vec4(skyStill(d), 0.0);
      }`,
  }));
  // The sky's own uniforms, read where they are: the colors, the night, the style and
  // the time the nebulae have drifted to; the clouds' drift is the dome's to apply.
  const uniforms = sky.material.uniforms;
  quad.material.uniforms = { ...uniforms, uCloud: { value: new THREE.Vector2() } };
  const was = renderer.getRenderTarget(), face = renderer.getActiveCubeFace?.(), level = renderer.getActiveMipmapLevel?.();
  const autoClear = renderer.autoClear;
  const tall = target.height / strips;
  target.scissor.set(0, Math.round(strip * tall), target.width, Math.round((strip + 1) * tall) - Math.round(strip * tall));
  target.scissorTest = strips > 1;
  try {
    renderer.setRenderTarget(target);
    renderer.autoClear = false; // the quad covers every pixel of the strip
    renderer.render(quad, camera);
  } finally {
    renderer.setRenderTarget(was, face, level);
    renderer.autoClear = autoClear;
  }
  return target;
}

/**
 * The picture's width for this device: smaller where the pointer is a finger, or where
 * the GPU is drawn in software (SwiftShader, llvmpipe), which paints a picture this
 * size in seconds.
 */
export function bakeWidth(renderer = null) {
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  return coarse || software(renderer) ? LITE : FULL;
}

function software(renderer) {
  const gl = renderer?.getContext?.();
  const info = gl?.getExtension?.('WEBGL_debug_renderer_info');
  const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
  return /swiftshader|llvmpipe|software/i.test(name);
}
