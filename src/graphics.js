// Bildqualität: Licht aus HDRI-Umgebungen (CC0, Poly Haven), Tone Mapping, weiche Schatten.
// „Hoch“: mit Schatten; „Normal“ (Standard auf der Quest): ohne Schatten, damit es flüssig bleibt.
import * as THREE from 'three';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const BASE = new URL('../vendor/hdri/', import.meta.url).href;
// Umgebung je Ort: innen warmes Licht, draußen Himmel, nachts Nacht
const INDOOR = 'lobby';
export function envFor(scene, night) {
  if (!scene || ['miqat', 'cemevi', 'wudu'].includes(scene)) return INDOOR;
  if (['fire', 'cave', 'starsky'].includes(scene)) return 'night';
  if (scene === 'sea') return 'sunset';
  if (['ark', 'nile', 'valley'].includes(scene)) return 'sky';
  if (scene === 'muzdalifa' || night) return 'night';
  if (scene === 'arafat') return 'sunset';
  return 'sky';
}

export class Graphics {
  // saved: zuletzt automatisch gewählte Stufe (0–3); onLevel(stufe) meldet eine Änderung zum Merken
  constructor(renderer, scene, world, high, saved = null, onLevel = null) {
    this.onLevel = onLevel;
    this.saved = saved;
    this.gov = { t: 0, n: 0, wait: 12, bad: 0, off: false, check: null };
    this.renderer = renderer;
    this.scene = scene;
    this.world = world;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.92;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.pmrem = new THREE.PMREMGenerator(renderer);
    // Ohne Grafikkarte (Software-Darstellung) keine Nachbearbeitung – sonst wird es zäh; ?post erzwingt sie
    try {
      const gl = renderer.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info');
      const name = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      this.software = /swiftshader|llvmpipe|software|softpipe/i.test(String(name)) && !/[?&]post\b/.test(location.search);
    } catch { this.software = false; }
    this.cache = new Map();
    this.loader = new EXRLoader();
    // Sonne für die Schatten: folgt dem Gebetsplatz, deckt etwa 16 × 16 m ab
    const sun = new THREE.DirectionalLight(0xfff1dc, 1.5);
    sun.position.set(4, 9, 3);
    sun.target.position.set(0, 0, -1);
    sun.shadow.mapSize.set(1024, 1024);
    Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 1, far: 25 });
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    world.add(sun, sun.target);
    this.sun = sun;
    this.setQuality(high, saved);
  }

  // Nachbearbeitung bei „Hoch“ (nicht in der Brille – dort zählt jede Millisekunde):
  // sanftes Leuchten der Lampen (Bloom), am Computer zusätzlich Kontaktschatten in Ecken und Fugen (GTAO).
  // ao = Kontaktschatten erlaubt (aus am Handy, weil zu teuer)
  usePost(camera, { ao = true } = {}) { this.camera = camera; this.ao = ao; }

  buildPost() {
    const r = this.renderer, size = r.getSize(new THREE.Vector2());
    const target = new THREE.WebGLRenderTarget(size.x * r.getPixelRatio(), size.y * r.getPixelRatio(), { type: THREE.HalfFloatType, samples: this.ao ? 4 : 2 });
    const c = new EffectComposer(r, target);
    c.addPass(new RenderPass(this.scene, this.camera));
    if (this.ao) {
      const ao = new GTAOPass(this.scene, this.camera, size.x, size.y);
      ao.output = GTAOPass.OUTPUT.Default;
      ao.blendIntensity = 0.85;
      ao.updateGtaoMaterial({ radius: 0.45, distanceExponent: 1.5, thickness: 1.2, scale: 1, samples: 12 });
      c.addPass(ao);
    }
    // Nur Lampen leuchten (Schwelle über allem, was nur beleuchtet ist – weiße Gewänder in der Sonne, Tafeln)
    this.bloom = new UnrealBloomPass(new THREE.Vector2(size.x / 2, size.y / 2), 0.32, 0.45, 2.2);
    c.addPass(this.bloom);
    c.addPass(new OutputPass());
    this.composer = c;
  }

  resize() {
    if (!this.composer) return;
    const size = this.renderer.getSize(new THREE.Vector2());
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(size.x, size.y);
  }

  render(camera) {
    const r = this.renderer;
    this.camera ||= camera;
    if (this.level < 3 || this.lite || this.software || r.xr.isPresenting) { r.render(this.scene, camera); return; }
    if (!this.composer && !this.postFailed) {
      try { this.buildPost(); } catch { this.postFailed = true; }
    }
    if (this.postFailed || !this.composer) { r.render(this.scene, camera); return; }
    this.composer.render();
  }

  // Stufen: 3 = Schatten + Nachbearbeitung, 2 = Schatten, 1 = ohne Schatten, 0 = sparsam (weniger Pixel, keine Reliefs, keine Nachtlampen).
  // „Hoch“ erlaubt bis Stufe 3, „Normal“ bis Stufe 1; darunter regelt die App selbst herunter, wenn das Gerät nicht mitkommt.
  // Eine gemerkte Stufe startet beim nächsten Mal eine Stufe höher – ein Fehlgriff heilt sich so von selbst.
  setQuality(high, saved = null) {
    this.high = high;
    const cap = Math.min(high ? 3 : 1, this.maxLevel ?? 3);
    this.gov.off = false;
    this.setLevel(Math.min(cap, saved == null ? cap : saved + 1));
  }

  setLevel(level) {
    const r = this.renderer, shadows = level >= 2, lightsChanged = (level === 0) !== (this.level === 0);
    const recompile = shadows !== r.shadowMap.enabled || lightsChanged || this.level === undefined;
    this.level = level;
    r.shadowMap.enabled = shadows;
    this.sun.castShadow = shadows;
    this.applyRatio();
    // Ohne Nachbearbeitung die Zwischenbilder freigeben (Speicher)
    if (level < 3 && this.composer) { this.composer.dispose(); this.composer = null; }
    this.applyFx();
    // Materialien neu übersetzen lassen (Schatten, Lichter, Reliefs an/aus)
    if (recompile) this.scene.traverse((o) => { for (const m of [].concat(o.material || [])) m.needsUpdate = true; });
    this.pause(5);
  }

  // Obergrenze je Gerät: am Handy keine Nachbearbeitung (kostet dort am meisten und fällt auf dem kleinen Bild kaum auf)
  setMax(max) {
    this.maxLevel = max;
    if (this.level > max) this.setLevel(max);
  }

  // Die gewählte Qualität als Stufe (für die Anzeige „↓“ und den Grafik-Knopf)
  get cap() { return Math.min(this.high ? 3 : 1, this.maxLevel ?? 3); }

  applyRatio() {
    const max = [1, 1.5, 1.5, 2][this.level];
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, this.lite ? Math.min(max, 1.5) : max));
    this.resize();
  }

  // Vollbild am Handy (Umsehen): eigenes, sparsames Budget – ohne Nachbearbeitung, höchstens 1,5-fache Auflösung.
  // So zieht der große Bildschirm die allgemeine Stufe nicht herunter.
  setLite(on) {
    this.lite = on;
    this.applyRatio();
    this.pause(4);
  }

  // Sparstufe: Reliefs (Teppichflor, Putz) und die Nachtlampen kosten pro Bildpunkt – dort weglassen
  applyFx() {
    const low = this.level === 0;
    this.scene.traverse((o) => {
      for (const m of [].concat(o.material || [])) {
        if (low && m.bumpMap) { m.userData.bump = m.bumpMap; m.bumpMap = null; m.needsUpdate = true; }
        else if (!low && m.userData?.bump) { m.bumpMap = m.userData.bump; m.userData.bump = null; m.needsUpdate = true; }
      }
    });
    for (const l of this.nightLamps || []) l.visible = !low;
  }

  // Selbstregelung: Bildrate in Fenstern von 2,5 s messen; zweimal hintereinander zu langsam → eine Stufe sparsamer.
  // Danach wird geprüft, ob es etwas gebracht hat. Wenn nicht (Bildrate vom Gerät gedeckelt, z. B. Stromsparmodus,
  // oder der Prozessor ist die Bremse), geht es zurück auf die alte Stufe und die Regelung hört für diese Sitzung auf.
  // Hoch geregelt wird nicht von selbst (kein Hin und Her); der Grafik-Knopf in den Einstellungen setzt zurück.
  govern() {
    const g = this.gov, now = performance.now();
    const dt = (now - (g.last ?? now)) / 1000;
    g.last = now;
    if (g.off || this.software || this.lite || document.hidden || dt > 0.5) { g.t = 0; g.n = 0; return; }
    if (g.wait > 0) { g.wait -= dt; return; }
    g.t += dt; g.n++;
    if (g.t < 2.5) return;
    const fps = g.n / g.t, xr = this.renderer.xr.isPresenting;
    g.t = 0; g.n = 0;
    if (g.check) {
      // Kontrolle nach einem Schritt nach unten
      const { from, fps: before } = g.check;
      g.check = null;
      if (fps < before * 1.15) {
        g.off = true;
        this.setLevel(from);
        this.onLevel?.(from === this.cap ? null : from);
        return;
      }
      this.onLevel?.(this.level);
    }
    if (this.level === 0) return;
    if (fps >= (xr ? 55 : 42)) { g.bad = 0; return; }
    if (++g.bad < 2) return;
    const from = this.level;
    // In der Brille gibt es weder Nachbearbeitung noch (meist) Schatten: gleich dorthin, wo es etwas bringt
    this.setLevel(xr && from > 1 ? 1 : from - 1);
    this.gov.check = { from, fps };
  }

  // Nach einem Umbau (neuer Raum, Brille auf) kurz nicht messen – das Übersetzen der Materialien ruckelt einmalig
  pause(s = 4) { Object.assign(this.gov, { t: 0, n: 0, wait: Math.max(s, this.gov.wait || 0), bad: 0 }); }

  async setEnv(name) {
    if (this.name === name) return;
    this.name = name;
    let tex = this.cache.get(name);
    if (!tex) {
      try {
        const hdr = await this.loader.loadAsync(`${BASE}${name}.exr`);
        tex = this.pmrem.fromEquirectangular(hdr).texture;
        hdr.dispose();
        this.cache.set(name, tex);
      } catch { return; }
    }
    if (this.name === name) this.scene.environment = tex;
  }

  // Nach dem Bau eines Ortes: Lichtstimmung abstimmen. Innen am Tag: Licht kommt gerichtet durch die Fenster,
  // die Umgebung hellt nur auf (weniger flach); nachts: dunkler Raum, warme Lichtinseln unter den Lampen.
  // Ein leichter Dunst gibt großen Hallen Tiefe. Alles ohne Nachbearbeitung – gilt also auch in der Brille.
  afterBuild(group, { night = false, indoor = true } = {}) {
    group.traverse((o) => {
      if (o.isHemisphereLight) o.intensity *= indoor ? (night ? 0.09 : 0.3) : 0.42;
      else if (o.isDirectionalLight) o.intensity *= indoor ? (night ? 0.12 : 0.75) : 0.6;
      if (o.isMesh) {
        o.receiveShadow = true;
        for (const m of [].concat(o.material || [])) if ('envMapIntensity' in m && !o.userData.figure) m.envMapIntensity = indoor ? (night ? 0.14 : 0.55) : 1;
      }
    });
    // Sonne (Schattenlicht): am Tag warm und kräftig von der Fensterseite, nachts nur ein Hauch Mondlicht
    this.sun.color.set(night ? 0x9fb4e0 : 0xffe0b0);
    this.sun.intensity = night ? 0.15 : indoor ? 2.4 : 1.6;
    this.renderer.toneMappingExposure = night ? 0.95 : 0.88;
    // Nachts zwei warme Lichtinseln (über dem Gebetsplatz und vor dem Mihrab)
    for (const l of this.nightLamps || []) l.parent?.remove(l);
    this.nightLamps = [];
    if (night && indoor) {
      for (const [x, y, z, i] of [[0, 3.4, -1.5, 4.5], [0, 3.8, 5, 3.5]]) {
        const l = new THREE.PointLight(0xffc27a, i, 16, 1.6);
        l.position.set(x, y, z);
        this.world.add(l);
        this.nightLamps.push(l);
      }
    }
    this.applyFx();
    this.pause();
    this.scene.fog = indoor ? new THREE.FogExp2(night ? 0x171310 : 0xeadcc4, night ? 0.022 : 0.012) : null;
  }

  // Figuren werfen Schatten 
  casters(root) {
    root.traverse((o) => {
      if (o.isMesh && o.userData.figure && !o.material.transparent) o.castShadow = true;
    });
  }
}
