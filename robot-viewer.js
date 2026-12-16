// robot-viewer.js: plays an animated robot .glb (from tools/mj_to_gltf.py) in place of
// a <video>. No build step: three.js comes from the page's <script type="importmap">.
//
//   <div class="robot-view" data-src="pickaxe.glb" [data-poster="pickaxe.jpg"]
//        data-fallback="digging.mp4" [data-controlled]></div>
//   <script type="module" src="robot-viewer.js"></script>
//
// - Loads lazily (IntersectionObserver); the poster, if given, shows until the first frame.
// - Transparent: only the robot and a round patch of floor under it are drawn (the page's
//   grid with a dot every 4 cells, fading out at the rim, plus the robot's shadow); the
//   rest of the canvas shows the page behind it. The camera is placed so the whole patch
//   stays in frame from every angle.
// - The page may scale the canvas up (CSS transform, e.g. scale(1.5), with
//   pointer-events: none) to show the scene bigger without changing the layout; it then
//   sets --robot-view-zoom on the element to the same factor, so the canvas renders
//   sharp and the floor lines stay 1 screen px. The camera is dragged on the element
//   itself, so only its own box takes the drag.
// - Renders only while on screen and while the tab is visible; the animation loops.
// - Orbit camera: rotate only (no pan, no zoom: the wheel keeps scrolling the page),
//   cannot go below the floor. On touch screens a vertical swipe scrolls the page and a
//   horizontal swipe rotates. A drag never counts as a click on the page.
// - data-controlled: the page decides when it plays, by dispatching 'robot-play' /
//   'robot-pause' on the element (it starts paused). Without it, it plays on screen.
// - Events it sends (bubbling, on the element): 'robot-running' / 'robot-stopped' when
//   the animation starts / stops, and 'robot-strike' when the clip passes a strike time
//   (scene extras 'strikes', written by mj_to_gltf.py --strike-body). For 'robot-strike'
//   event.detail = { x, y }: the contact point on screen (client px), or null.
// - Without WebGL (or if loading fails) it shows the data-fallback mp4, if given.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const CSS = `
.robot-view { position: relative; aspect-ratio: 16 / 9; overflow: hidden;
  background: var(--robot-view-bg, transparent) center / cover no-repeat; }
.robot-view canvas { display: block; width: 100%; height: 100%; }
.robot-view video { display: block; width: 100%; height: 100%; object-fit: cover; }
`;

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

// Floor patch: the page's background grid (#kratka in index.html: 1 px lines, a 1.5 px
// dot every 4 cells) laid on the ground in a circle around the robot, fading out at the
// rim. Line and dot sizes are in screen pixels, like on the page.
const FLOOR_CELL = 0.125; // m per grid cell
const floorMaterial = (center, radius, pixelRatio) => new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  uniforms: {
    uCenter: { value: center },
    uRadius: { value: radius },
    uCell: { value: FLOOR_CELL },
    uPx: { value: pixelRatio },
  },
  vertexShader: `
    varying vec3 vW;
    void main() {
      vW = (modelMatrix * vec4(position, 1.0)).xyz;
      gl_Position = projectionMatrix * viewMatrix * vec4(vW, 1.0);
    }`,
  fragmentShader: `
    uniform vec2 uCenter;
    uniform float uRadius, uCell, uPx;
    varying vec3 vW;
    void main() {
      vec2 p = vW.xz - uCenter;
      float fade = 1.0 - smoothstep(uRadius * 0.5, uRadius, length(p));
      // lines: distance to the nearest line in device pixels, 1 css px wide
      vec2 g = p / uCell;
      vec2 dl = abs(fract(g - 0.5) - 0.5) / fwidth(g);
      float line = clamp(0.5 * uPx + 0.5 - min(dl.x, dl.y), 0.0, 1.0);
      // dots every 4 cells, 1.5 css px radius
      vec2 q = p / (uCell * 4.0);
      vec2 dq = (fract(q + 0.5) - 0.5) / fwidth(q);
      float dot_ = clamp(1.5 * uPx + 0.5 - length(dq), 0.0, 1.0);
      float a = max(line * 0.054, dot_ * 0.315) * fade;
      gl_FragColor = vec4(230.0 / 255.0, 230.0 / 255.0, 236.0 / 255.0, a);
    }`,
});

function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

function showFallback(el) {
  const src = el.dataset.fallback;
  if (!src) return;
  const v = document.createElement('video');
  Object.assign(v, { src, autoplay: true, loop: true, muted: true, playsInline: true });
  if (el.dataset.poster) v.poster = el.dataset.poster;
  el.replaceChildren(v);
}

class RobotView {
  constructor(el) {
    this.el = el;
    this.visible = false;
    this.allowed = !('controlled' in el.dataset);
    el.addEventListener('robot-play', () => { this.allowed = true; this.updateLoop(); });
    el.addEventListener('robot-pause', () => { this.allowed = false; this.updateLoop(); });
    // A drag (camera rotation) must not reach the page's click handlers.
    let x0 = 0, y0 = 0;
    el.addEventListener('pointerdown', (e) => { x0 = e.clientX; y0 = e.clientY; }, true);
    el.addEventListener('click', (e) => {
      if (Math.hypot(e.clientX - x0, e.clientY - y0) > 6) {
        e.stopPropagation();
        e.preventDefault();
      }
    }, true);
    this.clock = new THREE.Clock(false);
  }

  async init() {
    const el = this.el;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer = renderer;

    const scene = new THREE.Scene();
    this.scene = scene;

    const gltf = await loader.loadAsync(el.dataset.src);
    const robot = gltf.scene;
    robot.traverse((o) => {
      if (o.isMesh) o.castShadow = true;
    });
    scene.add(robot);

    this.mixer = new THREE.AnimationMixer(robot);
    const clip = gltf.animations[0];
    if (clip) {
      this.action = this.mixer.clipAction(clip).play();
      this.duration = clip.duration;
    }
    this.mixer.update(0);

    const ex = robot.userData || {};
    this.strikes = ex.strikes || [];
    this.strikePoints = (ex.strike_points || []).map((p) => new THREE.Vector3(...p));

    // Where the robot stands and how far it reaches, over the whole clip (the tool
    // swings out of the t=0 pose). Its root body (the first one, the pelvis in MuJoCo's
    // order) gives the centre of the floor circle.
    const bodies = robot.children.length === 1 ? robot.children[0].children : robot.children;
    const root = bodies[0];
    const samples = clip ? 24 : 1;
    const poses = [];
    const center = new THREE.Vector3();
    for (let i = 0; i < samples; i++) {
      this.mixer.setTime(clip ? (clip.duration * i) / samples : 0);
      robot.updateMatrixWorld(true);
      center.add(root.getWorldPosition(new THREE.Vector3()));
      const corners = [];
      robot.traverse((o) => {
        if (!o.isMesh) return;
        const bb = new THREE.Box3().setFromObject(o);
        for (let c = 0; c < 8; c++) {
          corners.push(new THREE.Vector3(
            c & 1 ? bb.max.x : bb.min.x, c & 2 ? bb.max.y : bb.min.y, c & 4 ? bb.max.z : bb.min.z));
        }
      });
      poses.push(corners);
    }
    this.mixer.setTime(0);
    center.divideScalar(samples).setY(0);
    let top = 0;
    for (const p of poses.flat()) top = Math.max(top, p.y);
    let reach = 0, topReach = 0; // horizontal reach: anywhere, and in the upper half
    for (const p of poses.flat()) {
      const r = Math.hypot(p.x - center.x, p.z - center.z);
      reach = Math.max(reach, r);
      if (p.y > 0.5 * top) topReach = Math.max(topReach, r);
    }
    const radius = Math.max(reach + 0.3, 0.9); // floor circle

    // Camera: from the side the hint in the scene extras (mj_to_gltf.py) gives, 20Â°
    // above the ground, as close as it can be with the floor circle and the robot's reach
    // in frame. Both are round around the same axis, so this holds from every angle.
    const dir = new THREE.Vector3(0.8, 0, 1.0);
    if (ex.camera_target && ex.camera_position) {
      dir.subVectors(new THREE.Vector3(...ex.camera_position), new THREE.Vector3(...ex.camera_target));
    }
    dir.y = 0;
    dir.normalize();
    const elev = (20 * Math.PI) / 180;
    dir.multiplyScalar(Math.cos(elev)).setY(Math.sin(elev));

    const rim = 0.85 * radius; // past this the faded floor is all but invisible
    const pts = [];
    for (let i = 0; i < 32; i++) {
      const a = (i / 32) * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
      pts.push(new THREE.Vector3(center.x + cx * rim, 0, center.z + cz * rim));
      pts.push(new THREE.Vector3(center.x + cx * reach, 0.5 * top, center.z + cz * reach));
      pts.push(new THREE.Vector3(center.x + cx * topReach, top, center.z + cz * topReach));
    }
    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.05, 50);
    const target = new THREE.Vector3();
    const place = (h, d) => {
      target.set(center.x, h, center.z);
      camera.position.copy(target).addScaledVector(dir, d);
      camera.lookAt(target);
      camera.updateMatrixWorld();
    };
    const fits = (h, d) => {
      place(h, d);
      return pts.every((p) => {
        const v = p.clone().project(camera);
        return v.z < 1 && Math.abs(v.x) < 0.97 && Math.abs(v.y) < 0.96;
      });
    };
    let best = { h: 0.4 * top, d: 30 };
    for (let k = 0; k <= 20; k++) {
      const h = top * (0.15 + 0.03 * k);
      let lo = 0.3, hi = best.d;
      if (!fits(h, hi)) continue;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (fits(h, mid)) hi = mid;
        else lo = mid;
      }
      best = { h, d: hi };
    }
    place(best.h, best.d);
    this.camera = camera;

    const controls = new OrbitControls(camera, el);
    controls.target.copy(target);
    controls.enableDamping = true;
    controls.enablePan = false;
    controls.enableZoom = false;
    // stay above the floor and not much steeper than the framing, so the circle fits
    controls.maxPolarAngle = Math.PI / 2 - 0.05;
    controls.minPolarAngle = Math.PI / 2 - (45 * Math.PI) / 180;
    controls.update();
    el.style.touchAction = 'pan-y'; // OrbitControls sets 'none'
    this.controls = controls;

    // Lights: sky/ground fill + one key light with a shadow around the robot.
    scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a86, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.copy(target).add(new THREE.Vector3(2, 4, 2));
    key.target.position.copy(target);
    key.castShadow = true;
    const small = Math.min(window.screen.width, window.screen.height) < 700;
    key.shadow.mapSize.set(small ? 1024 : 2048, small ? 1024 : 2048);
    Object.assign(key.shadow.camera, { left: -2, right: 2, top: 2, bottom: -2, near: 0.5, far: 12 });
    key.shadow.bias = -0.0005;
    key.shadow.normalBias = 0.02;
    scene.add(key, key.target);

    // Floor: a disc around the robot with the page's grid, and the shadow over it.
    // Outside the disc nothing is drawn, so the page shows through.
    const disc = new THREE.CircleGeometry(radius, 96).rotateX(-Math.PI / 2);
    const grid = new THREE.Mesh(
      disc,
      floorMaterial(new THREE.Vector2(center.x, center.z), radius, 1),
    );
    this.floor = grid.material;
    grid.position.set(center.x, 0, center.z);
    grid.renderOrder = 1;
    const shadow = new THREE.Mesh(disc, new THREE.ShadowMaterial({ opacity: 0.45, depthWrite: false }));
    shadow.position.copy(grid.position);
    shadow.receiveShadow = true;
    shadow.renderOrder = 2;
    scene.add(grid, shadow);

    el.replaceChildren(renderer.domElement);
    el.style.backgroundImage = 'none'; // the poster would show through the clear canvas
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    document.addEventListener('visibilitychange', () => this.updateLoop());
    this.ready = true;
    this.updateLoop();
  }

  resize() {
    const w = this.renderer.domElement.clientWidth;
    const h = this.renderer.domElement.clientHeight;
    if (!w || !h) return;
    // how much the page scales the canvas up on screen (see the top of this file)
    const zoom = parseFloat(getComputedStyle(this.el).getPropertyValue('--robot-view-zoom')) || 1;
    // device px per canvas px: at most 2 per screen px and ~2560 across, to stay cheap
    const ratio = Math.min(window.devicePixelRatio * zoom, 2 * zoom, Math.max(1, 2560 / w));
    this.renderer.setPixelRatio(ratio);
    this.floor.uniforms.uPx.value = ratio / zoom;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  // Strike times in (t0, t1], including the wrap at the end of the loop.
  fireStrikes(t0, t1) {
    const i = this.strikes.findIndex((s) => (t1 >= t0 ? s > t0 && s <= t1 : s > t0 || s <= t1));
    if (i < 0) return;
    let detail = null;
    const p = this.strikePoints[i];
    if (p) {
      const v = p.clone().project(this.camera);
      const r = this.renderer.domElement.getBoundingClientRect();
      detail = { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
    }
    this.el.dispatchEvent(new CustomEvent('robot-strike', { bubbles: true, detail }));
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }

  updateLoop() {
    if (!this.ready) return;
    const run = this.visible && this.allowed && !document.hidden;
    if (run && !this.clock.running) {
      this.clock.start();
      this.el.dispatchEvent(new Event('robot-running', { bubbles: true }));
      this.renderer.setAnimationLoop(() => {
        const t0 = this.action ? this.action.time : 0;
        this.mixer.update(Math.min(this.clock.getDelta(), 0.1));
        if (this.action) this.fireStrikes(t0, this.action.time);
        this.controls.update();
        this.render();
      });
    } else if (!run && this.clock.running) {
      this.clock.stop();
      this.renderer.setAnimationLoop(null);
      this.el.dispatchEvent(new Event('robot-stopped', { bubbles: true }));
    }
  }

  setVisible(v) {
    this.visible = v;
    if (v && !this.started) {
      this.started = true;
      this.init().catch((err) => {
        console.error('robot-viewer:', this.el.dataset.src, err);
        showFallback(this.el);
      });
    }
    this.updateLoop();
  }
}

function boot() {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);

  const els = [...document.querySelectorAll('.robot-view[data-src]')];
  for (const el of els) {
    if (el.dataset.poster) el.style.backgroundImage = `url("${el.dataset.poster}")`;
  }
  if (!hasWebGL()) {
    els.forEach(showFallback);
    return;
  }
  const views = new Map(els.map((el) => [el, new RobotView(el)]));
  const io = new IntersectionObserver(
    (entries) => entries.forEach((e) => views.get(e.target).setVisible(e.isIntersecting)),
    { rootMargin: '200px 0px' },
  );
  els.forEach((el) => io.observe(el));
}

boot();
