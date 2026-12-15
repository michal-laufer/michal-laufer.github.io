// robot-viewer.js: plays an animated robot .glb (from tools/mj_to_gltf.py) in place of
// a <video>. No build step: three.js comes from the page's <script type="importmap">.
//
//   <div class="robot-view" data-src="pickaxe.glb" data-poster="pickaxe.jpg"
//        data-fallback="digging.mp4" [data-controlled]></div>
//   <script type="module" src="robot-viewer.js"></script>
//
// - Loads lazily (IntersectionObserver); the poster shows until the first frame.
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
  background: var(--robot-view-bg, #ebebea) center / cover no-repeat; }
.robot-view canvas { display: block; width: 100%; height: 100%; }
.robot-view video { display: block; width: 100%; height: 100%; object-fit: cover; }
`;

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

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
    const bg = new THREE.Color(getComputedStyle(el).backgroundColor || '#ebebea');

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer = renderer;

    const scene = new THREE.Scene();
    scene.background = bg;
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

    // Camera hint written by mj_to_gltf.py (scene extras); else frame the bbox at t=0.
    const ex = robot.userData || {};
    this.strikes = ex.strikes || [];
    this.strikePoints = (ex.strike_points || []).map((p) => new THREE.Vector3(...p));
    let target, eye;
    if (ex.camera_target && ex.camera_position) {
      target = new THREE.Vector3(...ex.camera_target);
      eye = new THREE.Vector3(...ex.camera_position);
    } else {
      const box = new THREE.Box3().setFromObject(robot);
      target = box.getCenter(new THREE.Vector3());
      const r = box.getSize(new THREE.Vector3()).length();
      eye = target.clone().add(new THREE.Vector3(0.8, 0.3, 1.0).multiplyScalar(r));
    }

    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.05, 50);
    camera.position.copy(eye);
    this.camera = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(target);
    controls.enableDamping = true;
    controls.enablePan = false;
    controls.enableZoom = false;
    controls.maxPolarAngle = Math.PI / 2 - 0.05; // stay above the floor
    controls.update();
    renderer.domElement.style.touchAction = 'pan-y'; // OrbitControls sets 'none'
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

    // Floor: shadow only, so the page background shows through.
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(30, 30),
      new THREE.ShadowMaterial({ opacity: 0.22 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(floor);

    el.replaceChildren(renderer.domElement);
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    document.addEventListener('visibilitychange', () => this.updateLoop());
    this.ready = true;
    this.updateLoop();
  }

  resize() {
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    if (!w || !h) return;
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
