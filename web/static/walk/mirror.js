// The sea's reflection of the city in walk mode: the world drawn a second time, from
// the walker's eye mirrored in the water, into a picture the water then looks up
// where each of its pixels would see the reflection (city.js waterMaterial, MIRROR).
//
// The water is a sphere and the mirror a plane, the one touching the sea under the
// walker; near the walker, where a reflection is looked at, the two agree, and the
// ripples hide where they part. What is under the water is cut off by tilting the
// mirror camera's near plane onto the water itself (an oblique near plane: Lengyel,
// "Oblique View Frustum Depth Projection and Clipping", 2005), which no material has to
// know about, so nothing is compiled a second time for it.
//
// Implements: REQ-WALK-068

import * as THREE from '../vendor/three.module.min.js';

/** The picture's size, as a share of the frame's, each way. */
export const SHARE = 0.5;

export class Mirror {
  constructor() {
    this.camera = new THREE.PerspectiveCamera();
    this.target = null;
    this.matrix = new THREE.Matrix4(); // world -> the picture's clip space, for the water
  }

  /** Readies the picture for a frame `width` by `height` pixels. */
  size(width, height) {
    const w = Math.max(1, Math.round(width * SHARE)), h = Math.max(1, Math.round(height * SHARE));
    if (this.target && this.target.width === w && this.target.height === h) return this.target;
    this.target?.dispose();
    // Stored in sRGB, so eight bits are enough in the dark: three.js encodes on the way
    // in and decodes on the way out.
    this.target = new THREE.WebGLRenderTarget(w, h, { colorSpace: THREE.SRGBColorSpace });
    return this.target;
  }

  /**
   * Places the mirror camera: `camera` reflected in the horizontal plane at height
   * `level`, with its near plane laid on that plane, so nothing below it is drawn.
   * False where there is no such near plane: the mirror camera looking so far down
   * that all it would see is under the water - the eye looking well up, where the
   * water is out of sight anyway.
   */
  place(camera, level) {
    const m = this.camera;
    camera.updateMatrixWorld();
    m.fov = camera.fov;
    m.aspect = camera.aspect;
    m.near = camera.near;
    m.far = camera.far;
    m.layers.mask = camera.layers.mask;
    const eye = _eye.setFromMatrixPosition(camera.matrixWorld);
    const ahead = _ahead.set(0, 0, -1).transformDirection(camera.matrixWorld);
    const up = _up.set(0, 1, 0).transformDirection(camera.matrixWorld);
    m.position.set(eye.x, 2 * level - eye.y, eye.z);
    m.up.set(up.x, -up.y, up.z);
    m.lookAt(_at.set(eye.x + ahead.x, 2 * level - eye.y - ahead.y, eye.z + ahead.z));
    m.updateMatrixWorld();
    m.updateProjectionMatrix();
    // The water's plane, y = level facing up, in the mirror camera's view space.
    const plane = _plane.setComponents(0, 1, 0, -level).applyMatrix4(m.matrixWorldInverse);
    if (!obliqueNear(m.projectionMatrix, _clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant))) return false;
    m.projectionMatrixInverse.copy(m.projectionMatrix).invert();
    this.matrix.multiplyMatrices(m.projectionMatrix, m.matrixWorldInverse);
    return true;
  }

  dispose() {
    this.target?.dispose();
    this.target = null;
  }
}

/**
 * Replaces the near plane of the perspective `projection` with `plane` (x, y, z, w in
 * view space, facing what is to be kept), in place, and returns true; the x and y
 * rows, and so where a point lands on the picture, do not change. Where the whole of
 * the view lies behind the plane there is no such projection: it is left as it was,
 * and the answer is false.
 */
export function obliqueNear(projection, plane) {
  const e = projection.elements;
  // The corner of the view volume farthest from the plane, in clip space taken back
  // to view space, which the new far plane has to pass through.
  const q = new THREE.Vector4(
    (Math.sign(plane.x) + e[8]) / e[0],
    (Math.sign(plane.y) + e[9]) / e[5],
    -1,
    (1 + e[10]) / e[14],
  );
  const facing = plane.dot(q);
  if (!(facing > 1e-6)) return false;
  const c = plane.clone().multiplyScalar(2 / facing);
  e[2] = c.x;
  e[6] = c.y;
  e[10] = c.z + 1;
  e[14] = c.w;
  return true;
}

const _eye = new THREE.Vector3(), _ahead = new THREE.Vector3(), _up = new THREE.Vector3(), _at = new THREE.Vector3();
const _plane = new THREE.Plane(), _clip = new THREE.Vector4();
