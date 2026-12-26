// An ink line around the selected building and the one pointed at, so that what is
// selected stands out by its shape as well as by the dimming around it (REQ-A11Y-002).
//
// It is the box drawn a second time, a little larger and from the inside (an inverted
// hull): only its far faces are drawn, behind the box, so all that shows of them is a
// rim around the box's outline. Every corner is pushed out along the box's own axes
// rather than along the faces' normals, which keeps the rim closed at the corners, and
// by a number of screen pixels rather than of world units, so the line is as wide at
// any zoom: SELECTED_PX around the selection, HOVERED_PX around what is pointed at.
//
// Implements: REQ-MAP-068

import * as THREE from '../vendor/three.module.min.js';

/** The rim's width in CSS pixels around the selection and around what is pointed at. */
export const SELECTED_PX = 2, HOVERED_PX = 1;

/**
 * The hull's material. `uniforms` holds `uViewport` (the canvas in CSS pixels) and the
 * scene's bend uniforms; `bend` the GLSL defining bendWorld (scene.js).
 */
export function inkMaterial(uniforms, bend) {
  return new THREE.ShaderMaterial({
    uniforms: { ...uniforms, uInk: { value: new THREE.Color() } },
    side: THREE.BackSide,
    vertexShader: bend + INK_VERT,
    fragmentShader: INK_FRAG,
  });
}

/** Unit boxes for the hull, base at y=0 like the map's, with a rim width per instance. */
export function inkMesh(material, count) {
  const geometry = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  geometry.setAttribute('aInk', new THREE.InstancedBufferAttribute(new Float32Array(count), 1));
  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.count = 0;
  mesh.frustumCulled = false; // a handful of boxes, moved about freely
  mesh.renderOrder = 5;
  return mesh;
}

// What a push along the box's axes is scaled by to move its outline by as much.
const INK_SPREAD = 0.72;

const INK_VERT = `
uniform vec2 uViewport;
attribute float aInk;
void main() {
  vec3 world = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;
  vec4 view = viewMatrix * vec4(bendWorld(world), 1.0);
  float pixel = isOrthographic
    ? 2.0 / (projectionMatrix[0][0] * uViewport.x)
    : 2.0 * max(-view.z, 1e-3) / (projectionMatrix[1][1] * uViewport.y);
  // Out along the box's axes, which instanceMatrix only scales and moves. Pushed out
  // along all three at once, an edge seen from the isometric angle moves out by
  // about 1.4 times as much, which INK_SPREAD takes back.
  world += sign(position - vec3(0.0, 0.5, 0.0)) * aInk * pixel * ${INK_SPREAD};
  gl_Position = projectionMatrix * viewMatrix * vec4(bendWorld(world), 1.0);
}
`;

const INK_FRAG = `
uniform vec3 uInk;
void main() {
  gl_FragColor = vec4(uInk, 1.0);
  #include <colorspace_fragment>
}
`;
