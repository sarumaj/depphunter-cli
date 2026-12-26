// three.js rendering of a layout: one InstancedMesh for every box, tubes for edges.
// Renders on demand only; nothing animates unless the camera or the state changes.
//
// Walk mode (walk.js) views the same scene through a perspective camera and bends the
// flat map onto a small planet centered under the walker: every material shares the
// `curve` uniforms, and a vertex shader wraps world positions around the sphere.
// Large flat boxes (land, terraces, districts) are drawn from a tessellated copy in
// walk mode so their tops follow the curve instead of cutting through it as chords.
// city.js dresses both views up - as a city, a circuit board or a galaxy (setStyle);
// walk mode adds sky and water.

import * as THREE from '../vendor/three.module.min.js';
import { OrbitControls } from '../vendor/OrbitControls.js';
import { clamp } from '../core/numbers.js';
import { buildParameters, isGround } from './buildings.js';
import { Details, tiersOf } from './details.js';
import { FlatRenderer, hasWebGL } from './flat.js';
import { cull } from './lod.js';
import { Resolution } from './resolution.js';
import { kindCode, makeSky, waterMaterial, dressing, setNight, roadUniforms, setRoads } from './city.js';
import { CITY_VERT_HEAD, CITY_VERT_BODY, CITY_FRAG_HEAD, CITY_FRAG_BODY } from './cityglsl.js';
import { FLOW_SECONDS, arcCurve, arcWidth, ribbonGeometry, ribbonMaterial, ribbonUniforms } from './ribbons.js';
import { HOVERED_PX, SELECTED_PX, inkMaterial, inkMesh } from './ink.js';
import { reducedMotion } from '../walk/walkbase.js';
import { Lens } from './lens.js';
import { installHaze } from './haze.js';
import { bakeSky, bakeWidth } from '../walk/skybake.js';
import { Mirror } from '../walk/mirror.js';

const ISO_POLAR = Math.acos(1 / Math.sqrt(3)); // true isometric elevation (35.26°)

// The styles, as the shaders number them (city.js cityTexture).
const STYLE_CODES = { city: 0, circuit: 1, galaxy: 2 };
// How the camera glides to a new view (glide): the share of what is left of the way
// that is still left after a second - so most of it is gone within a quarter of a
// second whatever the frame rate - and the longest a glide may take, shorter where
// every frame is drawn on the CPU (flat.js).
const GLIDE_RATE = 16, GLIDE_MS = 450, GLIDE_FLAT_MS = 200;
// The live view on the back of the camera tool, in pixels. Small on purpose: it is a
// screen a centimeter across in the walker's hands, and it costs a second pass over
// the world every time it is drawn.
const FILM_W = 192, FILM_H = 144;
// The styles whose ground does not hold still: the galaxy's void drifts and the
// circuit's backplane carries current. A city's sea ripples too, but only close up,
// and walk mode draws its own frames.
const MOVES = new Set(['circuit', 'galaxy']);
// How far the clouds go across the sky for a unit the wind blows: they are high up.
const CLOUD_DRIFT = 0.01;
// How many strips walk mode's sky is painted in, one a frame (stepSky).
const STRIPS = 16;
// How far round the sky a painted sky's clouds turn for a unit they drift.
const CLOUD_SPIN = 0.012;

export class MapScene {
  /**
   * `flat` draws the map without WebGL (flat.js) whether or not there is any, which
   * is otherwise what happens only where the browser has none to give: `flat` is
   * then true, the isometric map is drawn plain, and there is no walk mode.
   *
   * Implements: REQ-MAP-066
   */
  constructor(container, { flat = false } = {}) {
    this.container = container;
    this.flat = flat || !hasWebGL();
    if (!this.flat) {
      // A context can be refused even where the browser says it has them.
      try {
        this.renderer = new THREE.WebGLRenderer({ antialias: true });
        // ... and one that was given can be taken away again: the GPU's process dies,
        // the driver is reset, the machine is reached over a remote desktop.
        this.renderer.domElement.addEventListener('webglcontextlost', () => this.goFlat());
      } catch {
        this.flat = true;
      }
    }
    this.onFlat = null; // told when WebGL is lost while the map is open (goFlat)
    if (this.flat) this.renderer = new FlatRenderer();
    else installHaze(); // walk mode's fog, warmed toward the sun (haze.js)
    // Every pixel is filled on the CPU without it, so there are no more of them than
    // the page has.
    this.pixelRatio = this.flat ? 1 : Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(this.pixelRatio);
    this.resolution = new Resolution();
    this.drawn = -Infinity; // when the last frame asked for was drawn
    this.stats = null;      // the readout (stats.js), when the address asks for one
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -2000, 4000);
    this.camera.zoom = 20;
    this.walkCamera = new THREE.PerspectiveCamera(70, 1, 0.02, 3000);
    this.walkCamera.rotation.order = 'YXZ';
    // What the walker holds is drawn in a pass of its own, over a cleared depth
    // buffer, so that a wall the walker is standing against cannot be drawn through
    // their own hand. It holds the walk camera, and the camera holds the viewmodel.
    this.viewScene = new THREE.Scene();
    this.walking = false;
    // center: the walker's position on the flat map; radius: the planet's; night:
    // the dark theme's city; time: seconds, for clouds and water.
    this.curve = {
      uCenter: { value: new THREE.Vector3() }, uRadius: { value: 40 }, uBend: { value: 0 },
      uNight: { value: 0 }, uTime: { value: 0 }, uStyle: { value: 0 },
      // How much brighter than white light is drawn (lens.js): 1 unless the finishing
      // pass is on.
      uEmit: { value: 1 },
    };
    // The finishing pass (lens.js): 'auto', 'on' or 'off' (setGlow), made on first use.
    this.glow = 'auto';
    this.lens = null;
    // In flight (walk.js setRush): how fast, 0 to 1, and where to on the screen.
    this.rush = { amount: 0, focus: new THREE.Vector2() };
    this.style = 'city'; // what the same geometry is dressed as (city.js)
    this.animated = false; // whether the map view redraws itself (setAnimated)
    this.ticker = 0;
    this.roads = roadUniforms(); // the street network of walk mode (city.js)

    // Implements: REQ-MAP-015, REQ-MAP-016, REQ-MAP-018
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
    this.controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
    this.controls.minPolarAngle = 0.15;
    this.controls.maxPolarAngle = 1.35;
    this.controls.minZoom = 0.5;
    this.controls.maxZoom = 400;
    this.controls.zoomToCursor = true;
    // Pan and zoom stay near the map (setLimits): the view can never be lost in the void.
    this.limits = null;
    this.controls.addEventListener('change', () => {
      this.clampView();
      this.requestRender();
    });
    // A hand on the map takes over from a glide under way.
    this.controls.addEventListener('start', () => { this.glideTo = null; });

    this.unitBox = shadedBox();
    // Unlit: the top face shows exactly the encoded color; fixed per-face shading
    // (vertex colors, multiplied with the instance color) gives the 3D form.
    this.material = this.bendable(new THREE.MeshBasicMaterial({ vertexColors: true }), true);
    this.mesh = null;
    this.ground = null; // tessellated large boxes, shown in walk mode
    this.props = null;  // trees, bushes, lamps and ramps
    this.tiers = null;  // the setbacks of art-deco towers, drawn like the boxes (details.js)
    this.tierOf = [];   // tier instance -> box index
    // Balconies, awnings, cornices and rooftop gear, built near the camera (details.js).
    this.details = new Details(m => this.bendable(m));
    this.detailVersion = -1;
    // What handMask draws the walker's hands into and reads back, made on first use.
    this.maskTarget = null;
    this.maskMaterial = null;
    this.maskData = null;
    this.maskReading = null; // the readback under way, where it does not wait (handMask)
    this.maskReady = false;
    // The city's reflection in the planet's water (walk/mirror.js, reflect).
    this.mirror = new Mirror();
    this.mirrorUniforms = { uMirror: { value: null }, uMirrorMatrix: { value: this.mirror.matrix }, uMirrorOn: { value: 0 } };
    this.planet = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 48), waterMaterial(this.curve, this.mirrorUniforms));
    this.sky = makeSky(this.curve);
    this.planet.visible = this.sky.visible = false;
    // The isometric map's sea: a flat plane at the islands' feet, far larger than any
    // view of the map can show (sized by setLimits); walk mode has the planet instead.
    this.sea = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), waterMaterial(this.curve));
    this.sea.position.y = SEA_LEVEL;
    this.sea.renderOrder = -1;
    this.scene.add(this.planet, this.sky, this.sea, this.details.group);
    this.edgeGroup = new THREE.Group();
    this.scene.add(this.edgeGroup);
    // What the ribbons (ribbons.js) and the ink line (ink.js) read per frame.
    this.ribbonUniforms = { ...ribbonUniforms(), uCenter: this.curve.uCenter, uRadius: this.curve.uRadius, uBend: this.curve.uBend, uEmit: this.curve.uEmit };
    this.flowStarted = -Infinity; // when the arcs last started to flow (setArcs)
    this.ink = null;
    this.inked = [null, null];
    this.outline = null;
    this.glideTo = null; // the view the camera is gliding to (glide)
    this.raycaster = new THREE.Raycaster();
    this.onRender = null;

    this.setIso(0);
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  /**
   * Carries on without WebGL, from wherever the map is: the canvas is replaced with
   * one drawn on the CPU (flat.js), the controls are moved over to it, and what only a
   * shader could draw or animate is dropped. It stays that way for as long as the page
   * is open - a context that comes back is not taken up again, since one that has gone
   * once goes again. `onFlat` is then called, for what else has to follow: leaving
   * the street, and saying so.
   *
   * Implements: REQ-MAP-066
   */
  goFlat() {
    if (this.flat) return;
    const lost = this.renderer, canvas = lost.domElement;
    this.flat = true;
    this.renderer = new FlatRenderer();
    this.pixelRatio = 1;
    this.resolution.rest();
    canvas.replaceWith(this.renderer.domElement);
    this.controls.disconnect();
    this.controls.domElement = this.renderer.domElement;
    this.controls.connect();
    // Nothing ticks without it (setAnimated), and the props are not drawn (dressLater).
    clearInterval(this.ticker);
    this.ticker = 0;
    this.animated = false;
    this.undressed = null;
    this.dropProps();
    if (this.lens) this.lens.dispose();
    this.lens = null;
    this.mirror.dispose();
    lost.dispose();
    // The ink line is a shader's (setInk).
    if (this.ink) {
      this.scene.remove(this.ink);
      this.ink.geometry.dispose();
      this.ink.material.dispose();
      this.ink.dispose();
      this.ink = null;
    }
    // The arcs are stroked rather than modeled there (setArcs).
    if (this.arcs) this.setArcs(this.arcs);
    this.resize();
    this.onFlat?.();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    this.renderer.setSize(w, h, false);
    Object.assign(this.camera, { left: -w / 2, right: w / 2, top: h / 2, bottom: -h / 2 });
    this.camera.updateProjectionMatrix();
    this.updateMinZoom();
    this.walkCamera.aspect = w / Math.max(1, h);
    this.walkCamera.updateProjectionMatrix();
    this.requestRender();
  }

  /**
   * Draws on the next frame. `tick`: for the ticker alone, which is not a move - its
   * frames are slow on purpose and say nothing of how fast the GPU is (resolution.js).
   * A move asked for within CONTINUOUS of the frame before is timed against it, and
   * one drawn smaller is drawn in full again once the map has rested SHARPEN.
   *
   * Implements: REQ-PERF-011
   */
  requestRender(tick = false) {
    this.moving ||= !tick;
    if (this.pending) return;
    this.pending = true;
    const asked = performance.now();
    requestAnimationFrame(() => {
      this.pending = false;
      if (this.moving && !this.walking) {
        this.resolution.frame(performance.now(), asked - this.drawn < CONTINUOUS);
        clearTimeout(this.sharpen);
        if (this.resolution.scale < 1) this.sharpen = setTimeout(() => { this.resolution.rest(); this.requestRender(true); }, SHARPEN);
      }
      this.moving = false;
      if (this.glideTo) this.stepGlide(performance.now());
      this.renderNow();
      this.drawn = performance.now();
      this.onRender?.();
    });
  }

  /** The camera in use: isometric, or the walker's eyes. */
  get view() {
    return this.walking ? this.walkCamera : this.camera;
  }

  /**
   * colors: {water, sky, skyTop, sea}: the map's background, and walk mode's horizon,
   * zenith and sea. A dark zenith makes walk mode a night city.
   */
  setBackground(colors) {
    this.colors = colors;
    // The street and lawn shading's reference colors (city.js tint).
    if (colors.ground) this.roads.uGroundRef.value.set(colors.ground);
    if (colors.land) this.roads.uLandRef.value.set(colors.land);
    this.scene.background = new THREE.Color(this.walking ? colors.sky : colors.water);
    this.planet.material.color.set(colors.sea);
    this.sea.material.color.set(colors.sea);
    this.sky.material.uniforms.uTop.value.set(colors.skyTop);
    this.sky.material.uniforms.uHorizon.value.set(colors.sky);
    const night = new THREE.Color(colors.skyTop).getHSL({}).l < 0.15;
    this.curve.uNight.value = night ? 1 : 0;
    // The arcs' halos glow over a dark map and are painted over a light one.
    this.ribbonUniforms.uGlow.value = new THREE.Color(colors.water).getHSL({}).l < 0.3 || night ? 1 : 0;
    if (this.props) setNight(this.props, night);
    if (this.walking) this.scene.fog.color.set(colors.sky);
    if (this.walking) this.paintSky();
    this.requestRender();
  }

  /**
   * Starts painting walk mode's sky again (skybake.js) if what it shows has changed
   * since it was last painted: the style, the theme's colors, night. The painting is
   * done a strip a frame (stepSky), so that no frame waits for all of it - on a GPU
   * drawn in software, all of it at once is seconds - and the sky is worked out live
   * until it is finished. Then nothing a frame.
   *
   * Implements: REQ-WALK-067
   */
  paintSky() {
    // A GPU that cannot draw into half floats keeps the sky worked out live.
    if (this.flat || !this.colors || !this.halfFloats()) return;
    const u = this.sky.material.uniforms;
    const key = [this.style, u.uTop.value.getHexString(), u.uHorizon.value.getHexString(), this.curve.uNight.value].join('|');
    if (key === this.skyPainted || key === this.skyPainting?.key) return;
    this.skyPainting = { key, strip: 0, width: bakeWidth(this.renderer) };
    if ('BAKED' in this.sky.material.defines) {
      delete this.sky.material.defines.BAKED; // live until the new painting is done
      this.sky.material.needsUpdate = true;
    }
  }

  /**
   * Paints the next strip of the sky being painted (paintSky), and shows it once done.
   * A strip that cannot be painted ends the painting, and the sky stays live: walk
   * mode's frame is not the place to fail.
   */
  stepSky() {
    const painting = this.skyPainting;
    if (!painting) return;
    try {
      this.skyTarget = bakeSky(this.renderer, this.sky, painting.width, this.skyTarget, painting.strip, STRIPS);
    } catch {
      this.skyPainting = null;
      return;
    }
    if (++painting.strip < STRIPS) return;
    this.skyPainting = null;
    this.skyPainted = painting.key;
    this.sky.material.uniforms.uBaked.value = this.skyTarget.texture;
    this.sky.material.defines.BAKED = '';
    this.sky.material.needsUpdate = true;
  }

  /**
   * What the map is dressed as: 'city', 'circuit' or 'galaxy' (city.js). The geometry
   * does not change - only the shaders' style uniform and the props standing on it - so
   * switching costs one prop rebuild and nothing else.
   * Implements: REQ-MAP-050
   */
  setStyle(id) {
    if (this.style === id) return;
    this.style = id;
    this.curve.uStyle.value = STYLE_CODES[id] ?? 0;
    this.material.needsUpdate = true; // the boxes' program is the style's own (bendable)
    // Two of the three have something moving in them, and the map view is drawn on
    // demand, so they have to ask for a ticker. The style knows; nobody else has to.
    this.setAnimated(MOVES.has(id));
    if (this.walking) this.paintSky();
    if (this.boxes) this.setBoxes(this.boxes, this.boxColors);
    this.requestRender();
  }

  /**
   * The finishing pass (lens.js): 'on', 'off', or 'auto', which draws it but leaves
   * out the bloom while the dynamic resolution has had to draw frames smaller. There
   * is none without WebGL.
   *
   * Implements: REQ-MAP-071
   */
  setGlow(mode) {
    this.glow = ['on', 'off'].includes(mode) ? mode : 'auto';
    if (this.glow === 'off' && this.lens) {
      this.lens.dispose();
      this.lens = null;
    }
    if (this.glow === 'off' && this.lens === false) this.lens = null;
    this.requestRender();
  }

  /** Whether the GPU can draw into half floats (the finishing pass, the painted sky). */
  halfFloats() {
    const extensions = this.renderer.extensions;
    return !!(extensions?.has('EXT_color_buffer_float') || extensions?.has('EXT_color_buffer_half_float'));
  }

  /**
   * The finishing pass, made on first use; null when the setting is off or the GPU
   * cannot draw into half floats, which a light brighter than white needs.
   */
  lensFor() {
    if (this.glow === 'off') return null;
    if (!this.lens && this.lens !== false) {
      const r = this.renderer;
      this.lens = this.halfFloats() ? new Lens(Math.min(4, r.capabilities?.maxSamples ?? 0)) : false;
    }
    return this.lens || null;
  }

  /**
   * How fast the walker flies, 0 to 1, and where to on the screen (-1 to 1 each way),
   * for the finishing pass's speed lines and blur; 0 when on the ground. Asked to
   * keep still (prefers-reduced-motion), there are none.
   *
   * Implements: REQ-WALK-065
   */
  setRush(amount, focus) {
    this.rush.amount = reducedMotion() ? 0 : clamp(amount, 0, 1);
    if (focus) this.rush.focus.copy(focus);
  }

  /**
   * Whether the map view keeps drawing itself. It renders on demand otherwise -
   * nothing on a still map changes, and a canvas that redraws forever is a fan
   * running for nothing - so a style with something moving in it has to ask.
   *
   * Walk mode has its own loop, and a hidden tab is not worth drawing for, so
   * neither is ticked here; the ticker rate is its own, below the display's,
   * because what it drives is a drift and not an animation.
   */
  setAnimated(on, why = 'style') {
    // Two things ask for this now and they do not know about each other: a style with
    // drift in it, and a fire burning somewhere on the map. Whoever asks last used to
    // answer for both - so lighting a fire under the city style stopped nothing, and
    // putting it out under the galaxy style stopped the drift. Each reason is held
    // separately and the map keeps drawing while any of them stands.
    this.wants ||= new Set();
    if (on) this.wants.add(why); else this.wants.delete(why);
    // Nothing drawn without WebGL moves - the drift and the flames are shaders'.
    on = this.wants.size > 0 && !this.flat;
    if (this.animated === on) return;
    this.animated = on;
    clearInterval(this.ticker);
    this.ticker = 0;
    if (!on) return;
    this.ticker = setInterval(() => {
      if (!this.walking && document.visibilityState === 'visible') this.requestRender(true);
    }, TICK);
  }

  /**
   * Dresses the map again, for when the prop models arrive (props.js). It is the same
   * rebuild a style change costs, and the map is drawn with its stand-in plants until
   * then rather than waiting on the fetch.
   */
  redress() {
    if (this.boxes) this.setBoxes(this.boxes, this.boxColors);
    this.requestRender();
  }

  /**
   * Patches a material to bend its vertices onto the planet while walking; city
   * materials (the boxes) also get walk mode's facades and streets, compiled for
   * the current style (setStyle recompiles them).
   *
   * Implements: REQ-CITY-002
   */
  bendable(material, city = false) {
    // What gives light (userData.emits: a lamp's glow, a flame) is drawn brighter than
    // white while the finishing pass is on, so that it blooms (lens.js).
    const emits = () => !city && material.userData.emits && material.isMeshBasicMaterial;
    material.onBeforeCompile = shader => {
      Object.assign(shader.uniforms, this.curve);
      if (emits()) {
        shader.fragmentShader = 'uniform float uEmit;\n' + shader.fragmentShader
          .replace('#include <opaque_fragment>', 'outgoingLight *= uEmit;\n#include <opaque_fragment>');
      }
      let body = BENT_PROJECT_VERTEX;
      if (city) {
        Object.assign(shader.uniforms, this.roads);
        body += CITY_VERT_BODY;
        shader.fragmentShader = `#define CITY_STYLE ${(STYLE_CODES[this.style] ?? 0).toFixed(1)}\n` + CITY_FRAG_HEAD + shader.fragmentShader
          .replace('#include <color_fragment>', '#include <color_fragment>\n' + CITY_FRAG_BODY);
      }
      shader.vertexShader = BEND_GLSL + (city ? CITY_VERT_HEAD : '') + shader.vertexShader.replace('#include <project_vertex>', body);
    };
    material.customProgramCacheKey = () => (city ? `bend-city-${this.style}` : emits() ? 'bend-emit' : 'bend');
    return material;
  }

  /**
   * Switches between the isometric map and walk mode. radius: the planet's; the
   * walker's camera and center are set with setWalker.
   *
   * Implements: REQ-CITY-030
   */
  setWalking(on, radius) {
    if (on && this.flat) return; // the street is all shader (flat.js)
    this.walking = on;
    this.mirrorSettled = false; // each walk tries the reflection afresh (reflect)
    this.curve.uBend.value = on ? 1 : 0;
    this.resolution.rest();
    if (radius) this.setRadius(radius);
    this.controls.enabled = !on;
    this.scene.fog = on ? new THREE.Fog(this.colors.sky, 30, 160) : null;
    this.planet.visible = this.sky.visible = on;
    this.sea.visible = !on;
    if (on && this.groundColors) this.setColors(...this.groundColors); // deferred while off
    if (on) this.undressed?.();
    this.setBackground(this.colors);
    this.showGround();
    if (this.outlined) this.setOutline(...this.outlined);
    if (this.inkColor) this.setInk(...this.inked, this.inkColor);
  }

  /**
   * Compiles, while the page is idle, the programs the map has not drawn with yet but
   * is about to: every material's with walk mode's fog, then the boxes' for the other
   * styles. A program is otherwise compiled on the first frame that needs it, and a
   * shader the size of the city's can hold that frame up for a second or more. Resolves
   * once they are ready, or at once while walking, when there is nothing left to warm.
   *
   * Implements: REQ-PERF-012
   */
  warmUp() {
    const run = this.warming = (this.warming || 0) + 1; // a later layout's warm-up replaces this one
    if (this.walking || !this.mesh || this.flat) return Promise.resolve();
    const steps = [
      () => this.precompile(this.scene, this.style, true),
      ...Object.keys(STYLE_CODES).filter(style => style !== this.style).map(style => () => this.precompile(this.mesh, style, false)),
    ];
    return steps.reduce((done, step) => done.then(() => new Promise(resolve => idle(() => {
      if (run !== this.warming || this.walking) resolve();
      else step().then(resolve, resolve);
    }))), Promise.resolve());
  }

  // Compiles `root`'s materials as they would be drawn in `style`, with or without the
  // fog, and leaves them to find their current programs again on the next frame.
  precompile(root, style, fog) {
    const saved = { style: this.style, fog: this.scene.fog };
    this.style = style;
    this.scene.fog = fog ? new THREE.Fog(0x000000, 30, 160) : null;
    const done = this.renderer.compileAsync(root, this.walkCamera, this.scene);
    this.style = saved.style;
    this.scene.fog = saved.fog;
    root.traverse(object => {
      for (const material of [object.material || []].flat()) material.needsUpdate = true;
    });
    return done;
  }

  /** Moves the clouds on with the wind (walk.js), `wind` being in units a second. */
  driftClouds(wind, deltaTime) {
    if (reducedMotion()) return; // the sky holds still for whoever asked for that
    const u = this.sky.material.uniforms;
    u.uCloud.value.addScaledVector({ x: wind.x, y: wind.z }, deltaTime * CLOUD_DRIFT);
    // ... and a painted sky's clouds turn round it, as far as the wind has gone.
    u.uSpin.value = (u.uSpin.value + Math.hypot(wind.x, wind.z) * deltaTime * CLOUD_DRIFT * CLOUD_SPIN) % 1;
  }

  setRadius(r) {
    this.curve.uRadius.value = r;
    // The water surface sits at the bottom of the land boxes (layout LAND_H).
    this.planet.scale.setScalar(r - WATER_DEPTH);
  }

  /**
   * Places the walker: flat-map feet position, eye height, yaw, pitch and roll
   * (radians). Roll is about the line of sight, so it tilts the view without changing
   * where it points.
   */
  setWalker(x, feet, z, eye, yaw, pitch, roll = 0, from = null) {
    this.sky.position.set(x, feet + eye, z);
    this.curve.uCenter.value.set(x, 0, z);
    this.planet.position.set(x, -this.curve.uRadius.value, z);
    // At the eye, or - seen from behind (walk.js thirdEye) - from `from`.
    if (from) this.walkCamera.position.copy(from);
    else this.walkCamera.position.set(x, feet + eye, z);
    this.walkCamera.rotation.set(pitch, yaw, roll);
    this.walkCamera.updateMatrixWorld();
  }

  /** Replace all boxes. colors: array of CSS colors, one per box. */
  // Implements: REQ-PERF-001
  setBoxes(boxes, colors) {
    // New buffers: nothing of the old colors survives for setColors to compare against.
    this.shown = null;
    this.groundPainted = false;
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.boxes = boxes;
    this.boxColors = colors; // kept so a style change can rebuild without the caller
    const geo = this.unitBox.clone();
    geo.setAttribute('aKind', new THREE.InstancedBufferAttribute(Float32Array.from(boxes, kindCode), 1));
    geo.setAttribute('aFade', new THREE.InstancedBufferAttribute(new Float32Array(boxes.length), 1));
    const build = new Float32Array(boxes.length * 4);
    boxes.forEach((b, i) => build.set(buildParameters(b), i * 4));
    geo.setAttribute('aBuild', new THREE.InstancedBufferAttribute(build, 4));
    const city = this.style === 'city';
    this.details.setBoxes(boxes, city);
    this.detailVersion = -1;
    geo.setAttribute('aDetail', new THREE.InstancedBufferAttribute(this.details.flags, 1));
    const mesh = new THREE.InstancedMesh(geo, this.material, boxes.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
    // Implements: REQ-CITY-034
    // A setback tower's box is its shaft, and its tiers stand on it: the top of the
    // highest is the building's height. Only the city has them.
    boxes.forEach((b, i) => {
      const tiers = city ? tiersOf(b) : null;
      m.compose(p.set(b.x, b.y, b.z), q, s.set(b.w, Math.max(tiers ? tiers[0].y1 : b.h, 0.01), b.d));
      mesh.setMatrixAt(i, m);
    });
    mesh.computeBoundingSphere();
    this.mesh = mesh;
    mesh.layers.enable(DEPTH_LAYER);
    this.setTiers(city ? boxes : []);
    if (this.ground) {
      this.scene.remove(this.ground);
      this.ground.geometry.dispose();
    }
    this.ground = new THREE.Mesh(tessellate(boxes.filter(isGround)), this.material);
    this.ground.frustumCulled = false; // bent vertices leave the flat bounding sphere
    this.scene.add(this.ground);
    this.dropProps();
    // Implements: REQ-CITY-016
    setRoads(this.roads, boxes); // both views draw the streets
    this.dressLater(boxes);
    this.setColors(colors);
    this.scene.add(mesh);
    this.showGround();
    this.setLimits(boxes);
    this.warmUp();
  }

  /**
   * The trees, lamps and ramps of a layout, which cost more than the rest of it put
   * together. Out of the street they wait until the layout has been drawn once, so a
   * change of depth shows its city first, and are then built a few milliseconds a
   * frame (city.js dressing), so the map can still be moved while they are; a later
   * layout drops a dressing not yet done. In the street they are built at once, and
   * on stepping into it: the walker runs into them.
   *
   * Implements: REQ-PERF-015
   */
  dressLater(boxes) {
    if (this.flat) return; // far too many triangles to fill by hand, for what is decoration
    const steps = dressing(boxes, m => this.bendable(m), this.style);
    // Takes the steps until they are done or `budget` milliseconds have gone; true
    // once the props are up, or once a later layout has taken over.
    const dress = this.undressed = (budget = Infinity) => {
      if (this.undressed !== dress) return true;
      const until = performance.now() + budget;
      let step;
      do step = steps.next(); while (!step.done && performance.now() < until);
      if (!step.done) return false;
      this.undressed = null;
      this.props = step.value;
      if (this.colors) setNight(this.props, this.curve.uNight.value > 0);
      this.scene.add(this.props);
      this.requestRender();
      return true;
    };
    if (this.walking) {
      dress();
      return;
    }
    const frame = () => dress(DRESS_BUDGET) || requestAnimationFrame(frame);
    requestAnimationFrame(() => requestAnimationFrame(frame));
  }

  // Each layout gets its own prop materials and ramp geometry; the instanced plants
  // and lamps share their geometry across layouts (city.js), so only their instance
  // buffers go.
  dropProps() {
    if (!this.props) return;
    this.scene.remove(this.props);
    for (const m of this.props.children) {
      m.material.dispose();
      if (m.isInstancedMesh) m.dispose();
      else m.geometry.dispose();
    }
    this.props = null;
  }

  /**
   * The tiers of the setback towers among `boxes`, as one InstancedMesh drawn with
   * the boxes' material: their facades carry on the building's stories (aBuild's
   * lift), and they take the building's color and dimming (setColors).
   *
   * Implements: REQ-CITY-034
   */
  setTiers(boxes) {
    if (this.tiers) {
      this.scene.remove(this.tiers);
      this.tiers.geometry.dispose();
      this.tiers.dispose();
      this.tiers = null;
    }
    const pieces = [];
    for (const b of boxes) for (const t of (tiersOf(b) || []).slice(1)) pieces.push({ b, t });
    this.tierOf = pieces.map(({ b }) => b.i ?? boxes.indexOf(b));
    this.tierRanges = new Map();
    this.tierOf.forEach((i, k) => {
      const r = this.tierRanges.get(i);
      if (r) r[1]++; else this.tierRanges.set(i, [k, 1]);
    });
    if (!pieces.length) return;
    const geo = this.unitBox.clone();
    const kind = new Float32Array(pieces.length), build = new Float32Array(pieces.length * 4);
    pieces.forEach(({ b, t }, k) => {
      kind[k] = kindCode(b);
      const [type, variant] = buildParameters(b);
      build.set([type, variant, t.y0, Math.max(b.h, 0.01)], k * 4);
    });
    geo.setAttribute('aKind', new THREE.InstancedBufferAttribute(kind, 1));
    geo.setAttribute('aFade', new THREE.InstancedBufferAttribute(new Float32Array(pieces.length), 1));
    geo.setAttribute('aBuild', new THREE.InstancedBufferAttribute(build, 4));
    geo.setAttribute('aDetail', new THREE.InstancedBufferAttribute(new Float32Array(pieces.length), 1));
    const mesh = new THREE.InstancedMesh(geo, this.material, pieces.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
    pieces.forEach(({ b, t }, k) => mesh.setMatrixAt(k, m.compose(p.set(b.x, b.y + t.y0, b.z), q, s.set(t.w, t.y1 - t.y0, t.d))));
    mesh.computeBoundingSphere();
    mesh.frustumCulled = false; // bent in walk mode; there are only a few
    this.tiers = mesh;
    mesh.layers.enable(DEPTH_LAYER);
    this.scene.add(mesh);
  }

  /**
   * Bounds the isometric view to the map: the point the camera looks at stays within
   * the map plus a margin, and zooming out stops when the whole map is a fraction of
   * the screen.
   * Implements: REQ-MAP-020, REQ-MAP-021
   */
  setLimits(boxes) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, maxY = 0;
    for (const b of boxes) {
      minX = Math.min(minX, b.x - b.w / 2); maxX = Math.max(maxX, b.x + b.w / 2);
      minZ = Math.min(minZ, b.z - b.d / 2); maxZ = Math.max(maxZ, b.z + b.d / 2);
      maxY = Math.max(maxY, b.y + b.h);
    }
    if (!boxes.length) { minX = minZ = -1; maxX = maxZ = 1; }
    this.limits = { minX, maxX, minZ, maxZ, maxY };
    this.sea.position.set((minX + maxX) / 2, SEA_LEVEL, (minZ + maxZ) / 2);
    this.sea.scale.setScalar(SEA_SIZE * Math.max(50, maxX - minX, maxZ - minZ));
    this.updateMinZoom();
    this.clampView();
  }

  // Implements: REQ-MAP-021
  updateMinZoom() {
    if (!this.limits) return;
    this.controls.minZoom = this.fitZoom(this.limits) * MIN_ZOOM_SHARE;
    if (this.camera.zoom < this.controls.minZoom) {
      this.camera.zoom = this.controls.minZoom;
      this.camera.updateProjectionMatrix();
    }
  }

  // Implements: REQ-MAP-020
  clampView() {
    const b = this.limits;
    if (!b || this.walking) return;
    const m = PAN_MARGIN_MIN + PAN_MARGIN * Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
    const t = this.controls.target;
    const d = new THREE.Vector3(
      clamp(t.x, b.minX - m, b.maxX + m) - t.x,
      clamp(t.y, -1, b.maxY) - t.y,
      clamp(t.z, b.minZ - m, b.maxZ + m) - t.z,
    );
    if (d.lengthSq() === 0) return;
    // Moving both keeps the view direction, so the controls' next update agrees.
    t.add(d);
    this.camera.position.add(d);
    this.camera.updateMatrixWorld();
  }

  // In walk mode the tessellated ground replaces the large instances, which are
  // shrunk to nothing; the isometric map shows the instances only.
  showGround() {
    if (!this.mesh) return;
    this.ground.visible = this.walking;
    this.mesh.frustumCulled = !this.walking;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
    this.boxes.forEach((b, i) => {
      if (!isGround(b)) return;
      const k = this.walking ? 0 : 1;
      this.mesh.setMatrixAt(i, m.compose(p.set(b.x, b.y, b.z), q, s.set(b.w * k, Math.max(b.h, 0.01) * k, b.d * k)));
    });
    this.mesh.instanceMatrix.needsUpdate = true;
    this.requestRender();
  }

  /**
   * colors: CSS colors, one per box. faded: optional flags, one per box: faded boxes
   * (dimmed by a selection or filter) drop their facade and roof detail and show
   * their plain color, so what is in focus stands out.
   *
   * Only boxes whose color or fade changed are written. Pointing at a building
   * recolors two boxes, and repainting the ground's hundreds of thousands of vertex
   * colors for that took longer than a frame; the callers hand over fresh arrays
   * every time and do not keep them, so the last ones serve as the comparison.
   * Implements: REQ-PERF-004, REQ-PERF-006
   */
  setColors(colors, faded = []) {
    parsed.clear();
    const was = this.shown, wasFaded = this.shownFade;
    const changed = [];
    for (let i = 0; i < colors.length; i++) {
      if (!was || colors[i] !== was[i] || !faded[i] !== !wasFaded[i]) changed.push(i);
    }
    this.shown = colors;
    this.shownFade = faded;
    if (changed.length) {
      const fade = this.mesh.geometry.getAttribute('aFade');
      for (const i of changed) {
        this.mesh.setColorAt(i, parseColor(colors[i]));
        fade.setX(i, faded[i] ? 1 : 0);
      }
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      fade.needsUpdate = true;
      if (this.tiers) {
        const tierFade = this.tiers.geometry.getAttribute('aFade');
        for (const i of changed) {
          const r = this.tierRanges.get(i);
          if (!r) continue;
          for (let k = r[0]; k < r[0] + r[1]; k++) {
            this.tiers.setColorAt(k, parseColor(colors[i]));
            tierFade.setX(k, faded[i] ? 1 : 0);
          }
        }
        if (this.tiers.instanceColor) this.tiers.instanceColor.needsUpdate = true;
        tierFade.needsUpdate = true;
      }
    }
    this.details.setColors(colors, faded, was ? changed : null);
    // The ground's vertex colors are its face shade times its box's color. It is only
    // drawn while walking, so outside walk mode the (much larger) buffer is left for
    // setWalking to refresh.
    this.groundColors = [colors, faded];
    if (this.walking) {
      this.paintGround(colors, faded, this.groundPainted ? changed : null);
      this.groundPainted = true;
    } else {
      this.groundPainted = false;
    }
    this.requestRender();
  }

  /** Paints the ground's vertex colors, for the given box indexes or for all of them. */
  // Implements: REQ-PERF-006
  paintGround(colors, faded, only) {
    const g = this.ground.geometry, ranges = g.userData.ranges;
    const shade = g.getAttribute('shade'), box = g.getAttribute('box');
    const color = g.getAttribute('color'), gFade = g.getAttribute('aFade');
    const c = new THREE.Color();
    const paint = (from, to) => {
      for (let v = from; v < to; v++) {
        const i = box.getX(v);
        c.copy(parseColor(colors[i])).multiplyScalar(shade.getX(v));
        color.setXYZ(v, c.r, c.g, c.b);
        gFade.setX(v, faded[i] ? 1 : 0);
      }
    };
    if (only) {
      let any = false;
      for (const i of only) {
        const r = ranges.get(i);
        if (!r) continue; // a box too small to be part of the ground
        paint(r[0], r[1]);
        color.addUpdateRange(r[0] * 3, (r[1] - r[0]) * 3);
        gFade.addUpdateRange(r[0], r[1] - r[0]);
        any = true;
      }
      if (!any) return; // nothing the ground shows changed: no upload at all
    } else {
      paint(0, box.count);
      // No ranges: the whole buffer goes to the GPU.
      color.clearUpdateRanges();
      gFade.clearUpdateRanges();
    }
    color.needsUpdate = true;
    gFade.needsUpdate = true;
  }

  /** Box index under a client-space point, or -1. */
  pick(clientX, clientY) {
    if (!this.mesh) return -1;
    if (this.walking) return -1; // walk.js aims along the bent view instead
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hit = this.raycaster.intersectObjects(this.tiers ? [this.mesh, this.tiers] : [this.mesh], false)[0];
    if (!hit) return -1;
    return hit.object === this.tiers ? this.tierOf[hit.instanceId] : hit.instanceId;
  }

  // Implements: REQ-WALK-020
  setOutline(box, color) {
    if (this.outline) {
      this.scene.remove(this.outline);
      this.outline.geometry.dispose();
      this.outline = null;
    }
    this.outlined = [box, color];
    if (box) {
      // The map shows the selection through whatever hides it; in walk mode, where
      // big blocks surround the walker, only the visible edges.
      const geo = outlineGeometry(box.w + 0.08, box.h + 0.08, box.d + 0.08);
      this.outline = new THREE.LineSegments(geo, this.bendable(new THREE.LineBasicMaterial({ color, depthTest: this.walking, transparent: true })));
      this.outline.position.set(box.x, box.y - 0.04, box.z); // the geometry's base is at y=0
      this.outline.renderOrder = 10;
      this.outline.frustumCulled = false;
      this.scene.add(this.outline);
    }
    this.requestRender();
  }

  /**
   * The selected box and the one pointed at, each drawn with an ink line around it
   * (ink.js) in `color`; null for none. Only on the isometric map: in walk mode the
   * selection has its outline (setOutline), and without WebGL there is no shader to
   * draw the line with.
   *
   * Implements: REQ-MAP-068
   */
  setInk(selected, hovered, color) {
    const [wasSelected, wasHovered] = this.inked;
    this.inked = [selected, hovered];
    this.inkColor = color;
    if (this.flat || !this.mesh) return;
    if (!this.ink) {
      if (!selected && !hovered) return;
      this.ink = inkMesh(inkMaterial({ uViewport: this.ribbonUniforms.uViewport, uCenter: this.curve.uCenter, uRadius: this.curve.uRadius, uBend: this.curve.uBend }, BEND_GLSL), 16);
      this.scene.add(this.ink);
    }
    const ink = this.ink, width = ink.geometry.getAttribute('aInk');
    ink.material.uniforms.uInk.value.set(color);
    const m = new THREE.Matrix4();
    let n = 0;
    // A box and the tiers standing on it (setTiers), from the meshes that draw them.
    const add = (b, px) => {
      const i = b.i ?? this.boxes.indexOf(b);
      if (!(i >= 0)) return;
      const pieces = [[this.mesh, i]];
      const r = this.tiers && this.tierRanges.get(i);
      if (r) for (let k = r[0]; k < r[0] + r[1]; k++) pieces.push([this.tiers, k]);
      for (const [mesh, k] of pieces) {
        if (n >= ink.instanceMatrix.count) return;
        mesh.getMatrixAt(k, m);
        ink.setMatrixAt(n, m);
        width.setX(n++, px);
      }
    };
    if (selected) add(selected, SELECTED_PX);
    if (hovered && hovered !== selected) add(hovered, HOVERED_PX);
    ink.count = n;
    ink.visible = n > 0 && !this.walking;
    ink.instanceMatrix.needsUpdate = true;
    width.needsUpdate = true;
    if (selected !== wasSelected || hovered !== wasHovered || n) this.requestRender();
  }

  /**
   * arcs: [{from: box, to: box, color, count}] - drawn as raised curves that end in an
   * arrow head at the target: with WebGL as one mesh of ribbons (ribbons.js), whose
   * chevrons flow toward the targets for FLOW_SECONDS and then hold still; without it
   * as lines with a cone at the end.
   *
   * Implements: REQ-MAP-009, REQ-MAP-026, REQ-MAP-070
   */
  setArcs(arcs) {
    this.arcs = arcs; // kept, to be drawn again another way should WebGL go (goFlat)
    for (const c of this.edgeGroup.children) c.geometry.dispose();
    this.edgeGroup.clear();
    // Whatever was flowing stops with the arcs it belonged to.
    clearTimeout(this.flowTimer);
    this.flowStarted = -Infinity;
    this.setAnimated(false, 'arcs');
    if (this.flat) {
      const mats = new Map();
      const mat = color => {
        if (!mats.has(color)) mats.set(color, this.bendable(new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9 })));
        return mats.get(color);
      };
      for (const a of arcs) {
        const curve = arcCurve(a), r = arcWidth(a.count);
        // Without WebGL a ribbon that thin falls between the pixels: the curve is stroked
        // instead (flat.js), as many pixels wide as the arc is thick against the others.
        const line = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(curve.getPoints(32).flatMap((p, k, all) => (k ? [all[k - 1], p] : []))),
          new THREE.LineBasicMaterial({ color: a.color, transparent: true, opacity: 0.9, linewidth: r / 0.05 }));
        line.frustumCulled = false;
        this.edgeGroup.add(line);
        const head = new THREE.Mesh(new THREE.ConeGeometry(r * 3, r * 7, 8), mat(a.color));
        head.position.copy(curve.getPoint(0.97));
        head.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), curve.getTangent(0.97));
        head.frustumCulled = false;
        this.edgeGroup.add(head);
      }
    } else if (arcs.length) {
      this.ribbonMaterial ||= ribbonMaterial(this.ribbonUniforms, BEND_GLSL);
      const ribbons = new THREE.Mesh(ribbonGeometry(arcs), this.ribbonMaterial);
      ribbons.frustumCulled = false; // bounds are flat; walk mode draws the ribbons bent
      ribbons.renderOrder = 8;
      this.edgeGroup.add(ribbons);
      // A new selection's arcs flow for a moment, on the ticker the map already has
      // for what moves (setAnimated), and then stop: nothing moves on a map at rest.
      if (!reducedMotion()) {
        this.flowStarted = performance.now();
        this.setAnimated(true, 'arcs');
        this.flowTimer = setTimeout(() => {
          this.setAnimated(false, 'arcs');
          this.requestRender();
        }, FLOW_SECONDS * 1000 + TICK);
      }
    }
    this.requestRender();
  }

  /**
   * Makes the change `move` makes to the isometric view - fit, reset, a quarter turn,
   * centering on a box - a glide instead of a jump: the view is changed at once, as
   * `move` always did, read, put back, and then eased there over the next frames, so
   * the eye can follow where things went. Each component closes the same share of
   * its gap every second (GLIDE_RATE) whatever the frame rate, the zoom by its ratio,
   * and the glide ends when what is left is less than a pixel or GLIDE_MS is up. Each
   * frame of it is asked for like any other (requestRender), so the map is still
   * drawn only while something changes; a drag or a wheel takes over at once. Asked
   * to keep still (prefers-reduced-motion), the view jumps as it did.
   *
   * Implements: REQ-MAP-069
   */
  glide(move) {
    if (this.walking || reducedMotion()) {
      this.glideTo = null;
      move();
      return;
    }
    const from = this.viewState();
    // A glide under way is taken to its end first: `move` is relative to where the
    // view was going, not to wherever it had got to.
    if (this.glideTo) this.applyView(this.glideTo.to);
    this.glideTo = null;
    move();
    const to = this.viewState();
    this.applyView(from);
    this.glideTo = { to, started: performance.now(), last: performance.now() };
    this.requestRender();
  }

  /** The isometric view as numbers a glide can ease: target, orbit angles and zoom. */
  viewState() {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    return { target: this.controls.target.clone(), radius: spherical.radius, polar: spherical.phi, azimuth: spherical.theta, zoom: this.camera.zoom };
  }

  applyView(v) {
    this.controls.target.copy(v.target);
    this.camera.position.setFromSpherical(new THREE.Spherical(v.radius, v.polar, v.azimuth)).add(v.target);
    this.camera.lookAt(v.target);
    if (this.camera.zoom !== v.zoom) {
      this.camera.zoom = v.zoom;
      this.camera.updateProjectionMatrix();
    }
    this.controls.update();
  }

  // One frame of a glide, at `now` (milliseconds).
  stepGlide(now) {
    const glide = this.glideTo, to = glide.to;
    const k = Math.exp(-GLIDE_RATE * Math.max(0, now - glide.last) / 1000);
    glide.last = now;
    const v = this.viewState();
    // The turn the short way round.
    let turn = to.azimuth - v.azimuth;
    turn -= Math.round(turn / (2 * Math.PI)) * 2 * Math.PI;
    const next = {
      target: to.target.clone().lerp(v.target, k),
      radius: to.radius + (v.radius - to.radius) * k,
      polar: to.polar + (v.polar - to.polar) * k,
      azimuth: to.azimuth - turn * k,
      zoom: to.zoom * Math.pow(v.zoom / to.zoom, k),
    };
    // Close enough that nothing on the screen would still move by a pixel.
    const pixel = 1 / to.zoom, size = Math.max(this.container.clientWidth, this.container.clientHeight) / 2;
    const done = now - glide.started >= (this.flat ? GLIDE_FLAT_MS : GLIDE_MS)
      || (next.target.distanceTo(to.target) < pixel && Math.abs(turn * k) * size < 1
        && Math.abs(next.polar - to.polar) * size < 1 && Math.abs(next.zoom / to.zoom - 1) * size < 1);
    this.glideTo = done ? null : glide;
    this.applyView(done ? to : next);
    if (!done) this.requestRender();
  }

  /** Orient the camera isometrically; quarter = number of 90° turns. */
  // Implements: REQ-MAP-015, REQ-MAP-017
  setIso(quarter) {
    this.quarter = ((quarter % 4) + 4) % 4;
    const az = Math.PI / 4 + this.quarter * Math.PI / 2;
    const t = this.controls.target;
    const polar = Math.PI / 2 - ISO_POLAR;
    const d = 1000;
    this.camera.position.set(
      t.x + d * Math.sin(polar) * Math.sin(az),
      t.y + d * Math.cos(polar),
      t.z + d * Math.sin(polar) * Math.cos(az),
    );
    this.camera.lookAt(t);
    this.controls.update();
    this.requestRender();
  }

  /** Center and zoom on a world-space box {minX,maxX,minZ,maxZ,maxY}. */
  // Implements: REQ-MAP-019
  fit(b, margin = 0.88) {
    const center = new THREE.Vector3((b.minX + b.maxX) / 2, 0, (b.minZ + b.maxZ) / 2);
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.controls.target.copy(center);
    this.camera.position.copy(center).add(offset);
    this.camera.lookAt(center);
    this.camera.updateMatrixWorld();

    this.camera.zoom = clamp(this.fitZoom(b) * margin, this.controls.minZoom, this.controls.maxZoom);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  /**
   * The view the map opened at: the first isometric quarter, at its own elevation,
   * fitted to the box. Fit alone keeps whatever orbit and rotation brought the camera
   * here; this is the way back from all of it at once.
   */
  // Implements: REQ-MAP-019
  reset(b) {
    this.setIso(0);
    this.fit(b);
  }

  /** The zoom at which a world-space box exactly fills the view, as currently oriented. */
  fitZoom(b) {
    this.camera.updateMatrixWorld();
    const inv = this.camera.matrixWorldInverse;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const x of [b.minX, b.maxX]) for (const y of [0, b.maxY]) for (const z of [b.minZ, b.maxZ]) {
      const v = new THREE.Vector3(x, y, z).applyMatrix4(inv);
      minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
      minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y);
    }
    const { clientWidth: w, clientHeight: h } = this.container;
    return Math.min(w / Math.max(1e-6, maxX - minX), h / Math.max(1e-6, maxY - minY));
  }

  /** Pan (keeping zoom) so a world point is centered. */
  centerOn(x, y, z) {
    const target = new THREE.Vector3(x, y, z);
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.controls.target.copy(target);
    this.camera.position.copy(target).add(offset);
    this.controls.update();
    this.requestRender();
  }

  /**
   * Renders at once and returns the canvas. Read it before yielding to the browser:
   * the drawing buffer is not preserved between frames.
   *
   * `hands` draws what the walker is holding over the world, which is every frame but
   * one: a photograph taken with the camera cannot have the camera in it, and a hand
   * across the corner of a picture is the same mistake as a thumb over the lens.
   *
   * `sharp` draws it at the canvas's full resolution whatever the frame rate
   * (resolution.js): a picture to keep.
   *
   * Implements: REQ-TOOL-001, REQ-HUNT-039, REQ-PERF-011
   */
  renderNow(hands = true, sharp = false) {
    const r = this.renderer, started = performance.now();
    r.info.autoReset = false; // counted over every pass of the frame
    r.info.reset();
    if (this.walking && !sharp) this.resolution.frame(performance.now());
    const ratio = this.pixelRatio * (sharp ? 1 : this.resolution.scale);
    if (r.getPixelRatio() !== ratio) r.setPixelRatio(ratio);
    // Without WebGL: the boxes and what stands on them, in their plain colors, over
    // the sea's - which is a shader's plane, like the sky and the planet.
    if (this.flat) {
      r.render(this.scene, this.camera, { background: this.sea.material.color, skip: this.unshaded ||= new Set([this.sea, this.planet, this.sky, this.details.group]) });
      this.stats?.frame(performance.now(), performance.now() - started, r.info.render);
      return r.domElement;
    }
    // Whatever moves by itself - clouds, water, the drift of the void - reads this,
    // so it has to be set per frame and not only where the walker is placed.
    this.curve.uTime.value = performance.now() / 1000;
    const ribbons = this.ribbonUniforms;
    ribbons.uViewport.value.set(Math.max(1, this.container.clientWidth), Math.max(1, this.container.clientHeight));
    ribbons.uFlow.value = clamp((performance.now() - this.flowStarted) / 1000, 0, FLOW_SECONDS) * FLOW_SPEED;
    this.updateDetails();
    if (this.walking) this.stepSky();
    this.reflect();
    this.cullProps(this.view);
    const lens = this.lensFor();
    this.curve.uEmit.value = lens ? EMIT : 1;
    if (lens) lens.begin(r, r.getDrawingBufferSize(_buffer).x, _buffer.y);
    this.depthFirst(this.view);
    r.render(this.scene, this.view);
    r.autoClear = true;
    // Light is as bright as white again for everything drawn straight to eight bits
    // (the hands, the camera's film).
    this.curve.uEmit.value = 1;
    if (lens) {
      const rush = this.walking ? this.rush.amount : 0;
      lens.finish(r, {
        bloom: sharp || this.glow === 'on' || this.resolution.scale >= 1,
        rush, focus: this.rush.focus,
        // Redrawn on twos and threes: twelve times a second, as a comic would.
        lines: Math.floor(performance.now() / 1000 * 12),
      });
    }
    // The held tool, second and on top of everything: the depth buffer is cleared
    // between the two, so nothing in the world can occlude a hand that is, in truth,
    // a few centimeters from the lens.
    if (hands && this.walking && this.viewScene.children.length) {
      r.autoClear = false;
      r.clearDepth();
      r.render(this.viewScene, this.walkCamera);
      r.autoClear = true;
    }
    this.stats?.frame(performance.now(), performance.now() - started, r.info.render);
    return r.domElement;
  }

  /**
   * Draws the city's reflection in the sea (walk/mirror.js) for the water to show:
   * walking, in the city style, before the frame's own passes. It is the world drawn a
   * second time, at a quarter of the pixels, with the far props coarser; so where the
   * dynamic resolution has had to draw walk mode smaller it stops, and stays stopped
   * for the rest of the walk, rather than come and go as the frame rate does. The Glow
   * setting off draws none either.
   *
   * Implements: REQ-WALK-068
   */
  reflect() {
    const u = this.mirrorUniforms;
    if (this.walking && this.resolution.scale < 1) this.mirrorSettled = true;
    const on = this.walking && !this.flat && this.style === 'city' && this.glow !== 'off' && !this.mirrorSettled;
    u.uMirrorOn.value = on ? 1 : 0;
    if (!on) return;
    const r = this.renderer, size = r.getDrawingBufferSize(_buffer);
    const target = this.mirror.size(size.x, size.y);
    if (!this.mirror.place(this.walkCamera, -WATER_DEPTH)) {
      u.uMirrorOn.value = 0;
      return;
    }
    const camera = this.mirror.camera;
    this.cullProps(camera, this.container.clientHeight * 0.5);
    // Neither the water itself nor the sky, which follows the eye and is the fog's
    // color where the reflection meets it.
    const shown = [this.planet.visible, this.sky.visible];
    this.planet.visible = this.sky.visible = false;
    const was = r.getRenderTarget();
    try {
      r.setRenderTarget(target);
      r.render(this.scene, camera);
    } finally {
      r.setRenderTarget(was);
      [this.planet.visible, this.sky.visible] = shown;
    }
    u.uMirror.value = target.texture;
  }

  /**
   * Draws the boxes' depth alone (a depth pre-pass), and leaves the renderer set not to
   * clear it for the frame's own pass. The city's shader is costly per pixel, and the
   * boxes are drawn in the layout's order rather than nearest first, so a pixel of a
   * street behind three buildings would be painted four times; with their depth
   * already in place, the GPU paints only the one in front. The pass is pushed a
   * little back (polygon offset) so that the frame's own drawing of the same surface
   * is never taken for something behind it.
   *
   * Implements: REQ-PERF-013
   */
  depthFirst(camera) {
    const r = this.renderer, mask = camera.layers.mask;
    this.depthMaterial ||= this.bendable(new THREE.MeshBasicMaterial({
      colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    }));
    camera.layers.set(DEPTH_LAYER);
    this.scene.overrideMaterial = this.depthMaterial;
    r.render(this.scene, camera);
    this.scene.overrideMaterial = null;
    camera.layers.mask = mask;
    r.autoClear = false;
  }

  /**
   * Draws only the props `camera` can see, the far ones coarse (lod.js); `height`: the
   * pixels its picture is tall.
   *
   * Implements: REQ-PERF-010
   */
  cullProps(camera, height = this.container.clientHeight) {
    if (!this.props) return;
    const walk = this.walking ? {
      bend: v => this.bend(v), center: this.planet.position, radius: this.curve.uRadius.value,
      at: this.curve.uCenter.value, far: this.scene.fog?.far ?? Infinity,
    } : null;
    cull(this.props, camera, height, walk);
  }

  /**
   * Builds the details the view wants (details.js): near the walker, or on screen
   * when the map is zoomed in far enough. A budget of buildings a frame; the map view,
   * which draws on demand, asks for another frame while there are more to build.
   *
   * Implements: REQ-CITY-033, REQ-PERF-009
   */
  updateDetails() {
    const details = this.details;
    if (!details.enabled || !this.mesh) return;
    let view;
    if (this.walking) {
      const c = this.curve.uCenter.value;
      view = { walking: true, x: c.x, z: c.z };
    } else {
      const cam = this.camera, e = cam.matrixWorld.elements;
      view = {
        walking: false, zoom: cam.zoom,
        key: `${cam.zoom.toFixed(1)}|${e[12].toFixed(1)},${e[13].toFixed(1)},${e[14].toFixed(1)}|${e[8].toFixed(3)},${e[10].toFixed(3)}`,
        project: (x, y, z) => _detail.set(x, y, z).project(cam),
      };
    }
    const more = details.update(view);
    if (details.version !== this.detailVersion) {
      this.detailVersion = details.version;
      this.mesh.geometry.getAttribute('aDetail').needsUpdate = true;
    }
    if (more && !this.walking) this.requestRender();
  }

  /**
   * The world again, small, from a camera of its own, into a texture: the live view
   * on the back of the camera tool.
   *
   * The hands are not in it and do not have to be taken out - what they hold is a
   * scene of its own, drawn over the world rather than in it (renderNow above). The
   * bend is a property of the materials and of uniforms already set for this frame,
   * so a second camera at the same place sees the same curved world.
   */
  film(camera) {
    if (!this.filmTarget) {
      this.filmTarget = new THREE.WebGLRenderTarget(FILM_W, FILM_H);
      this.filmTarget.texture.colorSpace = this.renderer.outputColorSpace;
    }
    const r = this.renderer, mirror = this.mirrorUniforms.uMirrorOn, reflecting = mirror.value;
    this.cullProps(camera, FILM_H);
    // The sea's reflection was drawn for the walker's eye, not for this camera.
    mirror.value = 0;
    try {
      r.setRenderTarget(this.filmTarget);
      r.render(this.scene, camera);
    } finally {
      r.setRenderTarget(null);
      mirror.value = reflecting;
    }
    this.cullProps(this.view);
    return this.filmTarget.texture;
  }

  /**
   * World -> CSS pixel position within the container; null when behind the camera.
   * Labels call this four times per box on every frame, so it borrows scratch
   * vectors instead of allocating.
   */
  project(x, y, z) {
    const v = _p.set(x, y, z);
    if (this.walking) {
      this.bend(v);
      // Behind the walker, or beyond the horizon (below the water surface).
      if (_q.copy(v).applyMatrix4(this.walkCamera.matrixWorldInverse).z > -this.walkCamera.near) return null;
      const c = this.planet.position, eye = this.walkCamera.position;
      if (occludedBySphere(eye, v, c, this.planet.scale.x)) return null;
    }
    v.project(this.view);
    if (v.z > 1 || v.z < -1) return null;
    const { clientWidth: w, clientHeight: h } = this.container;
    return { x: (v.x + 1) / 2 * w, y: (1 - v.y) / 2 * h };
  }

  /**
   * Which parts of the screen the walker's hands and what they hold cover, as a
   * coverage mask for Labels (labels.js covers), or null when nothing is held.
   *
   * They are drawn in a pass of their own over the world (renderNow), but the labels
   * are HTML laid over the whole canvas, so they would otherwise sit on top of the
   * tool too - across the camera's screen, even, while it is held up showing a
   * photograph. So the same pass is drawn once more, in one flat color, into a small
   * image the size of the mask, and read back: where it is not empty, the hands are.
   * Their true outline rather than any box around them, because a box around an arm
   * that reaches back past the lens covers the whole screen.
   *
   * Implements: REQ-MAP-042
   */
  handMask() {
    // Nothing drawn in that pass - seen from behind, or with the hands put away, it
    // holds only the camera - is nothing to draw again and read back.
    if (!this.walking || !drawsAnything(this.viewScene)) return null;
    const { clientWidth: width, clientHeight: height } = this.container;
    const mask = this.maskReady ? { data: this.maskData, w: MASK_W, h: MASK_H, width, height } : null;
    // Read back without waiting for it where the renderer can (WebGL 2): the labels
    // take the mask from their last redraw, a tenth of a second old, rather than the
    // whole frame waiting on the GPU to finish this one.
    if (this.maskReading) return mask;
    const r = this.renderer;
    this.maskTarget ||= new THREE.WebGLRenderTarget(MASK_W, MASK_H);
    this.maskMaterial ||= new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    this.maskData ||= new Uint8Array(MASK_W * MASK_H * 4);
    const color = r.getClearColor(_clear), alpha = r.getClearAlpha();
    this.viewScene.overrideMaterial = this.maskMaterial;
    r.setRenderTarget(this.maskTarget);
    r.setClearColor(0x000000, 0);
    r.clear();
    r.render(this.viewScene, this.walkCamera);
    if (r.readRenderTargetPixelsAsync) {
      this.maskReading = r.readRenderTargetPixelsAsync(this.maskTarget, 0, 0, MASK_W, MASK_H, this.maskData)
        .then(() => { this.maskReady = true; }, () => {})
        .finally(() => { this.maskReading = null; });
    } else {
      r.readRenderTargetPixels(this.maskTarget, 0, 0, MASK_W, MASK_H, this.maskData);
      this.maskReady = true;
    }
    r.setRenderTarget(null);
    r.setClearColor(color, alpha);
    this.viewScene.overrideMaterial = null;
    return this.maskReady ? { data: this.maskData, w: MASK_W, h: MASK_H, width, height } : mask;
  }

  /**
   * Flat-map point -> where walk mode draws it (in place). Mirrors BEND_GLSL: the point
   * keeps its height above the surface and its distance along it from the center.
   */
  bend(v) {
    const c = this.curve.uCenter.value, R = this.curve.uRadius.value;
    const dx = v.x - c.x, dz = v.z - c.z, r = Math.hypot(dx, dz);
    if (r < 1e-6) return v;
    const th = Math.min(r / R, Math.PI), rr = R + v.y;
    return v.set(c.x + dx / r * rr * Math.sin(th), rr * Math.cos(th) - R, c.z + dz / r * rr * Math.sin(th));
  }

  /**
   * Inverse of bend: a point in walk-mode space -> the flat-map point it shows (in place).
   *
   * Implements: REQ-WALK-002
   */
  unbend(v) {
    const c = this.curve.uCenter.value, R = this.curve.uRadius.value;
    const dx = v.x - c.x, dy = v.y + R, dz = v.z - c.z;
    const horizontal = Math.hypot(dx, dz);
    const h = Math.hypot(horizontal, dy) - R;
    if (horizontal < 1e-9) return v.set(c.x, h, c.z);
    const r = Math.atan2(horizontal, dy) * R;
    return v.set(c.x + dx / horizontal * r, h, c.z + dz / horizontal * r);
  }
}

// How often the map view redraws itself while a style has something moving in it.
// Slower than the display refreshes, because a drift of dust does not need 60 of
// these a second and a map left open should not cost one.
const TICK = 66;
// Runs `callback` when the page has nothing else to do, or within two seconds.
const idle = callback => (window.requestIdleCallback ? requestIdleCallback(callback, { timeout: 2000 }) : setTimeout(callback, 200));

// How much brighter than white light is drawn into the finishing pass (lens.js).
const EMIT = 1.8;
const _buffer = new THREE.Vector2();

// How many chevron spacings the arcs' chevrons flow a second (ribbons.js).
const FLOW_SPEED = 1.2;

// How much of a frame building the props may take, in milliseconds (dressLater).
const DRESS_BUDGET = 6;

// How long the map rests before a frame drawn smaller is drawn again in full, and
// how soon after a frame the next has to be asked for to be timed against it.
const SHARPEN = 300, CONTINUOUS = 50;

// The layer of the meshes drawn with the boxes' material, for the depth pre-pass.
const DEPTH_LAYER = 1;

const WATER_DEPTH = 0.45;
// The isometric sea: just above the land boxes' base (layout LAND_H below the
// mainland), so shores meet the water without a sliver of box bottom, and this many
// map sizes across.
// Implements: REQ-CITY-025
const SEA_LEVEL = -WATER_DEPTH + 0.03, SEA_SIZE = 40;
// Zooming out stops when the map fills this share of the view; panning stops when
// the view's center is this far beyond the map (a share of its size, plus a minimum).
// Implements: REQ-MAP-020, REQ-MAP-021
const MIN_ZOOM_SHARE = 0.35, PAN_MARGIN = 0.25, PAN_MARGIN_MIN = 6;

// Colors arrive as CSS strings, one per box, and every ground vertex reads its box's
// again; parsing one takes long enough to be worth doing once per color. setColors
// empties the cache on entry, so it never outlives a single pass.
// Implements: REQ-PERF-007
const parsed = new Map();
function parseColor(css) {
  let c = parsed.get(css);
  if (!c) parsed.set(css, c = new THREE.Color(css));
  return c;
}

// Wraps a world position around a sphere of radius uRadius touching the flat map at
// uCenter: distance along the surface and height above it are preserved, so vertical
// edges stay straight (radial) and flat faces curve with the planet.
// Implements: REQ-WALK-002
const BEND_GLSL = `
uniform vec3 uCenter;
uniform float uRadius;
uniform float uBend;
vec3 bendWorld(vec3 p) {
  vec2 d = p.xz - uCenter.xz;
  float r = length(d);
  if (uBend < 0.5 || r < 1e-5) return p;
  float th = min(r / uRadius, 3.14159265);
  float rr = uRadius + p.y;
  vec2 o = d / r * rr * sin(th);
  return vec3(uCenter.x + o.x, rr * cos(th) - uRadius, uCenter.z + o.y);
}
`;

// three.js's project_vertex chunk with the bend between model and view transforms.
const BENT_PROJECT_VERTEX = `
vec4 mvPosition = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
#endif
mvPosition = modelMatrix * mvPosition;
mvPosition.xyz = bendWorld(mvPosition.xyz);
mvPosition = viewMatrix * mvPosition;
gl_Position = projectionMatrix * mvPosition;
`;

// Scratch vectors for project and occludedBySphere, which run per label per frame.
const _p = new THREE.Vector3(), _q = new THREE.Vector3(), _d = new THREE.Vector3(), _oc = new THREE.Vector3();
const _detail = new THREE.Vector3(); // updateDetails' projections
// The mask of what the walker holds (handMask): fine enough to tell a label's worth of
// screen, small enough to read back several times a second.
const MASK_W = 128, MASK_H = 72;
const _clear = new THREE.Color();

// Whether anything in `scene` would be drawn: a visible mesh, line or point cloud.
function drawsAnything(scene) {
  let found = false;
  scene.traverseVisible(o => { found ||= !!(o.isMesh || o.isLine || o.isPoints); });
  return found;
}

// Whether the segment eye->p passes through the sphere (center c, radius r).
function occludedBySphere(eye, p, c, r) {
  const d = _d.subVectors(p, eye), distance = d.length();
  d.divideScalar(distance);
  const oc = _oc.subVectors(eye, c);
  const b = oc.dot(d), disc = b * b - (oc.lengthSq() - r * r);
  if (disc < 0) return false;
  const t = -b - Math.sqrt(disc);
  return t > 0 && t < distance - 0.01;
}

// Face brightness, as in shadedBox: top, +x, -x, +z, -z.
const SHADE = { top: 1, px: 0.62, nx: 0.62, pz: 0.78, nz: 0.78 };

/**
 * One geometry for many boxes, their tops gridded and their sides split along the
 * length (heights need no split: the bend keeps verticals straight). Bottoms are
 * left out; they face the planet. Attributes: position, normal, color (set by
 * setColors), shade (face brightness), box (the box index), and for city.js aKind,
 * aBoxCenter (base center), aBoxSize and aBuild (buildings.js). userData.ranges
 * maps a box index to its vertex range, so one box can be repainted without walking
 * the whole buffer.
 */
function tessellate(boxes) {
  const area = boxes.reduce((a, b) => a + b.w * b.d, 0);
  const cell = Math.max(0.75, Math.sqrt(area / 150000)); // bounds the vertex count
  // Counted first and written straight into typed arrays: a large map has hundreds
  // of thousands of vertices, and pushing them one at a time is most of what a
  // change of depth costs before the city can be drawn.
  // Implements: REQ-PERF-015
  const grids = boxes.map(b => [Math.max(1, Math.ceil(b.w / cell)), Math.max(1, Math.ceil(b.d / cell))]);
  let vertices = 0, indices = 0;
  for (const [nx, nz] of grids) {
    vertices += (nx + 1) * (nz + 1) + 4 * (nx + 1) + 4 * (nz + 1);
    indices += 6 * (nx * nz + 2 * nx + 2 * nz);
  }
  const positions = new Float32Array(vertices * 3), normal = new Float32Array(vertices * 3);
  const shade = new Float32Array(vertices), box = new Float32Array(vertices), kind = new Float32Array(vertices);
  const center = new Float32Array(vertices * 3), size = new Float32Array(vertices * 3), build = new Float32Array(vertices * 4);
  const index = vertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  let vertex = 0, at = 0;
  // A face from origin o, u running along U and v along V, both from 0 to 1.
  const quadGrid = (b, k, parameters, s, n, nu, nv, o, U, V) => {
    const base = vertex;
    for (let v = 0; v <= nv; v++) {
      for (let u = 0; u <= nu; u++, vertex++) {
        const tu = u / nu, tv = v / nv;
        positions[vertex * 3] = o[0] + tu * U[0] + tv * V[0];
        positions[vertex * 3 + 1] = o[1] + tu * U[1] + tv * V[1];
        positions[vertex * 3 + 2] = o[2] + tu * U[2] + tv * V[2];
        normal.set(n, vertex * 3);
        shade[vertex] = s;
        box[vertex] = b.i;
        kind[vertex] = k;
        center[vertex * 3] = b.x; center[vertex * 3 + 1] = b.y; center[vertex * 3 + 2] = b.z;
        size[vertex * 3] = b.w; size[vertex * 3 + 1] = Math.max(b.h, 0.01); size[vertex * 3 + 2] = b.d;
        build.set(parameters, vertex * 4);
      }
    }
    for (let v = 0; v < nv; v++) {
      for (let u = 0; u < nu; u++) {
        const a = base + v * (nu + 1) + u, c = a + nu + 1;
        index[at++] = a; index[at++] = c; index[at++] = a + 1;
        index[at++] = a + 1; index[at++] = c; index[at++] = c + 1;
      }
    }
  };
  const ranges = new Map();
  boxes.forEach((b, j) => {
    const start = vertex;
    const x0 = b.x - b.w / 2, x1 = b.x + b.w / 2, z0 = b.z - b.d / 2, z1 = b.z + b.d / 2;
    const y1 = b.y + Math.max(b.h, 0.01), down = -(y1 - b.y);
    const [nx, nz] = grids[j];
    const k = kindCode(b), parameters = buildParameters(b);
    quadGrid(b, k, parameters, SHADE.top, [0, 1, 0], nx, nz, [x0, y1, z0], [b.w, 0, 0], [0, 0, b.d]);
    quadGrid(b, k, parameters, SHADE.pz, [0, 0, 1], nx, 1, [x0, y1, z1], [b.w, 0, 0], [0, down, 0]);
    quadGrid(b, k, parameters, SHADE.nz, [0, 0, -1], nx, 1, [x1, y1, z0], [-b.w, 0, 0], [0, down, 0]);
    quadGrid(b, k, parameters, SHADE.px, [1, 0, 0], nz, 1, [x1, y1, z1], [0, 0, -b.d], [0, down, 0]);
    quadGrid(b, k, parameters, SHADE.nx, [-1, 0, 0], nz, 1, [x0, y1, z0], [0, 0, b.d], [0, down, 0]);
    ranges.set(b.i, [start, vertex]);
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertices * 3), 3));
  geo.setAttribute('shade', new THREE.BufferAttribute(shade, 1));
  geo.setAttribute('box', new THREE.BufferAttribute(box, 1));
  geo.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  geo.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  geo.setAttribute('aBoxCenter', new THREE.BufferAttribute(center, 3));
  geo.setAttribute('aBoxSize', new THREE.BufferAttribute(size, 3));
  geo.setAttribute('aBuild', new THREE.BufferAttribute(build, 4));
  geo.setAttribute('aDetail', new THREE.BufferAttribute(new Float32Array(vertices), 1));
  geo.setAttribute('aFade', new THREE.BufferAttribute(new Float32Array(vertices), 1));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  geo.userData.ranges = ranges;
  return geo;
}

// A box's 12 edges as line segments, split into short pieces so they bend with the
// planet in walk mode. Base at y=0, centered on x and z like the boxes.
function outlineGeometry(w, h, d) {
  const pts = [];
  const edge = (a, b) => {
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.75));
    for (let k = 0; k < n; k++) {
      const t0 = k / n, t1 = (k + 1) / n;
      for (const t of [t0, t1]) pts.push(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
    }
  };
  const x = w / 2, z = d / 2;
  for (const y of [0, h]) {
    edge([-x, y, -z], [x, y, -z]); edge([x, y, -z], [x, y, z]);
    edge([x, y, z], [-x, y, z]); edge([-x, y, z], [-x, y, -z]);
  }
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) edge([sx * x, 0, sz * z], [sx * x, h, sz * z]);
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
}

// Unit box with its base at y=0 and a brightness per face: top 1, sides as if lit from
// the north-west, bottom darkest. Values are linear-space multipliers.
function shadedBox() {
  const geo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const shade = [0.62, 0.62, 1, 0.3, 0.78, 0.78]; // +x, -x, +y, -y, +z, -z (BoxGeometry group order)
  // BoxGeometry is indexed with 4 vertices per face, faces in the order above.
  const perVertex = [];
  for (let f = 0; f < 6; f++) for (let v = 0; v < 4; v++) perVertex.push(shade[f], shade[f], shade[f]);
  geo.setAttribute('color', new THREE.Float32BufferAttribute(perVertex, 3));
  return geo;
}
