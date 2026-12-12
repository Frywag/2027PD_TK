/* 立体视图（Three.js r183，文件在 vendor/ 里，不连外网）。
   matrix3d：格子页的 264 格立体看板——横向 11 个场景、纵深 3 个人群的大格，每个大格里 3 × 3 小柱是风格 S1–S8 和「未看图」；
             柱高 = 款数 / 成交 / 带语言款，柱子下段深色 = 带语言的部分；橙色光柱 = 机会格，细橙框 = 观察格。
   funnel3d：首页的粒子漏斗——一个点是一款商品，从左边进来，砍掉的从漏斗上掉出去，剩下的落到名单。
   浏览器不支持 WebGL2 时 supported() 返回 false，页面照旧用平面视图。系统开了「减弱动态效果」就不摆动、不流动。
   颜色全从 app.css 的变量读，跟着浅色 / 深色主题变。 */
import * as THREE from './vendor/three-0.183.2/three.module.min.js';

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = (p) => 1 - (1 - p) ** 3;
const smooth = (a, b, t) => { const x = clamp((t - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); };
const fract = (x) => x - Math.floor(x);
const WHITE = new THREE.Color(1, 1, 1);
const m4 = new THREE.Matrix4(); const q = new THREE.Quaternion(); const v3 = new THREE.Vector3(); const sc = new THREE.Vector3();

export function supported() {
  try {
    const gl = window.WebGL2RenderingContext && document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return Boolean(gl);
  } catch { return false; }
}

// ---------------------------------------------------------------- 颜色：从 CSS 变量读
let probe = null;
/** 任何 CSS 颜色写法（变量、rgba）→ THREE.Color。先画底色再叠上去，半透明的也能取到实际看到的颜色。 */
function cssColor(host, expr, over = 'var(--surface)') {
  if (!probe) { const c = document.createElement('canvas'); c.width = 1; c.height = 1; probe = c.getContext('2d', { willReadFrequently: true }); }
  const span = el('span'); span.style.display = 'none'; host.append(span);
  const read = (x) => { span.style.color = ''; span.style.color = x; return getComputedStyle(span).color; };
  const base = read(over); const top = read(expr); span.remove();
  probe.globalCompositeOperation = 'copy'; probe.fillStyle = base; probe.fillRect(0, 0, 1, 1);
  probe.globalCompositeOperation = 'source-over'; probe.fillStyle = top; probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  return new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
}
function palette(host) {
  const c = (x) => cssColor(host, x);
  const p = { surface: c('var(--surface)'), text: c('var(--text)'), text2: c('var(--text-2)'), text3: c('var(--text-3)'), accent: c('var(--accent)'), orange: c('var(--orange-solid)'), red: c('var(--red-solid)'), green: c('var(--green-solid)'), purple: c('var(--purple-solid)') };
  const hsl = {}; p.surface.getHSL(hsl);
  p.dark = hsl.l < 0.4;
  p.plate = p.surface.clone().lerp(p.text, p.dark ? 0.08 : 0.02);
  p.socket = p.surface.clone().lerp(p.text, p.dark ? 0.15 : 0.075);
  return p;
}
/** "77 124 138" → THREE.Color（页面上风格色的写法） */
export const rgb = (s) => { const [r, g, b] = String(s).split(/[\s,]+/).map(Number); return new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace); };

// ---------------------------------------------------------------- 几何
function roundedRect(w, d, r) {
  const s = new THREE.Shape(); const x = -w / 2; const y = -d / 2;
  s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + d - r); s.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
  s.lineTo(x + r, y + d); s.quadraticCurveTo(x, y + d, x, y + d - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  return s;
}
/** 圆角方块：底在 y = 0、高 1、占地 1 × 1，竖边是圆角。用缩放摆成柱子、底板。 */
function slab(r) {
  const g = new THREE.ExtrudeGeometry(roundedRect(1, 1, r), { depth: 1, bevelEnabled: false, curveSegments: 5 });
  g.rotateX(-Math.PI / 2);
  return g;
}
/** 方框（机会格、观察格的描边）：外 1 × 1，内空 0.84 */
function frameGeo() {
  const s = roundedRect(1, 1, 0.2);
  s.holes.push(roundedRect(0.84, 0.84, 0.13));
  const g = new THREE.ExtrudeGeometry(s, { depth: 1, bevelEnabled: false, curveSegments: 5 });
  g.rotateX(-Math.PI / 2);
  return g;
}
/** 边缘发亮、中间透的材质（漏斗外壳、机会格光柱）。fade = 按高度往上变淡。 */
function glowMaterial(color, { opacity = 0.5, fade = false, pulse = false } = {}) {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: color.clone() }, uOpacity: { value: opacity }, uTime: { value: 0 } },
    vertexShader: `varying vec3 vN; varying vec3 vV; varying float vY;
      void main(){ vY = position.y; vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform vec3 uColor; uniform float uOpacity; uniform float uTime; varying vec3 vN; varying vec3 vV; varying float vY;
      void main(){
        float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.0);
        float a = uOpacity * (0.12 + 0.88 * rim);
        ${fade ? 'a *= pow(clamp(1.0 - vY, 0.0, 1.0), 1.6);' : ''}
        ${pulse ? 'a *= 0.72 + 0.28 * sin(uTime * 2.2 - vY * 6.0);' : ''}
        gl_FragColor = vec4(uColor, a);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
}

// ---------------------------------------------------------------- 舞台：相机、拖动、标签、提示、按需渲染
class Stage {
  constructor(host, opts = {}) {
    this.host = host;
    this.opts = { fov: 30, shadows: false, zoom: true, pan: true, ...opts };
    host.classList.add('v3d');
    const r = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.setClearColor(0x000000, 0);
    if (this.opts.shadows) { r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap; }
    this.renderer = r;
    this.canvas = r.domElement;
    this.canvas.setAttribute('role', 'img');
    this.labelLayer = el('div', 'v3d-labels');
    this.tip = el('div', 'v3d-tip'); this.tip.hidden = true;
    this.hint = el('div', 'v3d-hint'); this.hint.hidden = true;
    host.replaceChildren(this.canvas, this.labelLayer, this.tip, this.hint);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(this.opts.fov, 1, 0.1, 1000);
    this.view = { theta: 0, phi: 1, radius: 30, target: new THREE.Vector3() };
    this.goal = { theta: 0, phi: 1, radius: 30, target: new THREE.Vector3() };
    this.home = null;
    this.limits = { phiMin: 0.3, phiMax: 1.4, thetaMin: -1.3, thetaMax: 1.3, rMin: 6, rMax: 300, box: null };
    this.labels = [];
    this.frameFns = new Set();
    this.sway = 0;
    this.touched = false;          // 动过视角以后不再自动摆动
    this.motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.visible = true; this.raf = 0; this.last = 0; this.t0 = performance.now();
    this.pal = palette(host);
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(host);
    this.io = new IntersectionObserver((es) => { this.visible = es.some((e) => e.isIntersecting); if (this.visible) this.invalidate(); }); this.io.observe(host);
    this.onVis = () => { if (!document.hidden) this.invalidate(); };
    document.addEventListener('visibilitychange', this.onVis);
    this.mq = matchMedia('(prefers-color-scheme: dark)');
    this.onScheme = () => { this.pal = palette(host); this.onTheme?.(); this.invalidate(); };
    this.mq.addEventListener('change', this.onScheme);
    this.mo = new MutationObserver(this.onScheme); this.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.bindPointer();
    this.resize();
  }

  now() { return (performance.now() - this.t0) / 1000; }

  resize() {
    const w = Math.max(1, this.host.clientWidth);
    const vertical = w < 560;                       // 窄屏（手机）竖着排，页面按 .v3d.vertical 把舞台加高
    if (vertical !== this.vertical) { this.vertical = vertical; this.host.classList.toggle('vertical', vertical); }
    const h = Math.max(1, this.host.clientHeight);
    if (this.size && this.size.w === w && this.size.h === h) return;
    this.size = { w, h };
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    this.onResize?.(w, h);
    if (this.home && !this.touched) this.goHome(true);
    this.invalidate();
  }

  place(v, target = this.camera) {
    const s = Math.sin(v.phi);
    target.position.set(v.target.x + v.radius * s * Math.sin(v.theta), v.target.y + v.radius * Math.cos(v.phi), v.target.z + v.radius * s * Math.cos(v.theta));
    target.lookAt(v.target);
    target.updateMatrixWorld();
  }

  /** 让 box 的 8 个角都落在画面里（留边 margin）的最近距离 */
  fitRadius(box, { theta, phi, target }, margin = 0.88) {
    const corners = [];
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z));
    const cam = this.camera.clone();
    const p = new THREE.Vector3();
    let lo = 1; let hi = 600;
    for (let i = 0; i < 26; i += 1) {
      const radius = (lo + hi) / 2;
      this.place({ theta, phi, target, radius }, cam);
      const ok = corners.every((c) => { p.copy(c).project(cam); return p.z < 1 && Math.abs(p.x) <= margin && Math.abs(p.y) <= margin; });
      if (ok) hi = radius; else lo = radius;
    }
    return hi;
  }

  /** 设复位视角：theta / phi / target 固定，距离按 box 算（窗口变了会重算）。用户转过视角就不跳回去。 */
  setHome(home) { const first = !this.home; this.home = home; if (first || !this.touched) this.goHome(true); }
  goHome(instant = false) {
    const h = this.home; if (!h) return;
    const pose = h.pose;
    const radius = this.fitRadius(h.box, pose, h.margin);
    this.limits.rMin = radius * 0.28; this.limits.rMax = radius * 1.8;
    Object.assign(this.goal, { theta: pose.theta, phi: pose.phi, radius }); this.goal.target.copy(pose.target);
    this.homePose = { ...pose, radius };
    if (instant) { Object.assign(this.view, { theta: pose.theta, phi: pose.phi, radius }); this.view.target.copy(pose.target); }
    this.invalidate();
  }
  resetView() { this.touched = false; this.goHome(false); }

  rotate(dx, dy) {
    const L = this.limits;
    this.goal.theta = clamp(this.goal.theta - dx * 0.0055, L.thetaMin, L.thetaMax);
    this.goal.phi = clamp(this.goal.phi - dy * 0.0045, L.phiMin, L.phiMax);
  }
  pan(dx, dy) {
    const g = this.goal; const s = g.radius * 0.0017;
    const right = new THREE.Vector3(Math.cos(g.theta), 0, -Math.sin(g.theta));
    const fwd = new THREE.Vector3(Math.sin(g.theta), 0, Math.cos(g.theta));
    g.target.addScaledVector(right, -dx * s).addScaledVector(fwd, -dy * s);
    if (this.limits.box) this.limits.box.clampPoint(g.target, g.target);
  }
  zoom(f) { this.goal.radius = clamp(this.goal.radius * f, this.limits.rMin, this.limits.rMax); }

  flashHint(text) {
    this.hint.textContent = text; this.hint.hidden = false;
    clearTimeout(this.hintTimer); this.hintTimer = setTimeout(() => { this.hint.hidden = true; }, 1400);
  }

  bindPointer() {
    const c = this.canvas; const pts = new Map(); let drag = null; let hoverEvt = null;
    const pinchDist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture?.(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (!drag) drag = { moved: 0, pan: e.button === 2 || e.shiftKey };
      if (pts.size === 2) drag.pinch = pinchDist();
      c.classList.add('drag');
    });
    c.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) {
        if (e.pointerType === 'mouse' && this.onHover) { const first = !hoverEvt; hoverEvt = e; if (first) requestAnimationFrame(() => { const ev = hoverEvt; hoverEvt = null; this.onHover(ev); }); }
        return;
      }
      const prev = pts.get(e.pointerId); const dx = e.clientX - prev.x; const dy = e.clientY - prev.y;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      drag.moved += Math.abs(dx) + Math.abs(dy);
      if (drag.moved < 4) return;
      this.touched = true;
      if (pts.size >= 2) {
        const d = pinchDist();
        if (this.opts.zoom && drag.pinch) this.zoom(drag.pinch / d);
        drag.pinch = d;
        if (this.opts.pan) this.pan(dx / 2, dy / 2);
      } else if (drag.pan && this.opts.pan) this.pan(dx, dy);
      else this.rotate(dx, dy);
      this.hideTip();
      this.invalidate();
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pts.size) return;
      c.classList.remove('drag');
      if (drag && drag.moved < 6 && e.type === 'pointerup') this.onClick?.(e);
      drag = null;
    };
    c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => { if (!pts.size) { this.hideTip(); this.onLeave?.(); } });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('dblclick', () => this.resetView());
    c.addEventListener('wheel', (e) => {
      if (!this.opts.zoom) return;
      if (!(e.ctrlKey || e.metaKey)) { this.flashHint('按住 ⌘ 或 Ctrl 再滚动缩放（触控板直接双指捏合）'); return; }
      e.preventDefault();
      this.touched = true;
      this.zoom(Math.exp(clamp(e.deltaY, -60, 60) * 0.006));
      this.invalidate();
    }, { passive: false });
  }

  pick(e, objects) {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster(); ray.setFromCamera(ndc, this.camera);
    return ray.intersectObjects(objects.filter(Boolean), false)[0] || null;
  }

  showTip(node, e) {
    if (!node) { this.hideTip(); return; }
    this.tip.replaceChildren(node); this.tip.hidden = false;
    const rect = this.host.getBoundingClientRect();
    const tw = this.tip.offsetWidth; const th = this.tip.offsetHeight;
    let x = e.clientX - rect.left + 16; let y = e.clientY - rect.top + 16;
    if (x + tw > rect.width - 8) x = e.clientX - rect.left - tw - 16;
    if (y + th > rect.height - 8) y = e.clientY - rect.top - th - 12;
    this.tip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
  }
  hideTip() { this.tip.hidden = true; }

  /** parent：标签跟着这个物体转（漏斗竖排时整组转了 90°） */
  addLabel(node, pos, anchor = 'translate(-50%, -50%)', parent = null) {
    const L = { el: node, pos: pos.clone(), anchor, parent };
    this.labelLayer.append(node); this.labels.push(L);
    return L;
  }
  clearLabels() { this.labels = []; this.labelLayer.replaceChildren(); }
  /** 每帧把 3D 位置投到屏幕上。avoid 的标签（锚点在底边中间）互相挡住时，靠后的往上挪，叠成一摞。 */
  placeLabels() {
    const v = new THREE.Vector3(); const { w, h } = this.size;
    const stack = [];
    for (const L of this.labels) {
      v.copy(L.pos);
      if (L.parent) v.applyMatrix4(L.parent.matrixWorld);
      v.project(this.camera);
      const off = v.z > 1 || L.hidden;
      L.el.style.visibility = off ? 'hidden' : '';
      if (off) continue;
      const x = (v.x * 0.5 + 0.5) * w; const y = (-v.y * 0.5 + 0.5) * h;
      if (L.avoid) { L.size ||= [L.el.offsetWidth, L.el.offsetHeight]; stack.push({ L, x, y }); continue; }
      L.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) ${L.anchor}`;
    }
    const placed = [];
    for (const s of stack.sort((a, b) => b.y - a.y)) {
      const [lw, lh] = s.L.size;
      let { y } = s;
      for (let moved = true, guard = 0; moved && guard < 20; guard += 1) {
        moved = false;
        for (const p of placed) {
          if (Math.abs(p.x - s.x) < (p.w + lw) / 2 + 4 && y > p.y - p.h - 3 && y - lh < p.y + 3) { y = p.y - p.h - 4; moved = true; }
        }
      }
      placed.push({ x: s.x, y, w: lw, h: lh });
      s.L.el.style.transform = `translate3d(${s.x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`;
    }
  }

  stepView(dt) {
    const k = 1 - 0.0006 ** dt;
    let moving = false;
    for (const key of ['theta', 'phi', 'radius']) {
      const d = this.goal[key] - this.view[key];
      if (Math.abs(d) > 1e-4 * (key === 'radius' ? this.view.radius : 1)) { this.view[key] += d * k; moving = true; } else this.view[key] = this.goal[key];
    }
    const dv = this.goal.target.clone().sub(this.view.target);
    if (dv.lengthSq() > 1e-6) { this.view.target.addScaledVector(dv, k); moving = true; } else this.view.target.copy(this.goal.target);
    return moving;
  }

  invalidate() {
    if (this.raf || !this.visible || document.hidden || this.disposed) return;
    this.raf = requestAnimationFrame((t) => this.frame(t));
  }
  frame(now) {
    this.raf = 0;
    if (!this.visible || document.hidden || this.disposed) { this.last = 0; return; }
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    const t = (now - this.t0) / 1000;
    let busy = false;
    if (this.sway && this.motion && !this.touched && this.homePose) { this.goal.theta = this.homePose.theta + this.sway * Math.sin(t * 0.17); busy = true; }
    busy = this.stepView(dt) || busy;
    for (const fn of this.frameFns) busy = fn(dt, t) || busy;
    this.place(this.view);
    this.renderer.render(this.scene, this.camera);
    this.placeLabels();
    if (busy) this.raf = requestAnimationFrame((x) => this.frame(x));
    else this.last = 0;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect(); this.io.disconnect(); this.mo.disconnect();
    document.removeEventListener('visibilitychange', this.onVis);
    this.mq.removeEventListener('change', this.onScheme);
    this.scene.traverse((o) => { o.geometry?.dispose?.(); [].concat(o.material || []).forEach((m) => m.dispose()); });
    this.renderer.dispose();
    this.host.replaceChildren();
  }
}

/** 释放一个组里的几何体和材质（共享的几何体除外） */
function disposeGroup(group, keep = new Set()) {
  group.traverse((o) => {
    if (o.geometry && !keep.has(o.geometry)) o.geometry.dispose();
    [].concat(o.material || []).forEach((m) => m.dispose());
  });
  group.clear();
}

// ================================================================ 264 格立体看板
const TILE = 0.82;            // 小方块边长
const TG = 0.14;              // 小方块间距
const PAD = 0.24;             // 大格内边距
const PLATE = 3 * TILE + 2 * TG + 2 * PAD;
const PG = 0.72;              // 大格间距
const STEP = PLATE + PG;
const PH = 0.14;              // 底板厚
const SOCK = 0.035;           // 小方块座厚
const BASE = PH + SOCK;       // 柱子从这里起
const BAR = TILE * 0.76;      // 柱子边长
const MAXH = 4.6;             // 最高的柱子
const BEAM = 2.6;             // 机会格光柱高

/**
 * host：放画布的元素。onPick(cell3)：点了某个柱子；tip(cell3, cell) → 提示框内容（DOM 节点）。
 * 返回 { update(input), reset(), dispose() }；input = { cells, crowds, scenes, codes, colors, unjudged, metric, focus, sceneLabel, crowdLabel }。
 */
export function matrix3d(host, { onPick, tip } = {}) {
  const st = new Stage(host, { fov: 30, shadows: true });
  st.canvas.setAttribute('aria-label', '264 格立体看板：横向场景、纵深人群，柱高是格里的款数');
  st.sway = 0.13;
  const hemi = new THREE.HemisphereLight(0xffffff, 0x8c919b, 1.5);
  const sun = new THREE.DirectionalLight(0xffffff, 2.1);
  sun.position.set(-16, 34, 24);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -34, right: 34, top: 26, bottom: -26, near: 1, far: 120 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.03; sun.shadow.radius = 4;
  const floorMat = new THREE.ShadowMaterial({ opacity: 0.12 });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), floorMat);
  floor.receiveShadow = true; floor.position.y = -0.002;
  const G = { plate: slab(0.09), bar: slab(0.15), frame: frameGeo(), beam: new THREE.CylinderGeometry(1, 1, 1, 40, 1, true).translate(0, 0.5, 0), box: new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0) };
  const keep = new Set(Object.values(G));
  const outline = new THREE.LineSegments(new THREE.EdgesGeometry(G.box), new THREE.LineBasicMaterial({ transparent: true, opacity: 0.8 }));
  outline.visible = false;
  const board = new THREE.Group();
  st.scene.add(hemi, sun, floor, outline, board);

  let input = null;
  let S = null;

  function heights(metric) {
    const vals = S.bars.map(({ c }) => (metric === 'gmv' ? [c.K || 0, c.I || 0] : metric === 'lang' ? [c.H || 0, c.H || 0] : [c.H || 0, c.G || 0]));
    const max = Math.max(1, ...vals.map((x) => x[1]));
    return vals.map(([lo, tot]) => { const hh = tot ? Math.max(0.07, (tot / max) * MAXH) : 0; return [tot ? (hh * lo) / tot : 0, hh]; });
  }

  function writeBars() {
    S.bars.forEach((b, n) => {
      const lo = S.lo[n]; const up = Math.max(0, S.tot[n] - lo);
      v3.set(b.x, BASE, b.z); sc.set(lo > 1e-3 ? BAR : 0, lo > 1e-3 ? lo : 0, lo > 1e-3 ? BAR : 0);
      S.lower.setMatrixAt(n, m4.compose(v3, q, sc));
      v3.set(b.x, BASE + lo, b.z); sc.set(up > 1e-3 ? BAR : 0, up > 1e-3 ? up : 0, up > 1e-3 ? BAR : 0);
      S.upper.setMatrixAt(n, m4.compose(v3, q, sc));
    });
    S.lower.instanceMatrix.needsUpdate = true; S.upper.instanceMatrix.needsUpdate = true;
    for (const mk of S.marks) {
      const top = BASE + S.tot[mk.n];
      if (mk.beam) mk.beam.position.y = top;
      if (mk.label) mk.label.pos.y = top + (mk.beam ? BEAM * 0.72 : 0.5);
    }
  }

  function paint() {
    const pal = st.pal;
    S.bars.forEach((b, n) => {
      const lo = b.color.clone(); const up = b.color.clone().lerp(WHITE, pal.dark ? 0.32 : 0.5);
      if (input.focus && !(b.c.opportunity || b.c.watch)) { lo.lerp(pal.socket, 0.8); up.lerp(pal.socket, 0.8); }
      S.lower.setColorAt(n, lo); S.upper.setColorAt(n, up);
    });
    if (S.bars.length) { S.lower.instanceColor.needsUpdate = true; S.upper.instanceColor.needsUpdate = true; }
    for (const mk of S.marks) if (mk.label) mk.label.hidden = false;
  }

  /** 搭场景。animate = 柱子从地面长出来（第一次、换数据时）；换主题时不重长。 */
  function build(animate) {
    const keepHeights = S && !animate ? { lo: S.lo, tot: S.tot, keys: S.bars.map((b) => b.key) } : null;
    disposeGroup(board, keep);
    st.clearLabels();
    outline.visible = false;
    const pal = st.pal;
    const { cells, crowds, scenes, codes, colors, unjudged } = input;
    const byCell = new Map(cells.map((c) => [c.cell, c]));
    const nS = scenes.length; const nC = crowds.length;
    const W = nS * STEP - PG; const D = nC * STEP - PG;
    const px = (i) => (i - (nS - 1) / 2) * STEP;
    const pz = (j) => ((nC - 1) / 2 - j) * STEP;     // 第一个人群（标准码）在最前
    const off = (k) => [((k % 3) - 1) * (TILE + TG), (Math.floor(k / 3) - 1) * (TILE + TG)];
    floorMat.opacity = pal.dark ? 0.4 : 0.11;
    outline.material.color.copy(pal.text);
    hemi.intensity = pal.dark ? 1.15 : 1.5;

    const plates = new THREE.InstancedMesh(G.plate, new THREE.MeshStandardMaterial({ color: pal.plate, roughness: 0.92, metalness: 0 }), nS * nC);
    const sockets = new THREE.InstancedMesh(G.plate, new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0 }), nS * nC * codes.length);
    plates.receiveShadow = true; sockets.receiveShadow = true;
    const sockInfo = [];
    const bars = [];
    let pn = 0;
    for (let i = 0; i < nS; i += 1) {
      for (let j = 0; j < nC; j += 1) {
        plates.setMatrixAt(pn, m4.compose(v3.set(px(i), 0, pz(j)), q, sc.set(PLATE, PH, PLATE))); pn += 1;
        codes.forEach((code, k) => {
          const [dx, dz] = off(k); const x = px(i) + dx; const z = pz(j) + dz;
          const key = `${crowds[j]}|${scenes[i]}|${code}`;
          const c = byCell.get(key);
          const n = sockInfo.length;
          sockets.setMatrixAt(n, m4.compose(v3.set(x, PH, z), q, sc.set(TILE, SOCK, TILE)));
          sockets.setColorAt(n, code === unjudged ? pal.socket.clone().lerp(pal.plate, 0.55) : pal.socket);
          sockInfo.push({ key, c, x, z });
          if (c && c.G) bars.push({ key, c, x, z, color: code === unjudged ? pal.text3.clone().lerp(pal.plate, 0.35) : rgb(colors[code] || '128 128 128') });
        });
      }
    }
    sockets.instanceColor.needsUpdate = true;
    const mat = () => new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.02 });
    const lower = new THREE.InstancedMesh(G.bar, mat(), Math.max(1, bars.length));
    const upper = new THREE.InstancedMesh(G.bar, mat(), Math.max(1, bars.length));
    lower.count = bars.length; upper.count = bars.length;
    for (const m of [lower, upper]) { m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; }
    board.add(plates, sockets, lower, upper);

    // 机会格：橙框 + 光柱 + 小旗；观察格：细框
    const S0 = {};
    const marks = [];
    bars.forEach((b, n) => {
      if (!b.c.opportunity && !b.c.watch) return;
      const frame = new THREE.Mesh(G.frame, new THREE.MeshBasicMaterial({ color: pal.orange, transparent: true, opacity: b.c.opportunity ? 1 : 0.6 }));
      frame.scale.set(TILE * (b.c.opportunity ? 1.06 : 1.0), 0.02, TILE * (b.c.opportunity ? 1.06 : 1.0));
      frame.position.set(b.x, BASE, b.z);
      board.add(frame);
      const mk = { n, frame };
      if (b.c.opportunity) {
        mk.beam = new THREE.Mesh(G.beam, glowMaterial(pal.orange, { opacity: pal.dark ? 0.55 : 0.7, fade: true, pulse: st.motion }));
        mk.beam.scale.set(BAR * 0.66, BEAM, BAR * 0.66);
        mk.beam.position.set(b.x, BASE, b.z);
        mk.beam.renderOrder = 2;
        board.add(mk.beam);
        mk.label = st.addLabel(el('span', 'v3d-flag', input.flag ? input.flag(b.c) : '机会格'), new THREE.Vector3(b.x, BASE + 1, b.z), 'translate(-50%, -100%)');
        mk.label.avoid = true;
      }
      marks.push(mk);
    });

    // 场景名（前沿）、人群名（左沿）
    const V = st.vertical; S0.vertical = V;
    scenes.forEach((s, i) => st.addLabel(el('span', 'v3d-scene', input.sceneLabel ? input.sceneLabel(s) : s), new THREE.Vector3(px(i), 0, pz(0) + PLATE / 2 + (V ? 0.4 : 0.55)), V ? 'translate(0, -50%)' : 'translate(-50%, 0)'));
    crowds.forEach((c, j) => {
      const node = el('span', 'v3d-crowd');
      const [name, sub] = input.crowdLabel ? input.crowdLabel(c) : [c, ''];
      node.append(el('b', '', name)); if (sub) node.append(el('small', '', sub));
      st.addLabel(node, new THREE.Vector3(px(0) - PLATE / 2 - (V ? 0.4 : 0.5), 0, pz(j)), V ? 'translate(-50%, 0)' : 'translate(-100%, -50%)');
    });

    S = { ...S0, bars, lower, upper, sockets, sockInfo, marks, lo: new Float32Array(bars.length), tot: new Float32Array(bars.length), anim: null, W, D };
    const hs = heights(input.metric);
    if (keepHeights) {
      const idx = new Map(keepHeights.keys.map((k, n) => [k, n]));
      bars.forEach((b, n) => { const o = idx.get(b.key); if (o != null) { S.lo[n] = keepHeights.lo[o]; S.tot[n] = keepHeights.tot[o]; } });
    }
    animateTo(hs, animate);
    paint();
    writeBars();

    // 视角：宽屏从正前方偏左看过去；窄屏斜着看，板子顺着对角线铺开
    // 宽屏从正前方偏左看过去；竖排从板子左侧看，场景从下往上排，场景名在右边
    const box = V
      ? new THREE.Box3(new THREE.Vector3(-W / 2 - 1.4, 0, -D / 2), new THREE.Vector3(W / 2, MAXH * 0.5, D / 2 + 3.4))
      : new THREE.Box3(new THREE.Vector3(-W / 2 - 1.6, 0, -D / 2), new THREE.Vector3(W / 2, MAXH * 0.8, D / 2 + 1.2));
    st.limits.box = new THREE.Box3(new THREE.Vector3(-W / 2, 0, -D / 2), new THREE.Vector3(W / 2, 2, D / 2));
    const pose = V ? { theta: -Math.PI / 2 + 0.08, phi: 0.8, target: new THREE.Vector3(0, 0.4, 1.4) } : { theta: -0.3, phi: 0.95, target: new THREE.Vector3(-0.6, 0.6, 0.6) };
    st.setHome({ box, margin: V ? 0.94 : 0.9, pose });
  }

  function animateTo(hs, grow) {
    const n = S.bars.length;
    const a = { start: st.now(), dur: grow ? 0.9 : 0.6, fromLo: Float32Array.from(S.lo), fromTot: Float32Array.from(S.tot), toLo: new Float32Array(n), toTot: new Float32Array(n), delay: new Float32Array(n) };
    hs.forEach(([lo, tot], k) => { a.toLo[k] = lo; a.toTot[k] = tot; a.delay[k] = grow ? ((S.bars[k].x + S.W / 2) / S.W) * 0.7 + Math.random() * 0.08 : 0; });
    if (!st.motion) { S.lo.set(a.toLo); S.tot.set(a.toTot); S.anim = null; return; }
    S.anim = a;
  }

  st.frameFns.add((dt, t) => {
    if (!S) return false;
    let busy = false;
    if (S.anim) {
      const a = S.anim; const el2 = st.now() - a.start; let done = true;
      for (let k = 0; k < S.bars.length; k += 1) {
        const p = clamp((el2 - a.delay[k]) / a.dur, 0, 1); if (p < 1) done = false;
        const e = ease(p);
        S.lo[k] = a.fromLo[k] + (a.toLo[k] - a.fromLo[k]) * e;
        S.tot[k] = a.fromTot[k] + (a.toTot[k] - a.fromTot[k]) * e;
      }
      writeBars();
      if (done) { S.anim = null; S.lower.computeBoundingSphere(); S.upper.computeBoundingSphere(); } else busy = true;
    }
    for (const mk of S.marks) if (mk.beam) { mk.beam.material.uniforms.uTime.value = t; if (st.motion) busy = true; }
    return busy;
  });

  const hitAt = (e) => {
    if (!S) return null;
    const hit = st.pick(e, [S.lower, S.upper, S.sockets]);
    if (!hit || hit.instanceId == null) return null;
    if (hit.object === S.sockets) { const s = S.sockInfo[hit.instanceId]; return { key: s.key, c: s.c || null, x: s.x, z: s.z, h: 0 }; }
    const n = hit.instanceId; const b = S.bars[n];
    return { key: b.key, c: b.c, x: b.x, z: b.z, h: S.tot[n] };
  };
  st.onHover = (e) => {
    const info = hitAt(e);
    if (!info) { outline.visible = false; st.hideTip(); st.canvas.style.cursor = ''; st.invalidate(); return; }
    outline.visible = true;
    outline.scale.set(BAR + 0.1, info.h + 0.08, BAR + 0.1);
    outline.position.set(info.x, BASE - 0.02, info.z);
    st.showTip(tip?.(info.key, info.c), e);
    st.canvas.style.cursor = info.c?.G ? 'pointer' : '';
    st.invalidate();
  };
  st.onLeave = () => { outline.visible = false; st.canvas.style.cursor = ''; st.invalidate(); };
  st.onClick = (e) => { const info = hitAt(e); if (info?.c?.G) onPick?.(info.key); };
  st.onTheme = () => { if (input) build(false); };
  st.onResize = () => { if (input && S && S.vertical !== st.vertical) build(false); };

  return {
    update(next) {
      const prev = input;
      input = { ...next };
      const sameData = prev && prev.cells === next.cells && prev.scenes.join() === next.scenes.join() && prev.crowds.join() === next.crowds.join();
      if (!sameData) { build(!prev || prev.cells !== next.cells); st.invalidate(); return; }
      if (prev.metric !== next.metric) animateTo(heights(next.metric), false);
      if (prev.focus !== next.focus) paint();
      writeBars();
      st.invalidate();
    },
    reset() { st.resetView(); },
    dispose() { st.dispose(); },
  };
}

// ================================================================ 粒子漏斗
const SPAN = 3.4;       // 站与站的距离
const RMAX = 2.0;
const RMIN = 0.2;
const MAXP = 1600;      // 最多画多少个点（款更多时一个点代表几款）

/**
 * stages：[{ n, label, sub?, cut?: { n, label, detail?, tone: 'red'|'orange'|'grey' } }]，cut = 和上一站比少掉的那部分；
 * finals：[{ n, tone: 'green'|'purple', label }]，名单按位置拆开（正式 / 探索）。
 */
export function funnel3d(host) {
  const st = new Stage(host, { fov: 26, zoom: false, pan: false });
  st.canvas.setAttribute('aria-label', '粒子漏斗：一个点是一款商品，砍掉的从漏斗上掉出去，剩下的进名单');
  st.sway = 0.11;
  Object.assign(st.limits, { phiMin: 0.75, phiMax: 1.75, thetaMin: -1.05, thetaMax: 1.05 });
  const hemi = new THREE.HemisphereLight(0xffffff, 0x80858f, 1.6);
  const sun = new THREE.DirectionalLight(0xffffff, 1.8); sun.position.set(-6, 12, 10);
  const group = new THREE.Group();
  st.scene.add(hemi, sun, group);
  const pointsMat = new THREE.ShaderMaterial({
    uniforms: { uScale: { value: 300 } },
    vertexShader: `attribute vec3 pcolor; attribute float palpha; attribute float psize; uniform float uScale; varying vec3 vC; varying float vA;
      void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; gl_PointSize = psize * uScale / -mv.z; vC = pcolor; vA = palpha; }`,
    fragmentShader: `varying vec3 vC; varying float vA;
      void main(){ float d = length(gl_PointCoord - 0.5); if (d > 0.5) discard; gl_FragColor = vec4(vC, vA * smoothstep(0.5, 0.22, d));
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false,
  });
  let input = null;
  let F = null;
  st.onResize = (w, h) => {
    pointsMat.uniforms.uScale.value = (h * st.renderer.getPixelRatio() * 0.5) / Math.tan(THREE.MathUtils.degToRad(st.camera.fov) / 2);
    if (input && F && F.vertical !== st.vertical) build();
  };
  st.onResize(st.size.w, st.size.h);

  function build() {
    disposeGroup(group, new Set([pointsMat]));
    st.clearLabels();
    const pal = st.pal;
    const V = st.vertical;
    group.rotation.z = V ? -Math.PI / 2 : 0;
    group.updateMatrixWorld(true);
    const { stages, finals = [] } = input;
    const last = stages.length - 1;
    const total = Math.max(1, stages[0].n);
    const xs = stages.map((_, i) => (i - last / 2) * SPAN);
    const r = stages.map((s) => RMIN + (RMAX - RMIN) * Math.sqrt(clamp(s.n / total, 0, 1)));
    const X0 = xs[0] - 2.4; const XE = xs[last] + 1.3;
    const R = (x) => {
      if (x <= xs[0]) return r[0] * (1 + 0.42 * smooth(0, 1, (xs[0] - x) / 2.0));
      for (let i = 1; i <= last; i += 1) if (x <= xs[i]) return r[i - 1] + (r[i] - r[i - 1]) * smooth(0.3, 0.92, (x - xs[i - 1]) / SPAN);
      return r[last];
    };
    const toneColor = (t) => ({ red: pal.red, orange: pal.orange, green: pal.green, purple: pal.purple }[t] || pal.text3);
    const flow = pal.accent.clone().lerp(WHITE, pal.dark ? 0.15 : 0.05);

    // 外壳：发光的旋转面
    const prof = [];
    for (let x = X0 + 0.4; x <= xs[last] + 0.9; x += 0.05) prof.push(new THREE.Vector2(R(x), x));
    const shell = new THREE.Mesh(new THREE.LatheGeometry(prof, 96).rotateZ(-Math.PI / 2), glowMaterial(pal.accent, { opacity: pal.dark ? 0.32 : 0.26 }));
    shell.renderOrder = 1;
    group.add(shell);
    // 纵向细线
    for (let k = 0; k < 18; k += 1) {
      const a = (k / 18) * Math.PI * 2; const pts = [];
      for (let x = X0 + 0.4; x <= xs[last] + 0.9; x += 0.12) pts.push(new THREE.Vector3(x, R(x) * Math.cos(a), R(x) * Math.sin(a)));
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, opacity: pal.dark ? 0.16 : 0.12 })));
    }
    // 每一站一个环 + 引线 + 数字
    let cutRow = 0;
    stages.forEach((s, i) => {
      const tone = i === last ? 'green' : s.cut?.tone === 'red' || s.cut?.tone === 'orange' ? s.cut.tone : null;
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r[i], i === 0 || tone ? 0.03 : 0.018, 10, 128).rotateY(Math.PI / 2), new THREE.MeshBasicMaterial({ color: tone ? toneColor(tone) : pal.accent, transparent: true, opacity: tone ? 0.95 : 0.6 }));
      ring.position.x = xs[i];
      group.add(ring);
      const top = RMAX + 0.55;
      if (!V) group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(xs[i], r[i] + 0.06, 0), new THREE.Vector3(xs[i], top, 0)]), new THREE.LineBasicMaterial({ color: pal.text3, transparent: true, opacity: 0.35 })));
      const node = el('span', `v3d-stat${i === last ? ' last' : ''}`);
      node.append(el('b', '', s.n.toLocaleString('en-US')), el('small', '', s.label));
      if (s.sub) node.append(el('em', '', s.sub));
      if (V) st.addLabel(node, new THREE.Vector3(xs[i], r[i] + 0.35, 0), 'translate(0, -50%)', group);
      else st.addLabel(node, new THREE.Vector3(xs[i], top + 0.1, 0), 'translate(-50%, -100%)', group);
      if (i && s.cut?.n > 0) {
        const row = cutRow; cutRow = 1 - cutRow;       // 上下错开两行，挨得近也不叠
        const cut = el('span', `v3d-cut t-${s.cut.tone || 'grey'}`);
        cut.append(el('b', '', `${s.cut.tone === 'red' || s.cut.tone === 'orange' ? '✂ ' : ''}−${s.cut.n.toLocaleString('en-US')}`), el('span', '', ` ${s.cut.label}`));
        if (s.cut.detail) cut.append(el('small', '', s.cut.detail));
        if (V) st.addLabel(cut, new THREE.Vector3(xs[i - 1] + SPAN * 0.62, -R(xs[i - 1] + SPAN * 0.62) - 0.45, 0), 'translate(-100%, -50%)', group);
        else st.addLabel(cut, new THREE.Vector3(xs[i - 1] + SPAN * 0.62, -RMAX - 0.4 - row * 1.05, 0), 'translate(-50%, 0)', group);
      }
    });

    // 名单：落在出口外的一盘小球
    const fin = finals.filter((f) => f.n > 0);
    const nFin = fin.reduce((a, f) => a + f.n, 0);
    const pad = new THREE.Group(); pad.position.x = XE + 0.55;
    if (nFin) {
      const shown = Math.min(nFin, 80);
      const balls = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 18, 14), new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.05 }), shown);
      const rad = Math.min(0.17, 0.85 / Math.sqrt(shown));
      let k = 0;
      for (const f of fin) {
        const col = toneColor(f.tone);
        for (let n = 0; n < Math.round((f.n / nFin) * shown) && k < shown; n += 1, k += 1) {
          const rr = rad * 2.1 * Math.sqrt(k + 0.5); const a = k * 2.39996;
          balls.setMatrixAt(k, m4.compose(v3.set(0, rr * Math.cos(a), rr * Math.sin(a)), q, sc.setScalar(rad)));
          balls.setColorAt(k, col);
        }
      }
      balls.count = k;
      if (balls.instanceColor) balls.instanceColor.needsUpdate = true;
      pad.add(balls);
    }
    group.add(pad);

    // 粒子
    const scale = Math.max(1, total / MAXP);
    const N = Math.max(1, Math.round(total / scale));
    const m = stages.map((s) => Math.min(N, Math.round(s.n / scale)));
    if (stages[last].n > 0) m[last] = Math.max(1, m[last]);
    for (let i = 1; i <= last; i += 1) m[i] = Math.min(m[i], m[i - 1]);
    const finCut = fin.length ? Math.round(((fin[0].n) / Math.max(1, nFin)) * m[last]) : 0;
    const P = {
      fate: new Uint8Array(N), th: new Float32Array(N), rho: new Float32Array(N), ph: new Float32Array(N), sp: new Float32Array(N), jit: new Float32Array(N),
      tone: [], pos: new Float32Array(N * 3), col: new Float32Array(N * 3), alpha: new Float32Array(N), size: new Float32Array(N),
    };
    for (let i = 0; i < N; i += 1) {
      let f = 0; while (f < last && i < m[f + 1]) f += 1;
      P.fate[i] = f;
      P.tone[i] = f < last ? toneColor(stages[f + 1].cut?.tone) : toneColor(fin[i < finCut ? 0 : 1]?.tone || fin[0]?.tone || 'green');
      P.th[i] = Math.random() * Math.PI * 2; P.rho[i] = Math.sqrt(Math.random()) * 0.88; P.ph[i] = Math.random(); P.sp[i] = 0.94 + Math.random() * 0.12; P.jit[i] = (Math.random() - 0.5) * 0.5;
      P.size[i] = f === last ? 0.24 : 0.15;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(P.pos, 3));
    geo.setAttribute('pcolor', new THREE.BufferAttribute(P.col, 3));
    geo.setAttribute('palpha', new THREE.BufferAttribute(P.alpha, 1));
    geo.setAttribute('psize', new THREE.BufferAttribute(P.size, 1));
    const points = new THREE.Points(geo, pointsMat);
    points.frustumCulled = false; points.renderOrder = 3;
    group.add(points);

    F = { P, N, xs, last, X0, XE, R, flow, geo, pad, vertical: V, tones: stages.map((s) => s.cut?.tone || 'grey') };
    tick(st.motion ? st.now() : 4.2);

    // 竖排：漏斗占中间，左右各留出放字的地方
    const box = V
      ? new THREE.Box3(new THREE.Vector3(X0 + 0.1, -RMAX - 2.9, -RMAX * 1.4), new THREE.Vector3(XE + 0.9, RMAX + 2.9, RMAX * 1.4)).applyMatrix4(new THREE.Matrix4().makeRotationZ(-Math.PI / 2))
      : new THREE.Box3(new THREE.Vector3(X0 + 0.3, -RMAX - 2.3, -RMAX * 0.6), new THREE.Vector3(XE + 1.0, RMAX + 1.45, RMAX * 0.6));
    const pose = V ? { theta: 0.22, phi: 1.36, target: new THREE.Vector3(0, -0.4, 0) } : { theta: -0.2, phi: 1.36, target: new THREE.Vector3(0.5, -0.3, 0) };
    st.setHome({ box, margin: 0.97, pose });
  }

  const tmp = new THREE.Color();
  /** 每一帧算一遍所有点的位置：沿漏斗往右走，到自己出局的那一站就往外掉、变色、淡出 */
  function tick(t) {
    const { P, N, xs, last, X0, XE, R, flow, tones } = F;
    const CYCLE = 12;
    const runLen = (XE - X0) / 0.84;
    for (let i = 0; i < N; i += 1) {
      const p = fract((t / CYCLE) * P.sp[i] + P.ph[i]);
      let x = X0 + p * runLen;
      let alpha = clamp((x - X0) / 1.4, 0, 1);
      const f = P.fate[i];
      let rr; let gy = 0; let mix = 0;
      const ang = P.th[i] + x * 0.26;
      if (f < last) {
        const xc = xs[f] + SPAN * (0.55 + P.jit[i] * 0.4);
        if (x > xc) {
          const e = x - xc; const tone = tones[f + 1];
          const out = tone === 'red' ? 1.25 : tone === 'orange' ? 0.95 : 0.6;
          rr = R(xc) * P.rho[i] + e * out;
          x = xc + e * (tone === 'grey' ? 0.6 : 0.4);
          gy = tone === 'grey' ? 0 : -e * e * 0.16;
          alpha *= clamp(1 - e / 2.6, 0, 1);
          mix = clamp(e / 0.5, 0, 1);
        } else rr = R(x) * P.rho[i] * 0.92;
      } else {
        rr = R(Math.min(x, xs[last])) * P.rho[i] * 0.92;
        mix = smooth(xs[last] - SPAN * 0.6, xs[last], x);
        if (x > XE - 0.7) alpha *= clamp((XE - x) / 0.7, 0, 1);
      }
      if (x > XE) alpha = 0;
      P.pos[i * 3] = x; P.pos[i * 3 + 1] = rr * Math.cos(ang) + gy; P.pos[i * 3 + 2] = rr * Math.sin(ang);
      tmp.copy(flow).lerp(P.tone[i], mix);
      P.col[i * 3] = tmp.r; P.col[i * 3 + 1] = tmp.g; P.col[i * 3 + 2] = tmp.b;
      P.alpha[i] = alpha * (f === last ? 1 : 0.85);
    }
    for (const k of ['position', 'pcolor', 'palpha']) F.geo.attributes[k].needsUpdate = true;
    F.pad.rotation.x = t * 0.25;
  }

  st.frameFns.add((dt, t) => { if (!F || !st.motion) return false; tick(t); return true; });
  st.onTheme = () => { if (input) build(); };

  return {
    update(next) {
      const key = JSON.stringify(next);
      if (input && key === JSON.stringify(input)) return;
      input = JSON.parse(key);
      build();
      st.invalidate();
    },
    reset() { st.resetView(); },
    dispose() { st.dispose(); },
  };
}
