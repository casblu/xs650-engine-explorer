import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import { mergeGeometries, toCreasedNormals } from './vendor/BufferGeometryUtils.js';
import { FontLoader } from './vendor/FontLoader.js';
import { TextGeometry } from './vendor/TextGeometry.js';
import { EffectComposer } from './vendor/postprocessing/EffectComposer.js';
import { RenderPass } from './vendor/postprocessing/RenderPass.js';
import { GTAOPass } from './vendor/postprocessing/GTAOPass.js';
import { OutputPass } from './vendor/postprocessing/OutputPass.js';
import { installPartMenu } from './part-menu.js';
import { installMouseLegend } from './mouse-legend.js';
import { createEngineFx, HeatShader, sparkAdvanceDeg } from './engine-fx.js';
import { ShaderPass } from './vendor/postprocessing/ShaderPass.js';

// Yamaha XS650E (1978, USA; engine model 2F0) engine explorer.
// Model units: millimetres. World axes: +X = right side of the bike, +Y = up, +Z = forward. root is scaled 1/25.4 (scene in inches).
const DEG = Math.PI / 180;
let FONT = null; try { const fr = await fetch('./vendor/fonts/helvetiker_bold.typeface.json'); if (fr.ok) FONT = new FontLoader().parse(await fr.json()); } catch (e) { console.warn('font load failed', e); }
const D = {
  bore: 75.0, stroke: 74.0, pin: 20, crankPin: 26,                        // service manual appendix (XS650E 2F0) / fiche
  rod: 130,                                                             // 447-type rod, 130 mm centre-to-centre (xs650.com rod table, Z1 Enterprises)
  compH: 38.7,                                                          // DERIVED: 205.7 mm measured deck height (xs650.com) - 130 rod - 37 half stroke
  tilt: 10 * DEG, pitch: 120,                                           // incline APPROXIMATE (photo estimate); pitch DERIVED = crank width D 186 - C 66 (service manuals)
  valveIn: 41, valveEx: 35, stem: 8,                                    // valve head diameters (service manual appendix)
  lobeIn: 7.991, lobeEx: 8.030, rockerRatio: 48.41 / 40,                 // cam lobe lift "C" and rocker lift ratio X:Y = 40:48.41
  camIn: { open: -36, close: 180 + 68 }, camEx: { open: 180 - 68, close: 360 + 36 }, // IN 36 BTDC/68 ABDC, EX 68 BBDC/36 ATDC
  prim: 72 / 27, gears: { N: 1, 1: 32 / 13, 2: 27 / 17, 3: 26 / 20, 4: 23 / 21, 5: 22 / 23 }, sec: 34 / 17,
  // Rear tyre size 4.00-18 is from the XS650E service manual. Overall diameter 26.73 in is the
  // published Dunlop K70 4.00-18 figure, used here as an estimate of rolling diameter (OEM
  // Bridgestone/Yokohama diameter was not found). Cycle World, March 1979, reported an indicated
  // 65 mph at about 4,200 rpm; in 5th gear that agrees with this diameter within about 1 mph.
  tireDiaIn: 26.73,
  peakHp: 53, peakHpRpm: 7200, peakTorqueNm: 54, peakTorqueRpm: 6800,
};
D.throw = D.stroke / 2;
D.liftIn = D.lobeIn * D.rockerRatio; D.liftEx = D.lobeEx * D.rockerRatio;  // valve lift = lobe lift x rocker ratio (calculated)
D.deck = 112; D.cylTop = 205.7; D.headBase = 206.9; D.headTop = 290; D.coverBase = 290; D.coverTop = 350;   // heights along the cylinder axis; cylTop = measured deck height 8.1 in (xs650.com), head/cover heights scaled from photos
const Y = new THREE.Vector3(0, 1, 0), XV = new THREE.Vector3(1, 0, 0);
const v3 = (x, y, z) => new THREE.Vector3(x, y, z);
const qFromY = (dir) => new THREE.Quaternion().setFromUnitVectors(Y, dir.clone().normalize());
const AXd = v3(0, Math.cos(D.tilt), Math.sin(D.tilt));      // cylinder axis (leaning forward)
const FWD = v3(0, -Math.sin(D.tilt), Math.cos(D.tilt));     // across the axis, toward the front (exhaust side)
const CX = { R: D.pitch / 2, L: -D.pitch / 2 };
const onAx = (a, w = 0, x = 0) => AXd.clone().multiplyScalar(a).add(FWD.clone().multiplyScalar(w)).add(v3(x, 0, 0));
const MS = v3(0, -8, -128);            // transmission main axle (input, carries the clutch) axis (y,z) (approx)
const DS = v3(0, -22, -196);           // transmission drive axle (output, carries the front sprocket) axis (y,z) (approx)
const CARB = { R: v3(60, 224, -136), L: v3(-60, 224, -136) }; // carb centres (approx; on the 120 mm bore pitch)
const CARB_TILT = 0;                   // BS38 carbs sit roughly level
// ---------- Materials ----------
// Object-space procedural surface detail (no UVs needed): roughness/albedo variation and a micro bump.
const NOISE_GLSL = `
float h31(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vn(vec3 x){ vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31(i), h31(i + vec3(1,0,0)), f.x), mix(h31(i + vec3(0,1,0)), h31(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(h31(i + vec3(0,0,1)), h31(i + vec3(1,0,1)), f.x), mix(h31(i + vec3(0,1,1)), h31(i + vec3(1,1,1)), f.x), f.y), f.z); }
float fbm3(vec3 p){ return 0.55 * vn(p) + 0.3 * vn(p * 2.13 + 7.1) + 0.15 * vn(p * 4.71 + 3.3); }`;
let matSerial = 0;
function surf(mat, o) {
  const key = 'surf' + (matSerial++);
  const apply = sh => {
    Object.assign(sh.uniforms, { uNS: { value: o.scale || 8 }, uRA: { value: o.rough || 0 }, uBA: { value: o.bump || 0 }, uTA: { value: o.tint || 0 }, uSt: { value: new THREE.Vector3(...(o.stretch || [1, 1, 1])) } });
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vOP;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvOP = position;');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vOP;\nuniform float uNS, uRA, uBA, uTA; uniform vec3 uSt;' + NOISE_GLSL)
      .replace('#include <color_fragment>', '#include <color_fragment>\nfloat nz = fbm3(vOP * uSt * uNS);\ndiffuseColor.rgb *= 1.0 + uTA * (nz - 0.5);')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + uRA * (nz - 0.5), 0.02, 1.0);')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
if (uBA > 0.0) { float hh = uBA * fbm3(vOP * uSt * uNS * 3.0); vec3 dpx = dFdx(-vViewPosition), dpy = dFdy(-vViewPosition);
  vec3 r1 = cross(dpy, normal), r2 = cross(normal, dpx); float det = dot(dpx, r1);
  vec3 gr = sign(det) * (dFdx(hh) * r1 + dFdy(hh) * r2); normal = normalize(abs(det) * normal - gr); }`);
  };
  mat.onBeforeCompile = apply; mat.customProgramCacheKey = () => key; mat.userData.surf = { apply, key };
  return mat;
}
const PM = (o, sf) => { const m = new THREE.MeshPhysicalMaterial(o); if (sf) { sf = Object.assign({}, sf, { scale: (sf.scale || 8) / 25.4 }); return surf(m, sf); } return m; };
const M = {
  alu: PM({ color: 0xe2e5e8, metalness: 1.0, roughness: 0.2 }, { scale: 3, rough: 0.05, tint: 0.012 }),          // polished side covers
  aluCast: PM({ color: 0xc3c6c9, metalness: 0.8, roughness: 0.46 }, { scale: 3.5, rough: 0.16, tint: 0.06, bump: 0.005 }),   // as-cast aluminium (cases, barrel, head)
  paintBlack: PM({ color: 0x0e0f11, metalness: 0.1, roughness: 0.35, clearcoat: 0.8, clearcoatRoughness: 0.15 }, { scale: 6, rough: 0.05 }),   // gloss black paint (starter motor body)
  paint: PM({ color: 0xa9aeb4, metalness: 0.5, roughness: 0.45, clearcoat: 0.2, clearcoatRoughness: 0.5 }, { scale: 5, rough: 0.1, tint: 0.04, bump: 0.0015 }), // silver engine paint
  edge: PM({ color: 0xd6dade, metalness: 1.0, roughness: 0.22 }, { scale: 2, rough: 0.06 }),
  black: PM({ color: 0x1a1b1e, metalness: 0.35, roughness: 0.45, clearcoat: 0.5, clearcoatRoughness: 0.3 }, { scale: 6, rough: 0.08 }),
  wrinkle: PM({ color: 0x17181a, metalness: 0.15, roughness: 0.72 }, { scale: 30, rough: 0.2, bump: 0.035, tint: 0.2 }),
  chrome: PM({ color: 0xf5f7fa, metalness: 1.0, roughness: 0.05 }, { scale: 1.5, rough: 0.03 }),
  steel: PM({ color: 0xaab0b7, metalness: 1.0, roughness: 0.3 }, { scale: 5, rough: 0.1, tint: 0.05 }),
  forged: PM({ color: 0x8a9096, metalness: 1.0, roughness: 0.42 }, { scale: 4, rough: 0.14, tint: 0.08, bump: 0.003 }),
  dark: PM({ color: 0x40444a, metalness: 0.95, roughness: 0.4 }, { scale: 8, rough: 0.12, tint: 0.08 }),
  brass: PM({ color: 0xcfa654, metalness: 1.0, roughness: 0.3 }, { scale: 6, rough: 0.12, tint: 0.08 }),
  copper: PM({ color: 0xc8794a, metalness: 1.0, roughness: 0.33 }, { scale: 6, rough: 0.12, tint: 0.08 }),
  rubber: PM({ color: 0x141517, metalness: 0.0, roughness: 0.82, sheen: 0.3, sheenColor: 0x333333 }, { scale: 10, rough: 0.1 }),
  ceramic: PM({ color: 0xf1efe8, metalness: 0.0, roughness: 0.25, clearcoat: 0.8 }),
  spring: PM({ color: 0x2f3b48, metalness: 0.9, roughness: 0.35 }),
  gasket: PM({ color: 0x5a4a3a, metalness: 0.0, roughness: 0.9 }, { scale: 20, tint: 0.2 }),
  plastic: PM({ color: 0x2a2c2f, metalness: 0.0, roughness: 0.6 }),
  floatm: PM({ color: 0xe8e2d0, metalness: 0.0, roughness: 0.45 }),           // white plastic floats (BS34)
  diaphragm: PM({ color: 0x1e1f22, metalness: 0.0, roughness: 0.7, sheen: 0.4, sheenColor: 0x444444 }),
  zinc: PM({ color: 0xc9b98a, metalness: 0.9, roughness: 0.35 }, { scale: 6, rough: 0.1, tint: 0.06 }),   // yellow-zinc fasteners/brackets
  red: PM({ color: 0xb0262a, metalness: 0.2, roughness: 0.5 }),
};
const GHOST = new Map(); // body materials made see-through in Carb lab

const QUALITY = (() => { const u = new URLSearchParams(location.search).get('q'); let saved = null; try { saved = localStorage.getItem('xsQ'); } catch (e) {}
  const lvl = u || saved || ((innerWidth <= 720 || matchMedia('(pointer: coarse)').matches) ? 'low' : 'high'); return { level: lvl === 'low' ? 'low' : 'high', shadows: lvl !== 'low', ao: lvl !== 'low' }; })();

// ---------- Geometry helpers (mm) ----------
const cyl = (r, h, seg = 48, r2 = r) => new THREE.CylinderGeometry(r2, r, h, seg);
function xf(g, pos, quat) { if (quat) g.applyQuaternion(quat); if (pos) g.translate(pos.x, pos.y, pos.z); return g; }
function flipWinding(g) {
  const idx = g.index;
  if (idx) {
    const a = idx.array;
    for (let i = 0; i < a.length; i += 3) { const tmp = a[i + 1]; a[i + 1] = a[i + 2]; a[i + 2] = tmp; }
    idx.needsUpdate = true;
  } else {
    const pos = g.attributes.position;
    if (!pos) return g;
    const n = pos.count, names = Object.keys(g.attributes);
    for (const name of names) {
      const attr = g.attributes[name];
      if (!attr || attr.count !== n) continue;
      const arr = attr.array, s = attr.itemSize;
      for (let i = 0; i < n; i += 3) {
        const i1 = (i + 1) * s, i2 = (i + 2) * s;
        for (let k = 0; k < s; k++) { const tmp = arr[i1 + k]; arr[i1 + k] = arr[i2 + k]; arr[i2 + k] = tmp; }
      }
      attr.needsUpdate = true;
    }
  }
  g.deleteAttribute('normal');
  g.deleteAttribute('tangent');
  return g;
}
/** Mirror geometry in X and restore FrontSide winding (negative scale flips triangles). */
function mirrorX(g) { g.scale(-1, 1, 1); return flipWinding(g); }
function cylX(r, x0, x1, y = 0, z = 0, seg = 32, r2 = r) { const g = cyl(r, x1 - x0, seg, r2); g.rotateZ(-Math.PI / 2); g.translate((x0 + x1) / 2, y, z); return g; } // along +X
function between(geoFactory, A, B) { const dir = B.clone().sub(A), len = dir.length(); const g = geoFactory(len); g.applyQuaternion(qFromY(dir)); const m = A.clone().add(B).multiplyScalar(0.5); g.translate(m.x, m.y, m.z); return g; }
function sideExtrude(pts, x0, x1, bevel = 2, holes = []) { // profile in (z,y), extruded along X
  const s = new THREE.Shape(pts.map(p => new THREE.Vector2(p[0], p[1]))); holes.forEach(h => s.holes.push(h));
  const depth = Math.max(0.2, x1 - x0 - 2 * bevel);
  const g = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelOffset: bevel > 3 ? -bevel : 0, bevelSegments: bevel > 3 ? 7 : 3, curveSegments: 24 });
  g.applyMatrix4(new THREE.Matrix4().makeBasis(v3(0, 0, 1), v3(0, 1, 0), v3(-1, 0, 0))); g.translate(x1 - bevel, 0, 0); return g;
}
function roundedRectPts(w, h, r, n = 6) { const pts = []; const cx = [w / 2 - r, -w / 2 + r, -w / 2 + r, w / 2 - r], cy = [h / 2 - r, h / 2 - r, -h / 2 + r, -h / 2 + r];
  for (let c = 0; c < 4; c++) for (let i = 0; i <= n; i++) { const a = (c * 90 + i * 90 / n) * DEG; pts.push([cx[c] + r * Math.cos(a), cy[c] + r * Math.sin(a)]); } return pts; }
function roundedBox(w, h, d, r) { const s = new THREE.Shape(roundedRectPts(w, h, Math.min(r, w / 2 - 0.01, h / 2 - 0.01)).map(p => new THREE.Vector2(p[0], p[1])));
  const b = Math.min(r, d / 2 - 0.01); const g = new THREE.ExtrudeGeometry(s, { depth: Math.max(0.01, d - 2 * b), bevelEnabled: true, bevelThickness: b, bevelSize: b * 0.6, bevelSegments: 3, curveSegments: 8 });
  g.translate(0, 0, -(d - 2 * b) / 2); return g; }
function gearGeo(r, width, teeth, toothH = 2.2, helixK = 0) { // axis along X, centred at x=0
  const pts = []; for (let i = 0; i < teeth; i++) { const a0 = i / teeth * Math.PI * 2, da = Math.PI * 2 / teeth;
    [[0, r - toothH], [0.18, r + toothH * 0.55], [0.48, r + toothH * 0.55], [0.68, r - toothH]].forEach(([f, rr]) => pts.push([Math.sin(a0 + f * da) * rr, Math.cos(a0 + f * da) * rr])); }
  const g = sideExtrude(pts, -width / 2, width / 2, 0.4);
  if (helixK) { const p = g.attributes.position; for (let i = 0; i < p.count; i++) { const x = p.getX(i), y = p.getY(i), z = p.getZ(i), a = x * helixK; p.setY(i, y * Math.cos(a) - z * Math.sin(a)); p.setZ(i, y * Math.sin(a) + z * Math.cos(a)); } g.computeVertexNormals(); }
  return g; }
function sprocketGeo(r, width, teeth) { const pts = []; for (let i = 0; i < teeth; i++) { const a0 = i / teeth * Math.PI * 2, da = Math.PI * 2 / teeth;
    [[0, r + 2.4], [0.25, r + 2.4], [0.5, r - 2], [0.75, r - 2]].forEach(([f, rr]) => pts.push([Math.sin(a0 + f * da) * rr, Math.cos(a0 + f * da) * rr])); }
  return sideExtrude(pts, -width / 2, width / 2, 0.3); }
function helix(r, a0, a1, turns, wire) { const pts = []; const N = Math.round(turns * 24); for (let i = 0; i <= N; i++) { const t = i / N, a = t * turns * Math.PI * 2; pts.push(v3(Math.cos(a) * r, a0 + (a1 - a0) * t, Math.sin(a) * r)); } return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), N, wire, 6, false); }
function lathe(prof, seg = 64) { return new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(Math.max(0.001, r), y)), seg); }
function latheX(prof, x0 = 0, y = 0, z = 0, seg = 64) { const g = lathe(prof, seg); g.rotateZ(-Math.PI / 2); g.translate(x0, y, z); return g; } // profile y -> +X
const tube = (pts, r, seg = 48, rs = 10) => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), seg, r, rs, false);
function circlePath(r, cx = 0, cy = 0, N = 32) { const p = new THREE.Path(); for (let i = 0; i <= N; i++) { const a = -i / N * Math.PI * 2; const x = cx + r * Math.cos(a), y = cy + r * Math.sin(a); i ? p.lineTo(x, y) : p.moveTo(x, y); } return p; }
function superPts(a, b, n = 4, N = 56, cx = 0, cy = 0) { const pts = []; for (let i = 0; i < N; i++) { const t = i / N * Math.PI * 2, c = Math.cos(t), s = Math.sin(t); pts.push([cx + a * Math.sign(c) * Math.abs(c) ** (2 / n), cy + b * Math.sign(s) * Math.abs(s) ** (2 / n)]); } return pts; }
// plate perpendicular to the cylinder axis: 2D pts in (x, w) plane, thickness along axis, top at axial position a1
function axPlate(pts2, thick, a1, holes = [], bevel = 0.6) {
  const sh = new THREE.Shape(pts2.map(p => new THREE.Vector2(p[0], p[1]))); holes.forEach(h => sh.holes.push(h));
  const b = Math.min(bevel, thick / 2 - 0.05);
  const g = new THREE.ExtrudeGeometry(sh, { depth: Math.max(0.05, thick - 2 * b), bevelEnabled: b > 0, bevelThickness: b, bevelSize: b, bevelSegments: 2, curveSegments: 10 });
  // shape x -> world X, shape y -> FWD, extrude z -> -axis
  g.applyMatrix4(new THREE.Matrix4().makeBasis(XV.clone(), FWD.clone(), AXd.clone().negate()));
  const t = AXd.clone().multiplyScalar(a1 - b); g.translate(t.x, t.y, t.z); return g;
}
function bolt(pos, dir, r = 4, h = 5, mat = M.chrome) { const q = qFromY(dir); const hd = cyl(r, h, 6); hd.translate(0, h / 2, 0); return [[xf(hd, pos, q), mat, 'd']]; }
// chrome acorn (dome) nut: hex body + domed cap
function acornNut(pos, dir, r = 6.5, mat = M.chrome) { const q = qFromY(dir); const hx = cyl(r, r * 0.9, 6); hx.translate(0, r * 0.45, 0); const dm = lathe([[0, r * 0.9 + r * 0.95], [r * 0.45, r * 0.9 + r * 0.85], [r * 0.78, r * 0.9 + r * 0.45], [r * 0.85, r * 0.9], [0.01, r * 0.9]], 24); return [[xf(hx, pos.clone(), q), mat, 'd'], [xf(dm, pos.clone(), q), mat, 'd']]; }
// raised lettering on a flat face. Text runs along 'right', letters stand up along 'up', relief along 'normal'.
function letters(str, size, depth, centre, right, up, mat = M.alu) { if (!FONT) return [];
  const g = new TextGeometry(str, { font: FONT, size, depth, curveSegments: 6, bevelEnabled: true, bevelThickness: Math.min(0.6, depth * 0.3), bevelSize: size * 0.025, bevelSegments: 2 });
  g.computeBoundingBox(); const bb = g.boundingBox; g.translate(-(bb.min.x + bb.max.x) / 2, -(bb.min.y + bb.max.y) / 2, 0);
  const n = right.clone().cross(up).normalize(); g.applyMatrix4(new THREE.Matrix4().makeBasis(right.clone().normalize(), up.clone().normalize(), n)); g.translate(centre.x, centre.y, centre.z); return [[g, mat, 'd']]; }
// smooth closed outline through control points (z,y) -> dense point list
function smoothOutline(ctrl, n = 160) { const c = new THREE.CatmullRomCurve3(ctrl.map(([a, b]) => v3(a, b, 0)), true, 'centripetal'); return c.getSpacedPoints(n).slice(0, n).map(p => [p.x, p.y]); }
function screwHead(pos, dir, r = 3.2, mat = M.chrome) { const q = qFromY(dir); const g = new THREE.SphereGeometry(r, 16, 6, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, 0.45, 1); const sl = new THREE.BoxGeometry(r * 1.7, r * 0.5, r * 0.32); sl.translate(0, r * 0.3, 0); return [[xf(g, pos.clone(), q), mat, 'd'], [xf(sl, pos.clone(), q), M.dark, 'd']]; }

// ---------- Part registry ----------
const parts = []; const byId = {};
const SYS = { case: 'Crankcase & covers', bottom: 'Crankshaft, rods & pistons', top: 'Cylinders & pistons', head: 'Cylinder head', valvetrain: 'SOHC cam, rockers & valves', clutch: 'Primary drive & clutch', gearbox: '5-speed transmission & shifter', drive: 'Final drive sprocket', oil: 'Lubrication (wet sump)', ignition: 'Ignition, charging & starting', carb: 'Right carburetor, Mikuni BS38 (every internal part)', fuel: 'Intake, left carb & air cleaner' };
function part(o) { o.obj = new THREE.Group(); o.obj.name = o.id; o.basePos = o.basePos || new THREE.Vector3(); o.baseQuat = o.baseQuat || new THREE.Quaternion(); o.explodeVec = o.explodeVec || v3(0, 0, 0); parts.push(o); byId[o.id] = o; return o; }
// Smooth shading: creased normals keep hard edges above 34° and smooth everything flatter (removes the faceted look of extrusions and lathes).
const CREASE = 34 * DEG;
function smoothGeo(g) { ['uv', 'uv1', 'uv2', 'tangent'].forEach(k => g.deleteAttribute(k));
  if (g.userData && g.userData.keepNormals) return g.index ? g.toNonIndexed() : g;
  try { const out = toCreasedNormals(g, CREASE); ['uv', 'uv1', 'uv2'].forEach(k => out.deleteAttribute(k)); return out; } catch (e) { const n = g.index ? g.toNonIndexed() : g; n.computeVertexNormals(); return n; } }
const detailMeshes = new Set();
function setMeshes(p, list) {
  p.obj.children.slice().forEach(ch => { p.obj.remove(ch); detailMeshes.delete(ch); ch.geometry?.dispose(); });
  const groups = new Map();
  // [geometry, material, 'd'] marks small detail (fasteners, lettering, fin lips) that LOD hides when the camera is far or in Fast mode
  list.forEach(([g, m, tag]) => { const key = tag === 'd' ? 'd' : 'm'; if (!groups.has(m)) groups.set(m, { m: [], d: [] }); groups.get(m)[key].push(smoothGeo(g)); });
  groups.forEach((gg, m) => ['m', 'd'].forEach(key => { const gs = gg[key]; if (!gs.length) return;
    const merged = gs.length > 1 ? mergeGeometries(gs, false) : gs[0]; const mesh = new THREE.Mesh(merged, m); mesh.userData.partId = p.id; mesh.userData.baseMat = m; if (key === 'd') { mesh.userData.detail = true; detailMeshes.add(mesh); }
    mesh.castShadow = mesh.receiveShadow = QUALITY.shadows && key !== 'd'; p.obj.add(mesh); }));
  if (typeof refreshPartVisual === 'function') refreshPartVisual(p.id);
}
// ======================= ENGINE PARTS (XS650: horizontally split case, built-up 360° crank) =======================
const R = D.throw; // crank throw (stroke/2 = 37 mm)
const cylNames = ['R', 'L'];
const nm = c => (c === 'R' ? 'right' : 'left');
const rotXq = a => new THREE.Quaternion().setFromAxisAngle(XV, a);
const EXPL = { up: v3(0, 1, 0), fwd: v3(0, 0, 1) };

// ---- Crankcase (horizontally split at the crank centreline)
// Side profile in (z, y), traced from right- and left-side photos (Wikimedia Commons Engine_XS650_1978.jpg, Silver_Yamaha_650.JPG) and scaled
// to the crank centreline, the measured 205.7 mm deck height and about 390 mm overall length. Smoothed through a closed spline.
const CASE_UP = smoothOutline([[150, 0], [149, 34], [136, 70], [112, 98], [80, 113], [40, 120], [-10, 121], [-60, 117], [-118, 111], [-176, 102], [-220, 84], [-242, 52], [-249, 18], [-250, 0], [-60, -2]], 120);
const CASE_LO = smoothOutline([[-250, 0], [-247, -38], [-232, -74], [-200, -98], [-150, -110], [-60, -114], [40, -113], [96, -104], [130, -82], [147, -46], [150, 0], [-60, 2]], 110);
function deckPlate(pts2, thick, a1, holes = []) { return axPlate(pts2, thick, a1, holes, 1.2); }
part({ id: 'case-upper', name: 'Upper crankcase', sys: 'case', specs: ['case', 'type', 'model', 'engsize'], explodeVec: v3(0, 70, 0),
  fn: 'Top half of the horizontally split aluminium crankcase. The cylinder studs rise from its deck, which is tilted slightly forward ("parallel forward incline"), and it carries the top halves of the crankshaft main bearings and the transmission shaft bores. The cases are left as natural cast aluminium.',
  geo: () => { const L = [[sideExtrude(CASE_UP, -140, 140, 8), M.aluCast]];
    // deck boss under the cylinder (tilted with the cylinder axis)
    L.push([deckPlate(superPts(FIN_W - 4, 62, 3.6, 96, 0, 0), 16, D.deck, [circlePath(40, CX.R, 0, 48), circlePath(40, CX.L, 0, 48), circlePath(16, 0, 0, 24)]), M.aluCast]);
    return L; } });
part({ id: 'case-lower', name: 'Lower crankcase (wet sump)', sys: 'case', specs: ['case', 'oil', 'oilfilter'], explodeVec: v3(0, -50, 0),
  fn: 'Bottom half of the crankcase. It forms the wet-sump oil reservoir (no separate oil pan), holds the gauze sump strainer, and carries the lower main-bearing halves, the shift drum and the kick-starter shaft. Ribs on the bottom add cooling and stiffness.',
  geo: () => { const L = [[sideExtrude(CASE_LO, -140, 140, 8), M.aluCast]];
    for (let i = 0; i < 7; i++) L.push([xf(roundedBox(250, 7, 4, 1.8), v3(0, -114, -150 + i * 34)), M.aluCast]);
    L.push([xf(cyl(11, 8, 6), v3(60, -117, 40), qFromY(Y.clone().negate())), M.steel, 'd']); // drain plug
    return L; } });

// ---- side covers (polished). Outlines traced from the reference photos; each is a thick extrusion with a large rounded bevel (domed edge).
// Right cover: tall at the rear over the clutch, the front edge drops under the cylinders and wraps the round oil-filter cover at front-lower.
const RCOV = smoothOutline([[-242, 10], [-238, 62], [-218, 100], [-176, 116], [-110, 118], [-40, 114], [20, 106], [70, 92], [112, 64], [142, 22], [152, -28], [140, -76], [108, -106], [50, -118], [-40, -120], [-130, -116], [-196, -100], [-232, -64]], 180);
// Left cover: round at the front around the generator, long and rising toward the rear-top over the clutch push rod and drive sprocket.
const LCOV = smoothOutline([[98, 6], [92, -44], [64, -86], [16, -106], [-50, -110], [-126, -104], [-192, -86], [-234, -54], [-248, -8], [-240, 44], [-214, 88], [-170, 116], [-118, 122], [-74, 108], [-34, 90], [18, 86], [62, 72], [90, 44]], 180);
const RC_X0 = 140, RC_X1 = 198, LC_X0 = -186, LC_X1 = -140;   // about 384 mm across the covers (Cycle World: about 15 in)
const FILT = { z: 92, y: -52, r: 40 };
part({ id: 'cover-left', name: 'Crankcase cover, left (generator side)', sys: 'case', specs: ['alt', 'engsize', 'badge'], explodeVec: v3(-150, 0, 0),
  fn: 'Polished aluminium cover on the left side of the engine. The round generator cover bolts to its front; the middle carries the round clutch-adjuster cap (on the end of the clutch push rod) and the rear rises over the drive sprocket. A small MADE IN JAPAN tag sits at the top rear.',
  geo: () => { const L = [[sideExtrude(LCOV, LC_X0, LC_X1, 12), M.alu]];
    // clutch-adjuster cap (round, on the main-axle line)
    L.push([latheX([[0, 0], [24, 0], [25, 3], [22, 7], [0, 7.5]], 0, MS.y, MS.z).applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1)).translate(LC_X0, 0, 0), M.alu]);
    for (let i = 0; i < 2; i++) { const a = i * Math.PI + 0.6; L.push(...screwHead(v3(LC_X0 - 7.5, MS.y + Math.cos(a) * 17, MS.z + Math.sin(a) * 17), XV.clone().negate(), 2.6)); }
    // MADE IN JAPAN tag
    L.push([xf(roundedBox(3, 12, 40, 1.2), v3(LC_X0 - 1, 98, -178)), M.black, 'd']);
    L.push(...letters('MADE IN JAPAN', 3.4, 0.5, v3(LC_X0 - 2.6, 98, -178), v3(0, 0, 1), v3(0, 1, 0), M.alu));
    // rim screws
    for (let i = 0; i < 14; i++) { const t = (i + 0.5) / 14, k = Math.floor(t * LCOV.length); const [z, y] = LCOV[k]; const c = v3(0, -10, -60); const d = v3(0, y, z).sub(c); d.x = 0; const pp = v3(LC_X0 + 3, y, z).sub(v3(0, d.y, d.z).normalize().multiplyScalar(9)); pp.x = LC_X0 + 3; if (Math.hypot(z, y) < 92) continue; L.push(...screwHead(pp, XV.clone().negate(), 3.6)); }
    return L; } });
part({ id: 'cover-gen', name: 'Generator cover (round, YAMAHA)', sys: 'case', specs: ['alt', 'badge'], explodeVec: v3(-210, 0, 30),
  fn: 'Round polished cover over the AC generator on the left end of the crankshaft. Its flat centre face carries the YAMAHA name across the lower half (as on the 1978 XS650 in the reference photos); screws run round the rim.',
  geo: () => { const x0 = LC_X0; const L = [[latheX([[0, 0], [82, 0], [84, 3], [83, 9], [76, 16], [66, 19], [0, 19.5]], 0, 0, 0, 96).applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1)).translate(x0, 0, 0), M.alu]];
    // flat centre disc, very slightly proud
    L.push([latheX([[0, 0], [62, 0], [62, 1.2], [0, 1.2]], 0, 0, 0, 96).applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1)).translate(x0 - 19.5, 0, 0), M.alu]);
    L.push(...letters('YAMAHA', 15, 1.6, v3(x0 - 20.7, -26, 0), v3(0, 0, 1), v3(0, 1, 0), M.alu));
    for (let i = 0; i < 6; i++) { const a = i / 6 * Math.PI * 2 + 0.3; L.push(...screwHead(v3(x0 - 13, Math.cos(a) * 72, Math.sin(a) * 72), XV.clone().negate(), 3.6)); } return L; } });
part({ id: 'cover-right', name: 'Crankcase cover, right (clutch cover)', sys: 'case', specs: ['clutch', 'oil', 'oilpumploc', 'badge'], explodeVec: v3(150, 0, 0),
  fn: 'Large polished cover on the right side over the primary drive and the wet multi-plate clutch, with raised YAMAHA letters across its face. The trochoid oil pump and the tacho drive are mounted inside it, and the round gauze oil-filter cover sits in its front-lower corner.',
  geo: () => { const L = [[sideExtrude(RCOV, RC_X0, RC_X1, 14), M.alu]];
    L.push(...letters('YAMAHA', 26, 2.4, v3(RC_X1 + 0.6, 4, -56), v3(0, 0, -1), v3(0, 1, 0), M.alu));
    // oil-level gauge (dipstick) and tacho-drive boss at the top rear
    L.push([xf(cyl(12, 10, 32), v3(RC_X1 - 26, 116, -150), qFromY(Y)), M.black], [xf(cyl(7, 12, 24), v3(RC_X1 - 26, 125, -150), qFromY(Y)), M.black]);
    L.push([xf(cyl(8, 26, 24), v3(RC_X1 - 30, 112, -40), qFromY(v3(0.3, 1, 0.3))), M.aluCast]);
    for (let i = 0; i < 16; i++) { const k = Math.floor((i + 0.3) / 16 * RCOV.length); const [z, y] = RCOV[k]; const d = v3(0, y + 4, z + 50); const pp = v3(RC_X1 - 3, y, z).sub(v3(0, d.y, d.z).normalize().multiplyScalar(10)); pp.x = RC_X1 - 3; L.push(...screwHead(pp, XV, 3.6)); }
    return L; } });
part({ id: 'cct', name: 'Cam-chain tensioner (spring-loaded)', sys: 'valvetrain', specs: ['camchain'], explodeVec: v3(0, 20, -110),
  fn: 'Spring-loaded tensioner at the back of the cylinder. Its spring pushes a rod against the rear chain guide to keep the single-row cam chain taut; a lock bolt stops it backing off.',
  geo: () => { const p = onAx(150, -66, 0), d = FWD.clone().negate(); return [[xf(cyl(11, 34, 20), p.clone().add(d.clone().multiplyScalar(17)), qFromY(d)), M.aluCast], [xf(cyl(6, 12, 6), p.clone().add(d.clone().multiplyScalar(40)), qFromY(d)), M.zinc]]; } });

// ---- Crankshaft (built-up, 360°) & rods
part({ id: 'crank', name: 'Crankshaft assembly (built-up, 360°)', sys: 'bottom', specs: ['crank', 'crankpin', 'crankwidth'], explodeVec: v3(0, -20, 80),
  fn: 'Built-up crankshaft (wheel-pair width C = 66 mm, overall width D = 186 mm): four crank wheels (crank 1 L/R and crank 2 L/R) pressed onto two 26 mm crank pins, with the cam-chain sprocket in the middle. Both crank pins are in line (360°), so the two pistons rise and fall together and the cylinders fire once every crank revolution, alternately. It runs on roller and ball main bearings.',
  geo: () => { const L = [];
    const wheels = [[-93, -71], [-49, -27], [27, 49], [71, 93]];   // C = 66 mm per wheel pair, D = 186 mm overall (service manuals)
    wheels.forEach(([x0, x1], i) => {
      // flywheel disc, with the crank pin passing through at +Y*R; counterweight is the part opposite the pin
      const g = cylX(84, x0, x1, 0, 0, 96); L.push([g, M.forged]);
      const rim = cylX(85, x0 + 3, x1 - 3, 0, 0, 96); L.push([rim, M.steel]);
      // crank-pin boss
      L.push([cylX(24, x0 - 1, x1 + 1, R, 0, 32), M.forged]);
    });
    cylNames.forEach(c => { const x = CX[c]; L.push([cylX(13, x - 32.5, x + 32.5, R, 0, 48), M.steel]); });   // crank pins 26 mm OD x 65 mm
    // centre section carrying the cam-chain sprocket
    L.push([cylX(24, -27, 27, 0, 0, 48), M.steel]);
    // main journals / shaft ends
    L.push([cylX(16, -184, -93, 0, 0, 48), M.steel], [cylX(15, 93, 172, 0, 0, 48), M.steel]);
    // main bearings (drawn): roller left & centre, ball right
    [-104, -18, 18].forEach(x => L.push([latheX([[22, -8.5], [34, -8.5], [34, 8.5], [22, 8.5]], x, 0, 0, 48), M.dark]));   // 32x68x17 roller mains
    L.push([latheX([[15, -9.5], [35, -9.5], [35, 9.5], [15, 9.5]], 104, 0, 0, 48), M.dark]);   // 30x70x19 ball main (right end)
    return L; } });
part({ id: 'cam-drive-sprocket', name: 'Cam-chain sprocket, 18T (centre of crank)', sys: 'valvetrain', specs: ['camchain'], explodeVec: v3(0, -40, 100),
  fn: '18-tooth sprocket in the centre of the crankshaft. It drives the 106-link Tsubakimoto BF05M cam chain up to the 36-tooth sprocket on the camshaft (36/18 = 2.000), so the cam turns at half crank speed.',
  geo: () => [[xf(sprocketGeo(22.3, 7, 18), v3(0, 0, 0)), M.steel]] });
part({ id: 'prim-drive', name: 'Primary drive gear, 27T (right crank end)', sys: 'clutch', specs: ['prim'], explodeVec: v3(120, 0, 50),
  fn: 'Spur gear keyed to the right end of the crankshaft. It drives the 72-tooth primary driven gear / clutch housing (72/27 = 2.666:1).',
  geo: () => [[xf(gearGeo(31, 18, 27, 2.4), v3(160, 0, 0)), M.steel]] });
part({ id: 'oil-pump-drive', name: 'Oil-pump drive gear (crank)', sys: 'oil', specs: ['oilpump'], explodeVec: v3(90, -30, 60),
  fn: 'Spur gear on the right side of the crankshaft that drives the trochoid oil pump.',
  geo: () => [[xf(gearGeo(24, 9, 22, 1.6), v3(140, 0, 0)), M.steel]] });
cylNames.forEach(c => {
  part({ id: `rod-${c}`, name: `Connecting rod, ${nm(c)}`, sys: 'bottom', specs: ['rod', 'bigend', 'smallend'], explodeVec: v3(c === 'R' ? 60 : -60, -40, 130),
    fn: 'Forged 447-type connecting rod, 130 mm centre-to-centre, with a needle-roller big-end bearing on the 26 mm crank pin. The small end takes the 20 mm piston pin. (Early 256-type rods were 136 mm.)',
    geo: () => { const L = [];
      const big = new THREE.TorusGeometry(22, 5, 10, 36); big.rotateY(Math.PI / 2); L.push([big, M.forged]);
      const sm = new THREE.TorusGeometry(14, 4.5, 10, 28); sm.rotateY(Math.PI / 2); sm.translate(0, D.rod, 0); L.push([sm, M.forged]);
      const beam = new THREE.BoxGeometry(16, D.rod - 40, 10); beam.translate(0, D.rod / 2, 0); L.push([beam, M.forged]);
      const fl = new THREE.BoxGeometry(16, D.rod - 46, 3); [-7, 7].forEach(z => L.push([fl.clone().translate(0, D.rod / 2, z), M.forged]));
      return L; } });
  part({ id: `piston-${c}`, name: `Piston, ${nm(c)}`, sys: 'top', specs: ['piston', 'bore', 'cr'], explodeVec: v3(0, 250, 90), explodeAx: 1,
    fn: 'Aluminium piston, 75 mm nominal, slightly domed with valve pockets, three rings (barrel-faced top ring 1.2 mm, taper second ring 1.5 mm, oil ring with expander 2.8 mm). Piston-skirt clearance 0.050-0.055 mm.',
    geo: () => { const r = 37.47, top = D.compH, L = [];
      L.push([lathe([[0, top + 3.6], [24, top + 3.0], [35, top + 0.8], [r, top - 1], [r, top - 24], [r - 0.6, top - 52], [r - 2, top - 53], [r - 2, top - 26], [0, top - 26]], 64), M.aluCast]);
      [9, 14.5, 21].forEach(d => L.push([xf(new THREE.TorusGeometry(r - 0.4, 0.9, 6, 64).rotateX(Math.PI / 2), v3(0, top - d, 0)), M.dark]));
      L.push([cylX(12, -28, 28, 0, 0, 24), M.aluCast]); return L; } });
  [['top', 'top compression ring (barrel, 1.2 mm)', 9, M.steel], ['second', 'second compression ring (taper, 1.5 mm)', 14.5, M.dark], ['oil', 'oil-control ring (with expander, 2.8 mm)', 21, M.steel]].forEach(([k, label, d, mat], i) =>
    part({ id: `ring-${k}-${c}`, name: `Piston ring: ${label}, ${nm(c)}`, sys: 'top', specs: ['rings'], explodeVec: v3(0, 260 + i * 16, 90),
      fn: `${label[0].toUpperCase() + label.slice(1)}. Installed end gap ${i === 2 ? '0.3-0.9' : '0.2-0.4'} mm.`,
      geo: () => { const g = new THREE.TorusGeometry(37.6, i === 2 ? 1.4 : (i === 1 ? 0.9 : 0.75), 6, 64); g.rotateX(Math.PI / 2); g.scale(1, i === 2 ? 1.9 : 1.4, 1); g.translate(0, D.compH - d, 0); return [[g, mat]]; } }));
  part({ id: `pin-${c}`, name: `Piston pin & circlips, ${nm(c)}`, sys: 'top', specs: ['pin', 'smallend'], explodeVec: v3(c === 'R' ? 120 : -120, 180, 90),
    fn: 'Hollow 20 mm steel piston pin, 61 mm long, held by a circlip at each end.',
    geo: () => [[latheX([[7, -30.5], [10, -30.5], [10, 30.5], [7, 30.5]], 0, 0, 0, 24), M.steel], [cylX(10.1, -32.5, -31, 0, 0, 20), M.dark], [cylX(10.1, 31, 32.5, 0, 0, 20), M.dark]] });
});
function superPath(a, b, n, N = 96) { const p = new THREE.Path(); superPts(a, b, n, N).reverse().forEach((q, i) => i ? p.lineTo(q[0], q[1]) : p.moveTo(q[0], q[1])); return p; }
// ---- Cylinder block (one casting for both cylinders), cylinder head, head cover
// Fin counts from the reference photos: 9 barrel fins, 5 head fins, with a vertical web up the front of the barrel between the cylinders.
const FIN_W = 124, FIN_D = 72;
const PLUG_DIR = c => v3(c === 'R' ? 0.85 : -0.85, 0, 0).add(AXd.clone().multiplyScalar(0.12)).add(FWD.clone().multiplyScalar(-0.5)).normalize();
const PLUG_P = c => onAx(D.headBase + 9, 24, CX[c] + (c === 'R' ? 30 : -30));
function finStack(a0, a1, n, w, d, thick, holes, mat = M.aluCast, sq = 3.4) { const L = []; const step = (a1 - a0) / n;
  for (let i = 0; i < n; i++) { const a = a0 + (i + 0.5) * step + thick / 2;
    L.push([axPlate(superPts(w, d, sq, 88), thick, a, holes(), Math.min(1.3, thick / 2 - 0.1)), mat]);
    // polished fin lip (detail: hidden by LOD at a distance)
    L.push([axPlate(superPts(w + 0.5, d + 0.5, sq, 88), thick * 0.55, a - thick * 0.22, [superPath(w - 3, d - 3, sq, 88)], 0.2), M.edge, 'd']); }
  return L; }
const boreHoles = (r = 37.5) => () => [circlePath(r, CX.R, 0, 48), circlePath(r, CX.L, 0, 48), (() => { const p = new THREE.Path(); roundedRectPts(24, 50, 9).forEach((q, i) => i ? p.lineTo(q[0], q[1]) : p.moveTo(q[0], q[1])); return p; })()];
part({ id: 'cyl-block', name: 'Cylinder block (twin, finned)', sys: 'top', specs: ['bore', 'cylmat', 'cylbore', 'pitch', 'deck', 'incline'], explodeVec: v3(0, 150, 50),
  fn: 'One aluminium casting for both cylinders with cast-in cast-iron sleeves (75.00 mm bore, +0.02/0), about 120 mm apart. Nine deep horizontal cooling fins run around both barrels, a vertical web stiffens the front between them, and the cam-chain tunnel runs up the middle. The top deck is about 205.7 mm (8.1 in) above the crank centreline. Held down with the head by long studs from the crankcase.',
  geo: () => { const L = [];
    L.push(...finStack(D.deck + 8, D.cylTop - 6, 9, FIN_W, FIN_D, 3.2, boreHoles()));
    cylNames.forEach(c => { L.push([xf(lathe([[40, D.deck], [46, D.deck], [46, D.cylTop], [40, D.cylTop]], 64), v3(CX[c], 0, 0)).applyQuaternion(qFromY(AXd)), M.aluCast]);
      L.push([xf(lathe([[37.5, D.deck - 6], [40.2, D.deck - 6], [40.2, D.cylTop], [37.5, D.cylTop]], 64), v3(CX[c], 0, 0)).applyQuaternion(qFromY(AXd)), M.iron || M.dark]); });
    // centre web (front and back) and cam-chain tunnel walls
    [1, -1].forEach(s => L.push([between(l => roundedBox(10, l, 2 * FIN_D * 0.0 + 18, 3), onAx(D.deck + 6, s * (FIN_D - 9), 0), onAx(D.cylTop - 4, s * (FIN_D - 9), 0)), M.aluCast]));
    L.push([axPlate(superPts(FIN_W - 6, FIN_D - 4, 3.4, 112), 8, D.deck + 8, boreHoles()(), 1.5), M.aluCast]);
    L.push([axPlate(superPts(FIN_W - 8, FIN_D - 6, 3.4, 112), 6, D.cylTop, boreHoles()(), 1.5), M.aluCast]);
    // stud bosses at the corners
    [[-1, -1], [-1, 1], [1, -1], [1, 1]].forEach(([sx, sw]) => [CX.R, CX.L].forEach(cx => L.push([between(l => cyl(5.5, l, 20), onAx(D.deck, sw * 36, cx + sx * 36), onAx(D.cylTop, sw * 36, cx + sx * 36)), M.aluCast])));
    return L; } });
part({ id: 'base-gasket', name: 'Cylinder base gasket', sys: 'top', specs: [], explodeVec: v3(0, 100, 30),
  fn: 'Gasket between the crankcase deck and the cylinder block, with O-rings around the cylinder-stud sleeves.',
  geo: () => [[axPlate(superPts(FIN_W - 10, FIN_D - 8, 3.4, 112), 0.8, D.deck, [circlePath(40.5, CX.R, 0, 48), circlePath(40.5, CX.L, 0, 48)], 0.1), M.gasket]] });
part({ id: 'head-gasket', name: 'Cylinder head gasket', sys: 'head', specs: ['hgasket'], explodeVec: v3(0, 190, 60),
  fn: 'Head gasket between the cylinder block and the cylinder head, 1.2 mm thick.',
  geo: () => [[axPlate(superPts(FIN_W - 10, FIN_D - 8, 3.4, 112), 1.2, D.cylTop + 1.2, [circlePath(38.5, CX.R, 0, 48), circlePath(38.5, CX.L, 0, 48)], 0.1), M.gasket]] });
part({ id: 'head', name: 'Cylinder head', sys: 'head', specs: ['head', 'valves', 'chamber', 'type', 'vangle'], explodeVec: v3(0, 240, 70),
  fn: 'Aluminium SOHC head with two valves per cylinder at a 76° included angle: intake ports at the back to the twin Mikuni carbs, exhaust ports at the front. Dome + squish combustion chambers (44.18 cc with N-7Y plug). Five cooling fins; the spark plugs screw in from the outer sides. The single camshaft runs across the top of the head; the cam chain comes up through the centre tunnel.',
  geo: () => { const L = [];
    L.push(...finStack(D.headBase + 6, D.headTop - 24, 5, FIN_W + 6, FIN_D + 16, 3.4, () => [circlePath(13, 0, 0, 24)]));
    L.push([axPlate(superPts(FIN_W + 2, FIN_D + 20, 3.0, 112), 24, D.headTop, [], 4), M.aluCast]);
    L.push([axPlate(superPts(FIN_W - 2, FIN_D + 4, 3.2, 112), 7, D.headBase + 7, boreHoles(38.5)(), 1.5), M.aluCast]);
    // core between the fins (port walls, chambers)
    L.push([axPlate(superPts(FIN_W - 14, FIN_D - 2, 3.0, 96), D.headTop - 24 - D.headBase - 6, D.headTop - 24, [], 1), M.aluCast]);
    cylNames.forEach(c => { const x = CX[c];
      // exhaust port (front) with stud flange face
      const ex = onAx(D.headBase + 40, 62, x), exO = onAx(D.headBase + 36, 100, x); L.push([between(l => cyl(22, l, 40), ex, exO), M.aluCast]);
      L.push([between(l => roundedBox(70, l, 34, 6), exO, exO.clone().add(FWD.clone().multiplyScalar(5))), M.aluCast]);
      [-27, 27].forEach(dx => { const s = exO.clone().add(v3(dx, 0, 0)); L.push([between(l => cyl(4, l, 12), s, s.clone().add(FWD.clone().multiplyScalar(18))), M.steel, 'd']); });
      // intake port (rear)
      const inn = onAx(D.headBase + 32, -60, x), inO = onAx(D.headBase + 22, -102, x);   // port falls toward the carbs L.push([between(l => cyl(23, l, 40), inn, inO), M.aluCast]);
      L.push([between(l => cyl(30, l, 40), inO, inO.clone().add(FWD.clone().multiplyScalar(-6))), M.aluCast]);
      // spark-plug boss through the fins on the outer side
      const pp = PLUG_P(c), pd = PLUG_DIR(c); L.push([between(l => cyl(13, l, 32), pp.clone().addScaledVector(pd, -6), pp.clone().addScaledVector(pd, 30)), M.aluCast]);
    });
    return L; } });
// head cover (rocker cover), with the four tappet covers
function triPts(r, rr = 6) { const ctrl = []; for (let i = 0; i < 3; i++) { const a = Math.PI / 2 + i * 2 * Math.PI / 3; ctrl.push([Math.cos(a) * r, Math.sin(a) * r]); const b = a + Math.PI / 3; ctrl.push([Math.cos(b) * r * 0.62, Math.sin(b) * r * 0.62]); } return smoothOutline(ctrl, 72); }
part({ id: 'cam-cover', name: 'Cylinder head cover (with tappet covers)', sys: 'head', specs: ['type', 'lash'], explodeVec: v3(0, 340, 60),
  fn: 'Cast cover over the camshaft and the four rocker arms. Four tappet covers, one over each valve adjuster (front = exhaust, back = intake), come off to set the valve clearance (cold: IN 0.10 mm, EX 0.15 mm). Three are triangular three-bolt caps; the left exhaust cover is square. Chrome acorn nuts hold the cover and head down on the long studs.',
  geo: () => { const L = []; const a0 = D.coverBase, a1 = D.coverTop;
    L.push([axPlate(superPts(FIN_W, FIN_D + 22, 3.0, 112), a1 - a0 - 16, a1 - 16, [], 7), M.aluCast]);
    L.push([axPlate(superPts(FIN_W - 22, FIN_D + 6, 2.8, 112), 18, a1, [], 7), M.aluCast]);
    // tappet covers on the front and back faces, one per valve
    cylNames.forEach(c => [1, -1].forEach(s => { const centre = onAx(a0 + 6, s * (FIN_D + 22), CX[c]); const n = FWD.clone().multiplyScalar(s);
      const square = c === 'L' && s === 1; const pts = square ? roundedRectPts(46, 46, 9) : triPts(30);
      const sh = new THREE.Shape(pts.map(p => new THREE.Vector2(p[0], p[1]))); const g = new THREE.ExtrudeGeometry(sh, { depth: 5, bevelEnabled: true, bevelThickness: 2.5, bevelSize: 2.5, bevelOffset: -2.5, bevelSegments: 4, curveSegments: 12 });
      g.applyMatrix4(new THREE.Matrix4().makeBasis(XV.clone().multiplyScalar(s), AXd.clone(), n)); g.translate(centre.x, centre.y, centre.z); L.push([g, M.alu]);
      const bp = square ? [[-16, 16], [16, 16], [16, -16], [-16, -16]] : [0, 1, 2].map(i => { const a = Math.PI / 2 + i * 2 * Math.PI / 3; return [Math.cos(a) * 22, Math.sin(a) * 22]; });
      bp.forEach(([bx, by]) => L.push(...bolt(centre.clone().add(XV.clone().multiplyScalar(s * bx)).add(AXd.clone().multiplyScalar(by)).addScaledVector(n, 9), n, 4.2, 4.5, M.chrome))); }));
    // chrome acorn nuts on the long head studs, on the shoulder of the cover (8)
    const edge = (a, b, n, x) => b * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(x) / a, n)), 1 / n);
    [[-1, -1], [-1, 1], [1, -1], [1, 1]].forEach(([sx, sw]) => [CX.R, CX.L].forEach(cx => { const x = cx + sx * 34; const w = (edge(FIN_W - 22, FIN_D + 6, 2.8, x) + edge(FIN_W, FIN_D + 22, 3.0, x) - 7) / 2; L.push(...acornNut(onAx(a1 - 16, sw * w, x), AXd, 6.5)); }));
    // breather on the back
    const bp = onAx(a0 + 30, -FIN_D - 34, 20); L.push([xf(roundedBox(60, 44, 30, 8), bp), M.aluCast]);
    return L; } });
// side covers of the head: contact-breaker (points) cover on the left, ignition-advance cover on the right (polished domes)
const CAM_AX = D.headBase + 62;
function domeCover(side, rBase, nScrews, mat) { const s = side === 'R' ? 1 : -1; const p = onAx(CAM_AX, 0, s * (FIN_W + 4)); const L = [];
  const base = latheX([[0, 0], [rBase + 4, 0], [rBase + 5, 3], [rBase + 3, 14], [0, 14]], 0, 0, 0, 96); const dome = latheX([[rBase, 0], [rBase - 1, 5], [rBase * 0.86, 12], [rBase * 0.6, 17.5], [rBase * 0.3, 20], [0, 20.6]], 0, 0, 0, 96);
  [base, dome].forEach((g, i) => { if (s < 0) g.applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1)); g.translate(p.x + s * (i ? 14 : 0), p.y, p.z); L.push([g, i ? mat : M.aluCast]); });
  for (let i = 0; i < nScrews; i++) { const a = i / nScrews * Math.PI * 2 + 0.5; const q = v3(p.x + s * 15.5, p.y, p.z).add(AXd.clone().multiplyScalar(Math.cos(a) * (rBase - 4))).add(FWD.clone().multiplyScalar(Math.sin(a) * (rBase - 4))); L.push(...screwHead(q, XV.clone().multiplyScalar(s), 3.4)); }
  return L; }
part({ id: 'breaker-housing', name: 'Contact-breaker (points) cover & housing, left side of head', sys: 'ignition', specs: ['ign', 'points'], explodeVec: v3(-150, 60, 0),
  fn: 'Polished domed cover (three screws) over the two contact-breaker point sets and condensers on the left end of the camshaft. Pre-1980 XS650s use battery-and-points ignition; each cylinder has its own points and coil. Point gap 0.30-0.40 mm.',
  geo: () => domeCover('L', 40, 3, M.alu) });
part({ id: 'advance-housing', name: 'Ignition-advance cover & housing, right side of head', sys: 'ignition', specs: ['ign', 'timing'], explodeVec: v3(150, 60, 0),
  fn: 'Polished domed cover on the right end of the camshaft over the centrifugal ignition-advance governor. Static timing is 15° BTDC at 1,200 rpm.',
  geo: () => domeCover('R', 36, 2, M.alu) });
// ---- Valvetrain: single overhead cam between two rocker shafts (IN 36/68, EX 68/36, lobe lift 7.99/8.03 mm, rocker ratio 1.210)
const VLEN = 92;
const CAM_A = D.headBase + 62;          // camshaft axis height along the cylinder axis
const ROCK_A = CAM_A - 4, ROCK_W = 36;   // rocker-shaft position: axial, and offset front/back
function valveDir(kind) { const s = kind === 'ex' ? 1 : -1; return AXd.clone().multiplyScalar(Math.cos(D.vAngle)).add(FWD.clone().multiplyScalar(s * Math.sin(D.vAngle))); }
function valveSeat(c, kind) { const s = kind === 'ex' ? 1 : -1; return onAx(D.headBase + 4, s * 17, CX[c]); }
const CAMC = onAx(CAM_A, 0, 0);
function rockerCentre(kind) { const s = kind === 'ex' ? 1 : -1; return onAx(ROCK_A, s * ROCK_W, 0); }
D.vAngle = 38 * DEG; // half of the 76° included valve angle (xs650.com 'deck height' thread; not published by Yamaha)
function camLobePts(base, lift, durDeg) { // cam profile in (z,y) with the nose on -Y; dur in cam degrees
  const pts = [], half = durDeg / 2 * DEG; for (let i = 0; i < 96; i++) { const a = i / 96 * Math.PI * 2; let d = Math.atan2(Math.sin(a), -Math.cos(a));
    const k = Math.abs(d) < half ? Math.pow(Math.cos(d / half * Math.PI / 2), 2) : 0; const r = base + lift * k; pts.push([Math.sin(a) * r, Math.cos(a) * r]); } return pts; }
const CAM_BASE = 16;
part({ id: 'cam', name: 'Camshaft (SOHC, centre cam-chain drive)', sys: 'valvetrain', specs: ['cam', 'camdims', 'timing_valve'], explodeVec: v3(0, 300, 30),
  fn: 'Single overhead camshaft running across the head on four ball bearings, driven at its centre by the cam chain from the middle of the crank (36/18). Each cylinder has an intake and an exhaust lobe; the lobes push the rocker arms. Lobe lift ("C"): intake 7.991 mm, exhaust 8.030 mm. The left end drives the contact breakers, the right end the advance governor.',
  geo: () => { const L = [[cylX(12, -150, 150, 0, 0, 28), M.steel]];
    cylNames.forEach(c => ['in', 'ex'].forEach(kind => { const ev = kind === 'in' ? D.camIn : D.camEx; const durCam = (ev.close - ev.open) / 2;
      const g = sideExtrude(camLobePts(CAM_BASE, kind === 'in' ? D.lobeIn : D.lobeEx, durCam), -7, 7, 0.5);
      // orient lobe nose: intake lobes face rearward rocker, exhaust forward; phase between the two cylinders differs by 180 cam degrees
      const off = (c === 'L' ? Math.PI : 0) + (kind === 'in' ? Math.PI : 0);
      g.rotateX(off);
      g.translate(CX[c] + (kind === 'in' ? -11 : 11), 0, 0); L.push([g, M.steel]); }));
    L.push([xf(sprocketGeo(44.5, 8, 36), v3(0, 0, 0)), M.steel]);
    [-120, -30, 30, 120].forEach(x => L.push([cylX(12.5, x - 4, x + 4, 0, 0, 28), M.chrome]));
    return L; } });
part({ id: 'cam-chain', name: 'Cam chain (Tsubakimoto BF05M, 106 links)', sys: 'valvetrain', specs: ['camchain'], explodeVec: v3(0, 180, 0),
  fn: 'Single-row roller chain, 7.774 mm pitch, 106 links, from the 18T sprocket in the centre of the crank up the centre tunnel to the 36T cam sprocket (2:1).',
  geo: () => { const x = 0, pts = [];
    const arc = (c, r, a0, a1, n) => { for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; pts.push(v3(x, c.y + Math.cos(a) * r, c.z + Math.sin(a) * r)); } };
    arc(v3(0, 0, 0), 25, Math.PI * 0.5, Math.PI * 1.5, 14); arc(CAMC, 47, -Math.PI * 0.5, Math.PI * 0.5, 14);
    return [[tube([...pts, pts[0]], 2.6, 200, 6), M.dark]]; } });
part({ id: 'chain-guides', name: 'Cam-chain guides (front fixed, rear tensioner)', sys: 'valvetrain', specs: ['camchain'], explodeVec: v3(0, 160, 40),
  fn: 'Rubber-faced guides on both runs of the cam chain. The front guide is fixed; the rear guide is pressed by the spring-loaded tensioner.',
  geo: () => [[between(l => new THREE.BoxGeometry(12, l, 7), onAx(36, 30, 0), onAx(CAM_A - 20, 52, 0)), M.plastic], [between(l => new THREE.BoxGeometry(12, l, 7), onAx(36, -30, 0), onAx(CAM_A - 20, -52, 0)), M.plastic]] });
['in', 'ex'].forEach(kind => {
  const s = kind === 'ex' ? 1 : -1, label = kind === 'in' ? 'Intake' : 'Exhaust';
  part({ id: `rocker-shaft-${kind}`, name: `${label} rocker-arm shaft`, sys: 'valvetrain', specs: ['rocker'], explodeVec: v3(0, 300, s * 110),
    fn: `${label} rocker shaft, 15 mm diameter, running across the head ${kind === 'in' ? 'behind' : 'in front of'} the camshaft. Pressure-fed oil lubricates the rocker arms through it.`,
    geo: () => [[cylX(7.5, -140, 140, 0, 0, 24), M.steel]] });
  cylNames.forEach(c => {
    part({ id: `rocker-${kind}-${c}`, name: `${label} rocker arm, ${nm(c)}`, sys: 'valvetrain', specs: ['rocker'], explodeVec: v3(0, 320, s * 140),
      fn: `${label} rocker arm. The cam lobe lifts the cam-side pad and the other end pushes the valve through a square-headed adjuster screw and lock nut. Rocker lift ratio X:Y = 40 mm : 48.41 mm (about 1.21:1). Valve clearance (cold): intake 0.10 mm, exhaust 0.15 mm.`,
      geo: () => { const L = [];
        // rocker in (w, axial) plane: from cam side (w=-s*ROCK_W relative) to valve side
        const hub = new THREE.TorusGeometry(11, 4.5, 10, 28); hub.rotateY(Math.PI / 2); L.push([hub, M.forged]);
        const armCam = new THREE.BoxGeometry(12, 9, ROCK_W - 6); armCam.translate(0, -7, -s * (ROCK_W / 2)); L.push([armCam, M.forged]);
        const pad = xf(cyl(7, 6, 16), v3(0, -12, -s * (ROCK_W - 4)), qFromY(Y.clone().negate())); L.push([pad, M.steel]);
        const vEnd = valveTopLocal(kind);  // valve-side end in rocker-local coords (w, axial)
        const armV = between(l => new THREE.BoxGeometry(12, 9, l), v3(0, 0, 0), vEnd); L.push([armV, M.forged]);
        const adj = between(l => cyl(3.5, l, 6), vEnd.clone().add(v3(0, 8, 0)), vEnd.clone().add(v3(0, -14, 0))); L.push([adj, M.zinc]);
        const nut = xf(cyl(6, 4, 6), vEnd.clone().add(v3(0, 8, 0)), qFromY(Y)); L.push([nut, M.zinc]);
        return L; } });
  });
});
function valveTopLocal(kind) { const s = kind === 'ex' ? 1 : -1; const rc = rockerCentre(kind); const vt = valveTop('R', kind);
  const d = vt.clone().sub(rc); return v3(0, d.dot(AXd), d.dot(FWD)); }
function valveTop(c, kind) { return valveSeat(c, kind).add(valveDir(kind).clone().multiplyScalar(VLEN)); }
cylNames.forEach(c => ['in', 'ex'].forEach(kind => {
  const label = kind === 'in' ? 'intake' : 'exhaust', s = kind === 'ex' ? 1 : -1;
  part({ id: `valve-${kind}-${c}`, name: `Valve, retainer & cotters, ${label}, ${nm(c)}`, sys: 'valvetrain', specs: ['valves', 'stem'], explodeVec: valveDir(kind).multiplyScalar(-100).add(v3(0, 60, 0)),
    fn: `${label[0].toUpperCase() + label.slice(1)} valve, ${kind === 'in' ? '41' : '35'} mm head, 8 mm stem. Seat width 1.3 mm. The valve angle and length are drawn (not published).`,
    geo: () => { const r = (kind === 'in' ? D.valveIn : D.valveEx) / 2; return [[lathe([[4, VLEN - 14], [11, VLEN - 9], [11, VLEN - 6], [4, VLEN - 6]], 24), M.zinc], [lathe([[0, 0], [r - 1, 0], [r, 1.2], [r - 2.5, 3.5], [5, 9], [4, 16], [4, VLEN - 6], [3.6, VLEN - 5.5], [4, VLEN - 4], [4, VLEN], [0, VLEN]], 32), M.steel]]; } });
  part({ id: `spring-${kind}-${c}`, name: `Valve springs (inner + outer), ${label}, ${nm(c)}`, sys: 'valvetrain', specs: ['vspring'], explodeVec: valveDir(kind).multiplyScalar(90).add(v3(0, 80, 0)),
    fn: 'Double valve springs: inner free length 42 mm, outer 42.55 mm; installed length (valve closed) 35 mm inner, 37 mm outer.',
    geo: () => [[helix(14, 0, 36, 4.25, 2.1), M.spring], [helix(9.7, 0, 35, 6, 1.45), M.spring]] });
}));
cylNames.forEach(c => part({ id: `plug-${c}`, name: `Spark plug & cap, ${nm(c)}`, sys: 'ignition', specs: ['plug'], explodeVec: PLUG_DIR(c).multiplyScalar(140).add(v3(0, 40, 0)),
  fn: 'NGK BP7ES or Champion N-7Y, gap 0.7-0.8 mm. It screws into the outer side of the head, angled up and back, and the plug cap and lead stick out to the side (as in the reference photos).',
  geo: () => { const L = [[lathe([[0, -2], [3, -2], [3, 0], [7, 0], [7, 18], [8, 18], [8, 26], [5, 26], [5, 40], [3, 40], [3, 46], [0, 46]], 32), M.ceramic], [xf(cyl(9.5, 10, 6), v3(0, 22, 0)), M.steel], [lathe([[0, 38], [9, 38], [10.5, 46], [10, 74], [8, 80], [0, 82]], 32), M.rubber]];
    const lead = tube([v3(0, 80, 0), v3(0, 100, 0), v3(0, 118, -12), v3(0, 130, -40)], 3.5, 24, 10); L.push([lead, M.black]);
    const dir = PLUG_DIR(c); const p = PLUG_P(c);
    L.forEach(([g]) => { g.applyQuaternion(qFromY(dir)); g.translate(p.x, p.y, p.z); }); return L; } }));
// ======================= PRIMARY DRIVE, WET MULTI-PLATE CLUTCH, 5-SPEED GEARBOX, SHIFTER, FRONT SPROCKET =======================
// Gear radii sized so meshing pairs meet at the MS-DS centre distance.
const GCD = Math.hypot(MS.y - DS.y, MS.z - DS.z);
const GR = 2.2; // module-ish: radius = GR * teeth
function meshRadii(t1, t2) { const k = GCD / (t1 + t2); return [t1 * k, t2 * k]; }
// primary: crank (0,0) to MS
const PCD = Math.hypot(MS.y, MS.z);
const PRIM = (() => { const k = PCD / (27 + 72); return { drive: 27 * k, driven: 72 * k }; })();

part({ id: 'clutch-housing', name: 'Primary driven gear, 72T & clutch housing', sys: 'clutch', specs: ['prim', 'clutch'], explodeVec: v3(120, 0, -40), basePos: MS.clone(),
  fn: 'The 72-tooth primary driven gear is the clutch housing (outer basket). It is driven by the 27-tooth gear on the crank (72/27 = 2.666:1) and carries the 7 friction plates.',
  geo: () => { const L = [[xf(gearGeo(PRIM.driven, 16, 72, 2.4), v3(150, 0, 0)), M.steel]];
    L.push([latheX([[PRIM.driven - 14, -26], [PRIM.driven - 2, -26], [PRIM.driven - 2, -8], [PRIM.driven - 14, -8]], 150, 0, 0, 64), M.steel]);
    for (let i = 0; i < 12; i++) { const a = i / 12 * Math.PI * 2; const g = new THREE.BoxGeometry(30, 8, 5); g.translate(140, Math.cos(a) * (PRIM.driven - 8), Math.sin(a) * (PRIM.driven - 8)); g.rotateX(a); L.push([g, M.steel]); }
    return L; } });
part({ id: 'clutch-plates', name: 'Clutch friction plates (7) & steel plates (6)', sys: 'clutch', specs: ['clutchplates'], explodeVec: v3(170, 0, -60), basePos: MS.clone(),
  fn: 'Wet multi-plate clutch: 7 friction plates (3 mm) and 6 steel plates (1.4 mm) stacked alternately, running in engine oil. Six clutch springs (free length 34.6 mm) clamp the pack.',
  geo: () => { const L = []; for (let i = 0; i < 13; i++) { const fr = i % 2 === 0; L.push([latheX([[34, 0], [PRIM.driven - 16, 0], [PRIM.driven - 16, fr ? 3 : 1.4], [34, fr ? 3 : 1.4]], 124 + i * 3.2, 0, 0, 48), fr ? M.copper : M.steel]); } return L; } });
part({ id: 'clutch-boss', name: 'Clutch boss & pressure plate', sys: 'clutch', specs: ['clutch'], explodeVec: v3(210, 0, -80), basePos: MS.clone(),
  fn: 'Inner clutch hub splined to the transmission main axle, and the pressure plate held by the six springs. The clutch is released by a push-rod through the main axle (inner push type, screw push system).',
  geo: () => { const L = [[latheX([[14, -30], [40, -30], [40, 12], [14, 12]], 140, 0, 0, 48), M.aluCast], [latheX([[20, 0], [PRIM.driven - 18, 0], [PRIM.driven - 18, 6], [20, 6]], 168, 0, 0, 48), M.aluCast]];
    for (let i = 0; i < 6; i++) { const a = i / 6 * Math.PI * 2; const g = helix(6, 0, 20, 6, 1.3); g.rotateZ(-Math.PI / 2); g.translate(174, Math.cos(a) * 50, Math.sin(a) * 50); L.push([g, M.spring]); L.push([cylX(8, 192, 197, Math.cos(a) * 50, Math.sin(a) * 50, 6), M.zinc]); }
    return L; } });

// ---- Gearbox: main axle (input) and drive axle (output)
const GX = { 2: -60, 3: -30, 4: 0, 5: 30, 1: 60 }; // axial positions of gear pairs (drawn)
const TEETH = { 1: [13, 32], 2: [17, 27], 3: [20, 26], 4: [21, 23], 5: [23, 22] };
part({ id: 'main-axle', name: 'Transmission main axle (input) with 1st-5th pinion gears', sys: 'gearbox', specs: ['trans', 'gears'], explodeVec: v3(0, 40, -140), basePos: MS.clone(),
  fn: 'Input shaft of the constant-mesh 5-speed gearbox. The clutch drives it. The 1st pinion (13T) is cut into the shaft; 2nd 17T, 3rd 20T, 4th 21T, 5th 23T. Always meshed with the wheel gears on the drive axle.',
  geo: () => { const L = [[cylX(12, -130, 150, 0, 0, 24), M.steel]];
    Object.entries(TEETH).forEach(([g, [tm]]) => { const [rm] = meshRadii(tm, TEETH[g][1]); L.push([xf(gearGeo(rm, 16, tm, 2.2), v3(GX[g], 0, 0)), M.steel]); });
    return L; } });
part({ id: 'drive-axle', name: 'Transmission drive axle (output) with 1st-5th wheel gears', sys: 'gearbox', specs: ['trans', 'gears', 'sec'], explodeVec: v3(0, -50, -170), basePos: DS.clone(),
  fn: 'Output shaft of the gearbox. Wheel gears: 1st 32T, 2nd 27T, 3rd 26T, 4th 23T, 5th 22T. Ratios: 1st 2.461, 2nd 1.588, 3rd 1.300, 4th 1.095, 5th 0.956. The 17T front drive sprocket is on its left end.',
  geo: () => { const L = [[cylX(13, -150, 120, 0, 0, 24), M.steel]];
    Object.entries(TEETH).forEach(([g, [tm, tw]]) => { const [, rw] = meshRadii(tm, tw); L.push([xf(gearGeo(rw, 15, tw, 2.2), v3(GX[g], 0, 0)), M.forged]); });
    return L; } });
part({ id: 'front-sprocket', name: 'Drive sprocket, 17T (front, 530 chain)', sys: 'drive', specs: ['sec'], explodeVec: v3(-170, -30, -60), basePos: DS.clone(),
  fn: '17-tooth front sprocket on the left end of the drive axle, driving the rear wheel through a 530 chain. Secondary reduction 34/17 = 2.0.',
  geo: () => [[xf(sprocketGeo(43, 8, 17), v3(-160, 0, 0)), M.steel]] });
part({ id: 'shift-drum', name: 'Shift cam (drum) & shift forks', sys: 'gearbox', specs: ['shift'], explodeVec: v3(0, -90, -110),
  fn: 'Cam-drum shift mechanism, return type: the shift pedal turns the change shaft, which indexes the drum; three shift forks follow the drum grooves and slide the gears.',
  geo: () => { const P = v3(0, -70, -160); const L = [[cylX(24, -100, 100, P.y, P.z, 40), M.steel]];
    for (let i = 0; i < 3; i++) { const g = new THREE.TorusGeometry(24.5, 1.6, 6, 40); g.rotateY(Math.PI / 2); g.translate(-60 + i * 60, P.y, P.z); L.push([g, M.dark]); }
    [-50, 10, 70].forEach(x => { L.push([xf(roundedBox(8, 70, 10, 2), v3(x, P.y + 50, P.z + 6)), M.steel]); });
    return L; } });
part({ id: 'shift-shaft', name: 'Change shaft, shift pedal & return spring', sys: 'gearbox', specs: ['shift'], explodeVec: v3(-120, -60, 60),
  fn: 'Change shaft through the left side of the case with the shift pedal on the left (1 down, 4 up pattern). A return spring brings the pedal back to centre after each shift.',
  geo: () => { const P = v3(0, -60, -110); const L = [[cylX(7, -230, 60, P.y, P.z, 16), M.steel]];
    L.push([between(l => roundedBox(10, l, 22, 4), v3(-232, P.y, P.z), v3(-232, P.y - 10, P.z + 110)), M.steel]);
    L.push([xf(cyl(11, 50, 16).rotateZ(Math.PI / 2), v3(-250, P.y - 10, P.z + 120)), M.rubber]);
    return L; } });
// ======================= OIL, CHARGING, STARTER, KICK STARTER, EXHAUST =======================
// Oil pump: mounted inside the right (clutch) cover, driven by a gear behind the primary drive gear on the crank; the same gear train drives the tacho (MikesXS overhaul).
const OP = v3(0, -38, -34);   // pump rotor axis (y, z): meshes with the 24 mm crank gear
part({ id: 'oil-pump', name: 'Oil pump (trochoid) & driven gear, in the right cover', sys: 'oil', specs: ['oilpump', 'oilpumploc', 'oil'], explodeVec: v3(150, -60, 0),
  fn: 'Trochoid (two-rotor) oil pump. Unusually it is mounted inside the right crankcase cover, driven by a gear behind the primary drive gear on the right end of the crank; the same drive turns the tacho cable through a worm. 1.3 L/min at 1,000 rpm; bypass valve 1.0 kg/cm². It pressure-feeds the main bearings, transmission main shaft, clutch bushing, shift-fork guide bar and rocker arms; the big ends and the rest are splash-lubricated.',
  geo: () => { const L = [[cylX(26, 152, 176, OP.y, OP.z, 64), M.aluCast], [latheX([[0, 0], [28, 0], [28, 4], [0, 4]], 176, OP.y, OP.z, 64), M.aluCast], [xf(gearGeo(26, 8, 24, 1.6), v3(140, OP.y, OP.z)), M.steel], [cylX(5, 132, 180, OP.y, OP.z, 16), M.steel]];
    for (let i = 0; i < 4; i++) { const a = i / 4 * Math.PI * 2 + 0.4; L.push(...screwHead(v3(180, OP.y + Math.cos(a) * 21, OP.z + Math.sin(a) * 21), XV, 2.6)); }
    return L; } });
part({ id: 'oil-strainer', name: 'Sump strainer (gauze) & cover', sys: 'oil', specs: ['oil', 'oilfilter'], explodeVec: v3(0, -170, 0),
  fn: 'Gauze strainer with a small magnetic plate in the bottom of the lower crankcase, behind a cover plate. The pump draws oil through it from the wet sump.',
  geo: () => [[xf(roundedBox(120, 8, 70, 3), v3(0, -104, -20)), M.zinc], [xf(roundedBox(130, 6, 80, 3), v3(0, -112, -20)), M.aluCast]] });
part({ id: 'oil-filter', name: 'Oil filter (washable gauze) & round cover, right side', sys: 'oil', specs: ['oil', 'oilfilter'], explodeVec: v3(170, -40, 60),
  fn: 'Washable wire-gauze oil filter in a chamber at the front-lower corner of the right side, behind a round polished cover held by two screws (removed first in a strip-down, cleaned in solvent and blown dry). Oil change 2.0 L; overhaul 2.5 L.',
  geo: () => { const x1 = RC_X1; const L = [];
    // gauze element: wire-mesh cylinder (fine rings) on end caps
    L.push([cylX(26, 128, x1 - 8, FILT.y, FILT.z, 48), M.dark]);
    for (let i = 0; i < 14; i++) { const x = 131 + i * ((x1 - 8 - 134) / 13); L.push([cylX(26.8, x, x + 1.1, FILT.y, FILT.z, 48), M.zinc, 'd']); }
    [128, x1 - 10].forEach(x => L.push([cylX(29, x, x + 2.5, FILT.y, FILT.z, 48), M.steel]));
    // round cover, slightly domed, two screws (about 10 and 4 o'clock)
    L.push([latheX([[0, 0], [FILT.r, 0], [FILT.r + 1, 2.5], [FILT.r - 2, 7], [FILT.r * 0.6, 9.5], [0, 10]], x1 - 1, FILT.y, FILT.z, 96), M.alu]);
    [[-0.95, 0.3], [0.95, -0.3]].forEach(([a, b]) => L.push(...screwHead(v3(x1 + 7, FILT.y + b * 30, FILT.z + a * 30 * 0.9), XV, 3.4)));
    return L; } });
// ---- Charging: AC generator on the left crank end
part({ id: 'gen-rotor', name: 'AC generator rotor', sys: 'ignition', specs: ['alt'], explodeVec: v3(-190, 0, 10),
  fn: 'Field-coil rotor on the left end of the crankshaft. It spins inside the stator and is fed by two brushes. Output 14 V, 11 A at 2000 rpm.',
  geo: () => [[latheX([[10, 0], [62, 0], [62, 36], [56, 40], [10, 40]], -186, 0, 0, 64), M.steel], [cylX(20, -196, -140, 0, 0, 24), M.steel]] });
part({ id: 'gen-stator', name: 'AC generator stator & brush holder', sys: 'ignition', specs: ['alt'], explodeVec: v3(-230, 0, 30),
  fn: 'Stator with the output windings, fixed in the left crankcase cover, plus the brush holder. Its AC goes to the rectifier (SB6B-17, Hitachi) and regulator (TL1Z-80, Hitachi; 14.5 ± 0.5 V).',
  geo: () => { const L = [[latheX([[64, 0], [78, 0], [78, 38], [64, 38]], -188, 0, 0, 64), M.dark]];
    for (let i = 0; i < 12; i++) { const a = i / 12 * Math.PI * 2; const g = new THREE.BoxGeometry(30, 10, 14); g.translate(-169, 70, 0); g.rotateX(a); L.push([g, M.copper]); }
    L.push([xf(roundedBox(18, 26, 22, 3), v3(-166, 84, 0)), M.plastic]); return L; } });
// ---- Electric starter: Hitachi S108-35 (0.5 kW, SG manual), bolted under the rear of the crankcase; reduction gears on the left beneath the
// gearbox sprocket and a crossover shaft to the Bendix on the right (MikesXS overhaul steps 15 and 18).
const ST = v3(0, -136, -150);
part({ id: 'starter-motor', name: 'Electric starter motor (Hitachi S108-35)', sys: 'ignition', specs: ['start', 'starterloc'], explodeVec: v3(0, -140, -60),
  fn: 'Hitachi S108-35 starter motor, 0.5 kW. It is bolted under the rear of the crankcase and drives a set of reduction gears on the left side beneath the gearbox sprocket; a crossover shaft carries the drive to the Bendix gear on the right, which engages the crank.',
  geo: () => { const L = [[cylX(31, -96, 44, ST.y, ST.z, 64), M.paintBlack]];
    L.push([latheX([[0, 0], [32, 0], [33, 3], [33, 10], [28, 16], [12, 19], [0, 19]], 44, ST.y, ST.z, 64), M.aluCast]);
    L.push([latheX([[0, 0], [33, 0], [34, 4], [34, 10], [0, 10]], 0, ST.y, ST.z, 64).applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1)).translate(-96, 0, 0), M.aluCast]);
    [[-1, 1], [1, -1]].forEach(([a, b]) => L.push([cylX(2.4, -104, 66, ST.y + a * 24, ST.z + b * 12, 10), M.steel, 'd']));   // through bolts
    L.push([xf(cyl(5, 12, 12), v3(10, ST.y - 34, ST.z), qFromY(Y.clone().negate())), M.copper, 'd'], [xf(cyl(9, 4, 6), v3(10, ST.y - 38, ST.z), qFromY(Y.clone().negate())), M.steel, 'd']);   // terminal
    L.push([xf(gearGeo(8, 12, 10, 1.2), v3(-112, ST.y, ST.z)), M.steel]);
    return L; } });
part({ id: 'starter-idle', name: 'Starter reduction gears & crossover shaft', sys: 'ignition', specs: ['start', 'starterloc'], explodeVec: v3(-80, -90, -40),
  fn: 'Reduction gears on the left side just beneath the gearbox sprocket, taking the drive up from the starter pinion; a crossover shaft runs across the engine to the Bendix starter gear on the right.',
  geo: () => { const g1 = v3(0, -104, -170); return [[xf(gearGeo(30, 10, 34, 1.4), v3(-112, g1.y, g1.z)), M.steel], [xf(gearGeo(12, 14, 12, 1.4), v3(-126, g1.y, g1.z)), M.steel], [cylX(7, -134, 150, g1.y, g1.z, 24), M.steel], [xf(gearGeo(16, 12, 15, 1.4), v3(150, g1.y, g1.z)), M.steel]]; } });
// ---- Kick starter (right side)
part({ id: 'kick-axle', name: 'Kick axle, kick gear & torsion spring', sys: 'ignition', specs: ['start', 'kick'], explodeVec: v3(150, -40, -120),
  fn: 'Bendix-type kick starter. The kick axle carries the kick gear and a torsion return spring; kicking swings the gear into mesh with the transmission.',
  geo: () => { const P = v3(0, -50, -80); const L = [[cylX(11, -60, 200, P.y, P.z, 24), M.steel], [xf(gearGeo(34, 14, 26, 2), v3(90, P.y, P.z)), M.steel]];
    const sp = helix(16, 0, 30, 4, 2); sp.rotateZ(-Math.PI / 2); sp.translate(120, P.y, P.z); L.push([sp, M.spring]); return L; } });
part({ id: 'kick-lever', name: 'Kick crank (lever)', sys: 'ignition', specs: ['start'], explodeVec: v3(230, -20, -140),
  fn: 'Folding kick lever on the right side, on the kick axle.',
  geo: () => { const P = v3(206, -50, -80); const L = [[between(l => roundedBox(12, l, 26, 5), P, P.clone().add(v3(0, -20, -150))), M.chrome]];
    L.push([xf(cyl(13, 40, 16).rotateZ(Math.PI / 2), P.clone().add(v3(14, -20, -160))), M.rubber]); L.push([latheX([[0, 0], [18, 0], [18, 10], [0, 10]], 196, P.y, P.z, 48), M.chrome]); return L; } });
// ---- Exhaust head pipes, full length to the muffler joint. Route traced from side photos: out of the port, down in front of the crankcase,
// back under the engine and out to each side toward the mufflers. Held into the port by a two-stud flange; a finned collar sits at the port.
cylNames.forEach(c => part({ id: `header-${c}`, name: `Exhaust head pipe, ${nm(c)}`, sys: 'head', specs: ['exhmount'], explodeVec: v3(c === 'R' ? 60 : -60, -40, 160),
  fn: 'Chrome exhaust head pipe (about 38 mm). It leaves the exhaust port at the front of the head, turns down in front of the crankcase and runs back under the engine to the muffler joint below the footrest. A flange on two studs with nuts holds it into the port, behind a finned cooling collar.',
  geo: () => { const s = c === 'R' ? 1 : -1; const x = CX[c]; const p0 = onAx(D.headBase + 36, 104, x); const d = FWD.clone();
    const pts = [p0, p0.clone().addScaledVector(d, 26), p0.clone().addScaledVector(d, 52).add(v3(s * 6, -22, 0)), v3(x + s * 14, 128, 188), v3(x + s * 20, 40, 204), v3(x + s * 24, -60, 196), v3(x + s * 30, -128, 160), v3(x + s * 38, -158, 90), v3(x + s * 52, -166, 0), v3(x + s * 66, -164, -110), v3(x + s * 74, -158, -230), v3(x + s * 78, -154, -300)];
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal'); const L = [[new THREE.TubeGeometry(curve, 180, 19, 28, false), M.chrome]];
    // finned collar at the port: a stack of thin chrome fins
    const t0 = curve.getTangentAt(0.012), c0 = curve.getPointAt(0.012); const q = qFromY(t0);
    for (let i = 0; i < 7; i++) { const g = lathe([[19.5, 0], [31 - (i % 2) * 0, 0.4], [31, 2.2], [19.5, 2.6]], 64); g.translate(0, -2 + i * 4.2, 0); g.applyQuaternion(q); g.translate(c0.x, c0.y, c0.z); L.push([g, M.chrome, i % 2 ? 'd' : undefined]); }
    // flange with two stud nuts (dome nuts)
    const fl = roundedBox(66, 6, 30, 5); fl.applyQuaternion(qFromY(d)); const fp = p0.clone().addScaledVector(d, 3); fl.translate(fp.x, fp.y, fp.z); L.push([fl, M.chrome]);
    [-27, 27].forEach(dx => L.push(...acornNut(fp.clone().add(v3(dx, 0, 0)).addScaledVector(d, 3), d, 5.5)));
    // muffler joint clamp at the end
    const te = curve.getTangentAt(1), ce = curve.getPointAt(1); const cl = lathe([[19, 0], [23, 0], [23, 22], [19, 22]], 48); cl.translate(0, -22, 0); cl.applyQuaternion(qFromY(te)); cl.translate(ce.x, ce.y, ce.z); L.push([cl, M.chrome]);
    return L; } }));
// ======================= CARBURETORS: Mikuni BS38 (XS650E, I.D. mark 2F00) =======================
// Right carb is modelled part-by-part in local carb space: +Z = toward the engine (air flow), +Y = up, +X = outboard (right).
// Origin = venturi centre under the slide. Dimensions are drawn from photos, the fiche (fig. 'Carburetor') and the 34 mm bore.
const CB = { bore: 19, slideZ: -4, slideR: 19, slideTravel: 24, bflyZ: 30, mouthZ: -46, flangeZ: 46, bowlTop: -24, bowlBot: -62, njTop: -17, mjY: -50, pjX: 11, pjZ: 9 };
const CARB_Q = new THREE.Quaternion().setFromAxisAngle(XV, CARB_TILT);
const CST = { t: 0, slide: 0, bfly: 0, choke: 0, flow: true }; // live carb state (Carb lab)
function carbPart(o) { o.basePos = CARB.R.clone(); o.baseQuat = CARB_Q.clone(); o.sys = o.sys || 'carb'; o.carb = true; return part(o); }
const ghostable = new Set();
function diaGeo(lift) { const yi = 30 + lift, yo = 34; const P = []; for (let i = 0; i <= 10; i++) { const t = i / 10, r = CB.slideR + (35 - CB.slideR) * t; const y = yi + (yo - yi) * t + Math.sin(t * Math.PI) * (lift > 12 ? 2 : -2.5); P.push([r, y]); } return lathe(P, 48); } // parts that turn transparent in Carb lab
carbPart({ id: 'carb-body', name: 'Carburetor body (Mikuni BS38, 38 mm bore)', specs: ['carb', 'carbtype', 'cvwork'], explodeVec: v3(60, 40, -60),
  fn: 'Die-cast body of the Mikuni BS38 constant-velocity carburetor, I.D. mark 2F00, one per cylinder. Air flow through the venturi is controlled by the throttle slide (vacuum piston): the slide is raised and lowered by engine vacuum rather than a cable linked directly to the throttle grip (shop manual, carburetion).',
  geo: () => { const L = [];
    L.push([lathe([[CB.bore, CB.mouthZ], [CB.bore + 6, CB.mouthZ], [CB.bore + 6, CB.mouthZ + 4], [CB.bore + 4, CB.mouthZ + 8], [CB.bore + 4, CB.flangeZ - 6], [CB.bore + 9, CB.flangeZ - 4], [CB.bore + 9, CB.flangeZ], [CB.bore, CB.flangeZ], [CB.bore, CB.mouthZ]], 48).rotateX(Math.PI / 2), M.aluCast]);
    L.push([lathe([[CB.slideR + 2, -10], [CB.slideR + 4, -6], [CB.slideR + 4, 30], [34, 34], [36, 40], [CB.slideR + 2, 40]], 48).translate(0, 0, CB.slideZ), M.aluCast]);
    L.push([xf(roundedBox(62, 10, 56, 4), v3(0, CB.bowlTop + 4, -2)), M.aluCast]);
    L.push([xf(roundedBox(14, 30, 18, 4), v3(-26, -6, CB.bflyZ)), M.aluCast], [xf(roundedBox(14, 30, 18, 4), v3(26, -6, CB.bflyZ)), M.aluCast]);
    L.push([xf(roundedBox(16, 14, 14, 3), v3(0, 24, 30)), M.aluCast]); // pilot-screw boss (top, engine side: video 1)
    return L; } });
ghostable.add('carb-body');
carbPart({ id: 'carb-bowl', name: 'Float chamber body (float bowl) & drain plug', specs: ['fuellevel'], explodeVec: v3(0, -90, 0),
  fn: 'Float bowl under the body holding the fuel reserve. Fuel level is 24 ± 1 mm (0.94 ± 0.04 in) above the gasket surface (service manual appendix and shop manual). To remove it, take out the four screws holding the float bowl cover; the main jet sits under a cover in the float bowl.',
  geo: () => { const L = [[xf(roundedBox(60, CB.bowlTop - CB.bowlBot - 6, 54, 8), v3(0, (CB.bowlTop + CB.bowlBot) / 2 - 3, -2)), M.aluCast], [xf(cyl(4, 8, 6), v3(14, CB.bowlBot - 7, -20)), M.zinc]];
    [[-26, -24], [26, -24], [-26, 20], [26, 20]].forEach(([x, z]) => L.push(...screwHead(v3(x, CB.bowlBot - 3, z), Y.clone().negate(), 3.4, M.zinc))); L.push([xf(roundedBox(58, 1.2, 52, 4), v3(0, CB.bowlTop - 0.5, -2)), M.gasket]); return L; } });
ghostable.add('carb-bowl');
carbPart({ id: 'carb-floats', name: 'Float & float pin', specs: ['fuellevel'], explodeVec: v3(-60, -80, 0),
  fn: 'Twin-pontoon float hinged on a pin. As fuel rises, the float lifts and pushes the inlet needle valve onto its seat, holding the fuel level at 24 ± 1 mm.',
  geo: () => { const L = []; [-17, 17].forEach(x => L.push([xf(roundedBox(14, 18, 38, 6), v3(x, -42, -8)), M.floatm])); L.push([xf(roundedBox(48, 2, 10, 1), v3(0, -36, 14)), M.brass]); L.push([cylX(1.6, -28, 28, -32, 18, 10), M.steel]); L.push([xf(roundedBox(6, 1.5, 10, 0.5), v3(0, -33, 8)), M.brass]); return L; } });
carbPart({ id: 'carb-needle-valve', name: 'Inlet needle valve & valve seat (2.0 mm)', specs: ['seat'], explodeVec: v3(0, -40, 60),
  fn: 'Needle valve in a 2.0 mm valve seat. Fuel from the tank enters through the seat until the float pushes the needle shut. Inspect the inlet needle valve and seat for wear; replace them as a set (shop manual).',
  geo: () => [[lathe([[0, -30], [1.3, -29], [1.6, -26], [1.6, -18], [0, -18]], 16).translate(0, 0, 8), M.steel], [lathe([[3, -18], [5, -18], [5, -8], [3, -8]], 24).translate(0, 0, 8), M.brass], [xf(new THREE.TorusGeometry(5.2, 0.9, 8, 24).rotateX(Math.PI / 2), v3(0, -12, 8)), M.rubber]] });
carbPart({ id: 'carb-main-jet', name: 'Main jet (#135)', specs: ['mj'], explodeVec: v3(20, -110, 30),
  fn: 'Brass jet at the bottom of the main nozzle / needle jet, under a cover in the float bowl. It meters fuel at large throttle openings. Stock: #135 (service manual appendix, shop manual, CMSNL fiche service-data grid). The fiche also lists #130 and #140 as optional jets.',
  geo: () => [[lathe([[0, -7], [3.2, -7], [3.2, -3], [4, -3], [4, 0], [0, 0]], 6).translate(0, CB.mjY, CB.slideZ), M.brass]] });
carbPart({ id: 'carb-needle-jet', name: 'Main nozzle / needle jet (z-2)', specs: ['nj'], explodeVec: v3(30, -130, 0),
  fn: 'The tube from the main jet up into the venturi; the jet needle hangs inside it, and the gap between them meters fuel in the mid-range. Needle jet: z-2 (service manual appendix, shop manual, CMSNL fiche).',
  geo: () => [[lathe([[1.4, CB.mjY], [3, CB.mjY], [3, CB.njTop - 4], [2.6, CB.njTop], [1.4, CB.njTop]], 20).translate(0, 0, CB.slideZ), M.brass], ...[0, 1, 2, 3].map(i => [xf(cyl(0.8, 6.6, 6).rotateZ(Math.PI / 2), v3(0, -30 - i * 4, CB.slideZ)), M.dark])] });
carbPart({ id: 'carb-pilot-jet', name: 'Pilot jet (#27.5)', specs: ['pj'], explodeVec: v3(60, -110, 40),
  fn: 'Small jet beside the main jet that meters fuel for idle and small throttle openings. Stock: #27.5 (service manual appendix, shop manual, CMSNL fiche).',
  geo: () => [[lathe([[0, -18], [1.6, -18], [1.6, -4], [2.6, -4], [2.6, 0], [0, 0]], 12).translate(CB.pjX, -26, CB.pjZ), M.brass]] });
carbPart({ id: 'carb-jet-needle', name: 'Jet needle (502-3) & clip', specs: ['jn'], explodeVec: v3(-40, 120, 0),
  fn: 'Tapered needle hung from the vacuum slide; as the slide rises a thinner part of the taper sits in the needle jet and more fuel flows. Stock jet needle 502-3 (service manual appendix, shop manual, CMSNL fiche).',
  geo: () => [[lathe([[0, -40], [0.6, -39], [1.1, -28], [1.25, -20], [1.25, 4], [1.6, 4], [1.6, 8], [0, 8]], 12), M.steel], [xf(new THREE.TorusGeometry(2.2, 0.5, 6, 16).rotateX(Math.PI / 2), v3(0, 0, 0)), M.dark], [lathe([[1.4, 1], [3.4, 1], [3.4, 1.8], [1.4, 1.8]], 16), M.steel]] });
carbPart({ id: 'carb-slide', name: 'Throttle slide / vacuum piston (throttle valve #120)', specs: ['tv', 'cvwork'], explodeVec: v3(0, 130, 0),
  fn: 'The constant-velocity piston. The twist grip turns the butterfly on the engine side; venturi vacuum reaches the chamber above the diaphragm through a hole in the slide, and the slide rises against its spring. Throttle valve #120.',
  geo: () => { const L = [[lathe([[0, -14], [CB.slideR - 1, -14], [CB.slideR, -12], [CB.slideR, 30], [CB.slideR - 2, 30], [CB.slideR - 2, -11], [0, -11]], 40), M.aluCast]]; L.push([xf(cyl(1.3, 4, 8), v3(-8, -15, 0)), M.dark]); return L; } });
carbPart({ id: 'carb-diaphragm', name: 'Diaphragm', specs: ['cvwork'], explodeVec: v3(0, 160, 0),
  fn: 'Rubber diaphragm fixed to the top of the slide, its outer bead clamped under the diaphragm cover. The shop manual warns to pay close attention to the installation of the vacuum piston diaphragm (there is a tab and matching recesses in the body).',
  geo: () => [[diaGeo(CST.slide), M.diaphragm]] });
carbPart({ id: 'carb-spring', name: 'Diaphragm (slide) spring', specs: ['cvwork'], explodeVec: v3(0, 190, 0),
  fn: 'Spring inside the vacuum piston that pushes the slide down against the vacuum lift.',
  geo: () => [[helix(9, 0, 30, 6, 1.0), M.spring]] });
carbPart({ id: 'carb-cap', name: 'Diaphragm cover (top cap)', specs: ['cvwork'], explodeVec: v3(0, 220, 0),
  fn: 'Top cover that clamps the diaphragm bead and closes the vacuum chamber above the slide. Held by screws.',
  geo: () => [[lathe([[0, 52], [20, 51], [30, 47], [36, 41], [37, 38], [36, 36], [CB.slideR + 2, 36]], 48).translate(0, 0, CB.slideZ), M.aluCast], ...[0, 1, 2, 3].map(i => { const a = Math.PI / 4 + i * Math.PI / 2; return screwHead(v3(Math.cos(a) * 32, 40, CB.slideZ + Math.sin(a) * 32), Y, 3.2, M.zinc)[0]; })] });
ghostable.add('carb-cap');
carbPart({ id: 'carb-butterfly', name: 'Throttle valve (butterfly) & shaft', specs: ['cvwork'], explodeVec: v3(80, 0, 60),
  fn: 'Butterfly on a shaft across the bore on the engine side of the slide. The throttle cable turns it; it controls how much engine vacuum reaches the venturi and so how high the vacuum piston rises.',
  geo: () => [[cylX(2.5, -34, 34, 0, 0, 12), M.steel], [xf(cyl(CB.bore - 0.3, 1.2, 40), v3(0, 0, 0)).rotateZ(Math.PI / 2).rotateY(Math.PI / 2), M.brass], [xf(cylX(1.6, -1, 1, 6, 0, 6), null), M.zinc], [xf(cylX(1.6, -1, 1, -6, 0, 6), null), M.zinc]] });
carbPart({ id: 'carb-pilot-screw', name: 'Pilot (mixture) screw & spring', specs: ['ps', 'idle'], explodeVec: v3(40, 80, 90),
  fn: 'Pilot screw, standard setting 2¼ turns out (service manual appendix; CMSNL fiche grid: 2¼ / 1200 ± 50 rpm). The shop manual notes that low-speed mixture screw settings are adjusted at the factory and should not be changed without special equipment.',
  geo: () => { const d = v3(0, 1, 0.35).normalize(), p0 = v3(0, 22, 30); return [[xf(cyl(2, 14, 12), p0.clone().addScaledVector(d, 7), qFromY(d)), M.brass], [xf(cyl(3.3, 4, 16), p0.clone().addScaledVector(d, 16), qFromY(d)), M.brass], [xf(helix(3, 0, 6, 4, 0.4), p0.clone().addScaledVector(d, 6), qFromY(d)), M.spring], [xf(cyl(1, 6, 8, 0.2), p0.clone().addScaledVector(d, -3), qFromY(d)), M.brass]]; } });
carbPart({ id: 'carb-choke', name: 'Starter (choke) plunger & starter body', specs: ['starterjet'], explodeVec: v3(90, 20, -30),
  fn: 'Separate starter circuit: pulling the starter lever lifts the plunger so the engine draws extra fuel through the starter jet. Starter jet: GS1 #80, GS2 0.5 (service manual appendix); shop manual lists starter jet #80.',
  geo: () => [[xf(cyl(4, 22, 16), v3(30, -2, -24)), M.brass], [xf(cyl(6.5, 22, 20), v3(30, -2, -24)), M.aluCast], [xf(cyl(2, 16, 8), v3(30, 16, -24)), M.steel], [cylX(2.5, 24, 60, 14, -34, 10), M.steel], [xf(roundedBox(4, 22, 8, 1.5), v3(46, 8, -34)), M.zinc]] });
ghostable.add('carb-choke');

carbPart({ id: 'carb-airjets', name: 'Air jet (#140) in the carb mouth', specs: ['aj'], explodeVec: v3(0, 0, -100),
  fn: 'Air jet #140 (service manual appendix) bleeds air into the main circuit so the fuel leaves the needle jet emulsified.',
  geo: () => [[xf(cyl(1.6, 4, 12).rotateX(Math.PI / 2), v3(-8, -22, CB.mouthZ + 2)), M.brass], [xf(cyl(1.6, 4, 12).rotateX(Math.PI / 2), v3(8, -22, CB.mouthZ + 2)), M.brass]] });
carbPart({ id: 'carb-passages', name: 'Air, fuel & starter passages (drawn)', specs: ['cvwork'], explodeVec: v3(0, 0, 0),
  fn: 'The drillings inside the body, drawn as tubes so you can follow them: pilot fuel to the idle outlet and by-pass, main air to the needle jet, the starter circuit, and the vacuum path to the chamber above the diaphragm. Positions are schematic; the layout follows the shop-manual carburetor circuit drawings.',
  geo: () => { const L = [];
    L.push([tube([v3(8, -22, CB.mouthZ + 4), v3(10, -22, -20), v3(CB.pjX, -22, CB.pjZ - 4), v3(CB.pjX, -24, CB.pjZ)], 1.1, 24, 6), M.brass]);
    L.push([tube([v3(CB.pjX, -26, CB.pjZ), v3(CB.pjX - 2, -22, 20), v3(4, -20, CB.bflyZ - 4), v3(0, -17.5, CB.bflyZ - 1)], 1.0, 24, 6), M.brass]);
    L.push([tube([v3(4, -20, CB.bflyZ - 4), v3(2, -21, CB.bflyZ + 3), v3(0, -18, CB.bflyZ + 7)], 0.8, 16, 6), M.brass]);
    L.push([tube([v3(-8, -22, CB.mouthZ + 4), v3(-6, -24, -24), v3(-2, -30, CB.slideZ - 2), v3(0, -32, CB.slideZ)], 1.1, 24, 6), M.copper]);
    L.push([tube([v3(30, -20, -24), v3(30, -30, -24), v3(24, -40, -16), v3(16, -50, -10)], 1.0, 24, 6), M.copper]);
    L.push([tube([v3(-14, CB.bore + 2, CB.mouthZ + 6), v3(-22, 24, -16), v3(-23, 28, CB.slideZ - 10)], 1.2, 24, 6), M.dark]);
    return L; } });
// ---- Left carb (one merged body), linkage, intake & air box (world space)
const CARB_GLOBAL_DESC = 'Both carbs are on a common throttle shaft linkage.';
part({ id: 'carb-left', name: 'Left carburetor (complete Mikuni BS38)', sys: 'fuel', specs: ['carb', 'mj', 'pj'], explodeVec: v3(-80, 50, -60), basePos: CARB.L.clone(), baseQuat: CARB_Q.clone(),
  fn: 'The left carburetor (assembly 2F0-14901-00 on the fiche) mirrors the right one, with the same jets. It is shown merged here; open the right carb for every internal part.',
  geo: () => { const L = []; parts.filter(p => p.carb && p.geoCache && p.id !== 'carb-passages').forEach(p => p.geoCache.forEach(([g, m]) => { const c = g.clone(); if (p.kScale) c.scale(p.kScale.x, p.kScale.y, p.kScale.z); if (p.kRot) c.applyQuaternion(p.kRot); if (p.kOff) c.translate(p.kOff.x, p.kOff.y, p.kOff.z); mirrorX(c); L.push([c, m]); })); return L; } });
part({ id: 'carb-sync', name: 'Starter-lever shaft, throttle linkage & brackets', sys: 'fuel', specs: ['sync', 'idle'], explodeVec: v3(0, 60, -110),
  fn: 'The two carburetors are joined by upper and lower brackets and share a starter-lever shaft. The shop manual: carburetors must be synchronized, and ignition timing and valve clearances must be set before balancing the carburetors. Idle speed 1,200 rpm.',
  geo: () => { const L = []; const pr = CARB.R.clone().add(v3(-34, 0, 30).applyQuaternion(CARB_Q)), pl = CARB.L.clone().add(v3(34, 0, 30).applyQuaternion(CARB_Q));
    L.push([between(l => cyl(2.5, l, 10), pr, pl), M.steel]); [pr, pl].forEach(p => L.push([xf(roundedBox(4, 18, 12, 2), p.clone().add(v3(0, -8, 0))), M.zinc]));
    const mid = pr.clone().add(pl).multiplyScalar(0.5); L.push([xf(cyl(3, 18, 12).rotateZ(Math.PI / 2), mid.clone().add(v3(0, -14, 0))), M.brass], [xf(helix(3.5, 0, 10, 4, 0.5).rotateZ(Math.PI / 2), mid.clone().add(v3(-5, -14, 0))), M.spring]);
    const k = mid.clone().add(v3(0, -30, -30)); L.push([between(l => cyl(2.4, l, 10), mid.clone().add(v3(0, -16, -4)), k), M.steel], [xf(cyl(7, 12, 16, 7), k), M.black]); return L; } });
part({ id: 'fuel-tee', name: 'Fuel inlet fittings', sys: 'fuel', specs: ['carb'], explodeVec: v3(0, 90, -40),
  fn: 'Fuel from the petcock feeds each float bowl through the inlet fittings on the carb bodies.',
  geo: () => { const L = []; const a = CARB.R.clone().add(v3(-30, -26, 8).applyQuaternion(CARB_Q)), b = CARB.L.clone().add(v3(30, -26, 8).applyQuaternion(CARB_Q)); L.push([between(l => cyl(3.5, l, 12), a, b), M.brass]);
    const m = a.clone().add(b).multiplyScalar(0.5); L.push([tube([m, m.clone().add(v3(0, 10, -10)), m.clone().add(v3(10, 60, -50)), m.clone().add(v3(30, 90, -40))], 3.5, 32, 10), M.rubber]); return L; } });
cylNames.forEach(c => part({ id: `intake-${c}`, name: `Carburetor joint (intake manifold), ${nm(c)}`, sys: 'fuel', specs: ['intake'], explodeVec: v3(c === 'R' ? 30 : -30, 40, 30),
  fn: 'Rubber carburetor joint between the carb flange and the intake port in the cylinder head, held by clamps. The fiche lists left and right joints (2F0-13586-00 / 2F0-13596-00).',
  geo: () => { const p0 = CARB[c].clone().add(v3(0, 0, CB.flangeZ).applyQuaternion(CARB_Q)), p1 = onAx(D.headBase + 22, -108, CX[c]); const L = [[tube([p0, p0.clone().lerp(p1, 0.5).add(v3(0, 4, 0)), p1], 21, 24, 24), M.rubber]];
    [p0.clone().lerp(p1, 0.1), p0.clone().lerp(p1, 0.88)].forEach(p => L.push([between(l => cyl(23, l, 24), p.clone().sub(p1.clone().sub(p0).normalize().multiplyScalar(2.5)), p.clone().add(p1.clone().sub(p0).normalize().multiplyScalar(2.5))), M.steel]));
    const vp = p0.clone().lerp(p1, 0.5); L.push([xf(cyl(3, 10, 10), vp.clone().add(v3(0, 22, 0))), M.brass]); return L; } }));
cylNames.forEach(c => part({ id: `boot-${c}`, name: `Air-cleaner joint, ${nm(c)}`, sys: 'fuel', specs: [], explodeVec: v3(c === 'R' ? 20 : -20, 20, -90),
  fn: 'Rubber joint connecting the carb mouth to the air-cleaner case.',
  geo: () => { const p0 = CARB[c].clone().add(v3(0, 0, CB.mouthZ).applyQuaternion(CARB_Q)), p1 = p0.clone().add(v3(0, 4, -40)); return [[lathe([[CB.bore + 5, 0], [CB.bore + 7, 3], [CB.bore + 9, 20], [CB.bore + 9, 40], [CB.bore + 5, 40]], 32).rotateX(-Math.PI / 2 + CARB_TILT).translate(p0.x, p0.y, p0.z), M.rubber]]; } }));
part({ id: 'airbox', name: 'Air-cleaner cases (2) & dry foam elements', sys: 'fuel', specs: [], explodeVec: v3(0, 60, -160),
  fn: 'Air-cleaner case behind the carburetors with a dry foam-rubber element (2 pcs, one each side); cleaning interval every 1,600 km (1,000 mi) (service manual appendix).',
  geo: () => [-1, 1].map(sx => [xf(roundedBox(80, 120, 96, 18), v3(sx * 78, 236, -236)), M.paintBlack]) });
ghostable.add('airbox');
// ======================= BUILD + KINEMATICS (XS650: 360° crank, SOHC + rockers, clutch, 5-speed) =======================
Object.values(M).forEach(m => { m.side = THREE.DoubleSide; });
const state = { theta: 22 * DEG, explode: 0, spinning: false, gear: '1', main: 0, ds: 0, chain: 0, lab: false, bike: false, rpm: 0, animRpm: 0 };
const qX = a => new THREE.Quaternion().setFromAxisAngle(XV, a);
const qZ = a => new THREE.Quaternion().setFromAxisAngle(v3(0, 0, 1), a);
function buildStatic() { parts.forEach(p => { if (p.id === 'carb-left') return; const L = p.geo(); p.geoCache = L; setMeshes(p, L); });
  updateCarb(true); const cl = byId['carb-left']; const L = cl.geo(); cl.geoCache = L; setMeshes(cl, L); }
function setK(id, off, rot, sc) { const p = byId[id]; if (!p) return; p.kOff = off || null; p.kRot = rot || null; p.kScale = sc || null; }
function wrap720(d) { d %= 720; return d < 0 ? d + 720 : d; }
function liftAt(psi, ev, lift) { const mid = (ev.open + ev.close) / 2, half = (ev.close - ev.open) / 2; let d = wrap720(psi - mid + 360) - 360; return Math.abs(d) < half ? lift * Math.cos(d / half * Math.PI / 2) ** 2 : 0; }
function updateKinematics(dth = 0) {
  const th = state.theta, t = D.tilt;
  // crank, its sprocket and gears, generator rotor: 360° crank -> both crank pins on the same side
  ['crank', 'cam-drive-sprocket', 'prim-drive', 'oil-pump-drive', 'gen-rotor'].forEach(id => setK(id, null, qX(th)));
  cylNames.forEach(c => { const x = CX[c];
    const pin = v3(x, R * Math.cos(th), R * Math.sin(th)); const phi = th - t;
    const a = R * Math.cos(phi) + Math.sqrt(D.rod * D.rod - (R * Math.sin(phi)) ** 2); const pp = AXd.clone().multiplyScalar(a).setX(x);
    const q = qFromY(AXd); ['piston', 'pin', 'ring-top', 'ring-second', 'ring-oil'].forEach(k => setK(`${k}-${c}`, pp, q));
    setK(`rod-${c}`, pin, qFromY(pp.clone().sub(pin))); });
  // 4-stroke cycle angle per cylinder: the left cylinder is 360 crank degrees (one revolution) behind the right
  const psiR = (th - t) / DEG; const psi = { R: psiR, L: psiR - 360 };
  const camAng = (psiR / 2) * DEG;
  setK('cam', CAMC, qX(camAng));
  state.chain = camAng;
  ['in', 'ex'].forEach(kind => { const ev = kind === 'in' ? D.camIn : D.camEx, dir = valveDir(kind); const lift = kind === 'in' ? D.liftIn : D.liftEx;
    setK(`rocker-shaft-${kind}`, rockerCentre(kind));
    cylNames.forEach(c => { const lf = liftAt(psi[c], ev, lift), seat = valveSeat(c, kind), q = qFromY(dir);
      setK(`valve-${kind}-${c}`, seat.clone().addScaledVector(dir, -lf), q);
      setK(`spring-${kind}-${c}`, seat.clone().addScaledVector(dir, 6), q, v3(1, (36 - lf) / 36, 1));
      const lever = 40; const ang = Math.atan2(lf, lever) * (kind === 'ex' ? -1 : 1);
      setK(`rocker-${kind}-${c}`, rockerCentre(kind), qX(ang)); }); });
  // primary drive (27/72) -> clutch -> main axle; drive axle through the selected gear
  state.main -= dth / D.prim;
  ['clutch-housing', 'clutch-plates', 'clutch-boss', 'main-axle'].forEach(id => setK(id, null, qX(state.main)));
  const ratio = D.gears[state.gear] || 1;
  // Neutral: the dogs are disengaged, so the drive axle and front sprocket are not driven.
  if (state.gear !== 'N') state.ds += (dth / D.prim) * (1 / ratio); // external mesh with the main axle reverses direction again -> same sense as the crank
  ['drive-axle', 'front-sprocket'].forEach(id => setK(id, null, qX(state.ds)));
  setK('oil-pump', null, qX(-th));
}

// Road speed from engine rpm, stock ratios and the estimated rear-tyre diameter.
// Clutch is treated as engaged in gears 1-5. Neutral road speed is 0.
function overallRatio(gear) {
  if (!gear || gear === 'N') return 0;
  return D.prim * D.gears[gear] * D.sec;
}
function roadSpeedMph(rpm, gear) {
  const ov = overallRatio(gear);
  if (!ov || !rpm) return 0;
  const wheelRpm = rpm / ov;
  const circIn = D.tireDiaIn * Math.PI;
  return wheelRpm * circIn * 60 / 63360;
}
// The recording is a free-rev, so Neutral follows it directly.
// In gears 1-5 the clutch is engaged and the bike is rolling. Road speed is the
// speed that the recording rpm would produce in 5th gear. Engine rpm is then the
// speed that same road speed requires in the selected gear:
//   rpm_gear = rpm_recording * overall(gear) / overall(5)
// A lower gear turns the engine faster at one road speed. That is the gearbox
// relationship, not a measured road test of the recording. RPM is capped at the
// unverified 7,500 rpm tachometer redline; road speed is then recomputed from the
// capped rpm so speed, power, sound and animation stay on the same engine speed.
const REDLINE_RPM = 7500;
function gearEngineRpm(recordingRpm, gear) {
  if (!recordingRpm) return 0;
  if (!gear || gear === 'N') return recordingRpm;
  const rpm = recordingRpm * overallRatio(gear) / overallRatio('5');
  return Math.min(REDLINE_RPM, rpm);
}
function gearPlaybackRate(recordingRpm, gear) {
  if (!recordingRpm) return 1;
  return gearEngineRpm(recordingRpm, gear) / recordingRpm;
}
// Estimated crank horsepower. Peak figures are the claimed 53 hp at 7,200 rpm and
// 54 N·m at 6,800 rpm (unverified secondary sources; Wikipedia places 53 hp at 7,000 rpm).
// Intermediate points are an illustration anchored to those peaks, not a dyno curve.
const HP_CURVE = [[0, 0], [1200, 2.2], [2000, 7], [3000, 15], [4000, 25], [5000, 35], [6000, 45], [6800, 51.5], [7200, 53], [7500, 50]];
function horsepowerAt(rpm) {
  if (!rpm || rpm <= 0) return 0;
  if (rpm >= HP_CURVE[HP_CURVE.length - 1][0]) return HP_CURVE[HP_CURVE.length - 1][1];
  for (let i = 1; i < HP_CURVE.length; i++) {
    if (rpm <= HP_CURVE[i][0]) {
      const [r0, h0] = HP_CURVE[i - 1], [r1, h1] = HP_CURVE[i];
      const t = (rpm - r0) / (r1 - r0);
      return h0 + (h1 - h0) * t;
    }
  }
  return 0;
}
function cyclePsi() {
  const psiR = (state.theta - D.tilt) / DEG;
  return { R: psiR, L: psiR - 360 };
}
// ---- carburetor state -> parts
function slideTarget(t) { return CB.slideTravel * Math.pow(Math.min(1, Math.max(0, (t - 0.06) / 0.8)), 0.8); }
let lastDia = -1;
function updateCarb(force) { const L = CST.slide;
  setK('carb-slide', v3(0, L, CB.slideZ)); setK('carb-jet-needle', v3(0, -11 + L, CB.slideZ)); setK('carb-spring', v3(0, -8 + L, CB.slideZ), null, v3(1, (58 - L) / 30, 1));
  setK('carb-butterfly', v3(0, 0, CB.bflyZ), qX(-(8 + 82 * CST.t) * DEG)); setK('carb-choke', v3(0, CST.choke * 6, 0)); setK('carb-diaphragm', v3(0, 0, CB.slideZ));
  if (!force && Math.abs(L - lastDia) > 0.25) { lastDia = L; const p = byId['carb-diaphragm']; setMeshes(p, [[diaGeo(L), M.diaphragm]]); if (state.lab) applyGhost(true); }
}
function applyTransforms() { const k = state.explode;
  parts.forEach(p => { const o = p.obj; o.quaternion.copy(p.baseQuat); if (p.kRot) o.quaternion.multiply(p.kRot);
    o.position.copy(p.basePos); if (p.kOff) o.position.add(p.kOff.clone().applyQuaternion(p.baseQuat)); o.position.addScaledVector(p.explodeVec, k);
    if (p.kScale) o.scale.copy(p.kScale); else o.scale.set(1, 1, 1); });
  if (typeof labGroup !== 'undefined') { labGroup.position.copy(CARB.R).addScaledVector(byId['carb-body'].explodeVec, k); }
}
// ======================= CARB LAB: animated circuits =======================
const labGroup = new THREE.Group(); labGroup.quaternion.copy(CARB_Q); labGroup.position.copy(CARB.R); labGroup.visible = false;
const FLOWC = { fuel: 0xffb020, air: 0x5ab4ff, mix: 0xc77dff, vac: 0x3ee07a, atm: 0xbfe6ff };
const flows = [];
function flow(id, kind, pts, n, speed, closed = false) { const curve = new THREE.CatmullRomCurve3(pts, closed); const S = curve.getSpacedPoints(240);
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  const m = new THREE.PointsMaterial({ color: FLOWC[kind], size: 0.12, sizeAttenuation: true, transparent: true, opacity: 0, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending });
  const pt = new THREE.Points(g, m); pt.renderOrder = 10; pt.frustumCulled = false; labGroup.add(pt); const f = { id, kind, S, n, speed, pt, w: 0, u: 0 }; flows.push(f); return f; }
// paths in carb-local mm (see h_carb.js)
flow('fuelIn', 'fuel', [v3(-34, -24, 8), v3(-8, -20, 8), v3(0, -18, 8), v3(0, -30, 8), v3(0, -44, 4), v3(6, -54, -6)], 26, 0.25);
flow('pilotFuel', 'fuel', [v3(CB.pjX, -56, CB.pjZ), v3(CB.pjX, -44, CB.pjZ), v3(CB.pjX, -27, CB.pjZ)], 18, 0.5);
flow('pilotAir', 'air', [v3(8, -22, CB.mouthZ - 6), v3(8, -22, CB.mouthZ + 4), v3(10, -22, -20), v3(CB.pjX, -23, CB.pjZ)], 20, 0.6);
flow('pilotMix', 'mix', [v3(CB.pjX, -25, CB.pjZ), v3(CB.pjX - 2, -22, 20), v3(4, -20, CB.bflyZ - 4), v3(0, -18, CB.bflyZ + 7), v3(0, -12, CB.bflyZ + 14), v3(0, -6, CB.flangeZ + 20)], 30, 0.7);
flow('mainFuel', 'fuel', [v3(0, -58, CB.slideZ), v3(0, -50, CB.slideZ), v3(0, -32, CB.slideZ)], 18, 0.6);
flow('mainAir', 'air', [v3(-8, -22, CB.mouthZ - 6), v3(-8, -22, CB.mouthZ + 4), v3(-6, -24, -24), v3(-2, -30, CB.slideZ - 2), v3(0, -32, CB.slideZ)], 20, 0.6);
flow('mainMix', 'mix', [v3(0, -32, CB.slideZ), v3(0, -16, CB.slideZ), v3(0, -6, CB.slideZ + 10), v3(0, -2, CB.bflyZ), v3(0, 0, CB.flangeZ + 24)], 34, 0.9);
for (let i = 0; i < 6; i++) { const y = -12 + i * 5, x = (i % 3 - 1) * 8; flow('air' + i, 'air', [v3(x, y, CB.mouthZ - 50), v3(x, y * 0.9, CB.mouthZ), v3(x, Math.min(y, -2) * 0.7, CB.slideZ), v3(x * 0.8, y * 0.6, CB.bflyZ), v3(x * 0.6, y * 0.5, CB.flangeZ + 30)], 14, 1.0); }
flow('vac', 'vac', [v3(-8, -14, CB.slideZ), v3(-8, 4, CB.slideZ), v3(-6, 30, CB.slideZ), v3(0, 46, CB.slideZ)], 16, 0.35);
flow('atm', 'atm', [v3(-14, CB.bore + 2, CB.mouthZ + 4), v3(-22, 24, -16), v3(-27, 31, CB.slideZ - 6)], 12, 0.3);
flow('choke', 'mix', [v3(16, -54, -10), v3(24, -40, -16), v3(30, -24, -24), v3(30, -8, -24), v3(20, -4, -10), v3(4, -6, 10), v3(0, -2, CB.flangeZ + 20)], 26, 0.7);
flow('pump', 'fuel', [v3(0, CB.bowlBot - 6, 30), v3(10, -36, 34), v3(12, -10, 22), v3(6, -4, 14), v3(0, -2, 24), v3(0, 0, CB.flangeZ + 10)], 28, 1.4);
const fuelLevel = new THREE.Mesh(new THREE.BoxGeometry(56, 0.4, 50), new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.35, depthWrite: false }));
fuelLevel.position.set(0, CB.bowlTop - 12, -2); labGroup.add(fuelLevel);
const fuelBody = new THREE.Mesh(new THREE.BoxGeometry(56, 1, 50), new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.12, depthWrite: false })); labGroup.add(fuelBody);
function setFuelBody(top) { const bot = CB.bowlBot + 2; fuelBody.scale.y = top - bot; fuelBody.position.set(0, (top + bot) / 2, -2); }
setFuelBody(fuelLevel.position.y);
function smooth(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
function circuitWeights(t) { const pilot = 1 - 0.75 * smooth(0.12, 0.4, t); const needle = smooth(0.08, 0.3, t) * (1 - 0.35 * smooth(0.7, 0.95, t)); const main = smooth(0.6, 0.85, t); return { pilot, needle, main }; }
function updateFlows(dt) { if (!state.lab) return; const t = CST.t, W = circuitWeights(t), on = CST.flow;
  const total = 0.15 + 0.85 * t; CST.pump = Math.max(0, (CST.pump || 0) - dt * 1.6);
  const w = { fuelIn: 0.3 + 0.7 * total, pilotFuel: W.pilot, pilotAir: W.pilot, pilotMix: W.pilot, mainFuel: Math.max(W.needle, W.main), mainAir: Math.max(W.needle, W.main), mainMix: Math.max(W.needle, W.main), vac: Math.min(1, CST.slide / 6 + 0.25), atm: Math.min(1, CST.slide / 6 + 0.2), choke: CST.choke, pump: Math.min(1, CST.pump * 2) };
  flows.forEach(f => { const tw = on ? (f.id.startsWith('air') ? 0.25 + 0.75 * t : (w[f.id] ?? 0)) : 0; f.w += (tw - f.w) * Math.min(1, dt * 6); f.pt.material.opacity = f.w * 0.95; f.pt.visible = f.w > 0.02;
    const sp = f.speed * (0.4 + 1.6 * total) * (f.id === 'pump' ? 1.6 : 1); f.u = (f.u + dt * sp) % 1; const a = f.pt.geometry.attributes.position;
    for (let i = 0; i < f.n; i++) { let u = (i / f.n + f.u) % 1; const P = f.S[Math.floor(u * (f.S.length - 1))]; a.setXYZ(i, P.x, P.y, P.z); } a.needsUpdate = true; });
  const drop = 1.2 * total; fuelLevel.position.y = CB.bowlTop - 12 - drop * (0.5 + 0.5 * Math.sin(performance.now() / 700)); setFuelBody(fuelLevel.position.y);
  const fl = byId['carb-floats'], nv = byId['carb-needle-valve']; const fy = fuelLevel.position.y - (CB.bowlTop - 14.5); setK('carb-floats', v3(0, fy, 0), qX(fy * 0.02)); setK('carb-needle-valve', v3(0, Math.min(0, fy) * 0.25, 0));
  const meters = document.getElementById('labMeters'); if (meters) meters.innerHTML = [['Pilot', W.pilot, 'mix'], ['Needle / needle jet', W.needle, 'fuel'], ['Main jet', W.main, 'fuel'], ['Slide lift', CST.slide / CB.slideTravel, 'vac'], ['Starter circuit', CST.choke, 'mix']].map(([k, v, c]) => `<div class="meter"><span>${k}</span><i style="width:${Math.round(v * 100)}%;background:#${FLOWC[c].toString(16).padStart(6, '0')}"></i><b>${Math.round(v * 100)}%</b></div>`).join('');
}
// ghosting
const ghostMat = new Map();
function ghostOf(m) { if (!ghostMat.has(m)) { const g = m.clone(); if (m.onBeforeCompile) { g.onBeforeCompile = m.onBeforeCompile; const k = m.customProgramCacheKey(); g.customProgramCacheKey = () => k + 'g'; } g.transparent = true; g.opacity = 0.16; g.depthWrite = false; ghostMat.set(m, g); } return ghostMat.get(m); }
function applyGhost(on) { if (typeof refreshPartVisual === 'function') ghostable.forEach(id => refreshPartVisual(id)); else ghostable.forEach(id => byId[id].obj.children.forEach(ch => { if (on) { if (!ch.userData.solid) ch.userData.solid = ch.material; ch.material = ghostOf(ch.userData.solid); ch.castShadow = false; } else if (ch.userData.solid) { ch.material = ch.userData.solid; ch.userData.solid = null; ch.castShadow = QUALITY.shadows; } })); }
// chapters: text + which parts to glow + suggested throttle
const CH = [
 { k: 'overview', t: 'Overview', th: 0.3, parts: ['carb-body', 'carb-slide', 'carb-butterfly'], html: `<p>The 1978 XS650E has two <b>Mikuni BS38</b> constant-velocity (CV) carburetors, one per cylinder, I.D. mark 2F00 <span class="src">[SMA, CMS]</span>.</p><p>The shop manual: "Air flow through the venturi is controlled by a throttle slide (vacuum piston). The slide is raised and lowered by engine vacuum rather than a cable linked directly to the throttle grip." So the twist grip turns the <b>butterfly</b> (throttle valve) on the engine side, and the slide follows the vacuum <span class="src">[SHOP]</span>.</p><p>Drag the throttle slider and watch the colours: <i class="c fuel"></i>fuel, <i class="c air"></i>air, <i class="c mix"></i>fuel-air mixture, <i class="c vac"></i>vacuum, <i class="c atm"></i>atmospheric vent. The flow animation is an illustration of the circuits in the shop-manual drawings, not measured flow.</p>` },
 { k: 'float', t: 'Float & needle valve', th: 0.2, parts: ['carb-floats', 'carb-needle-valve', 'carb-bowl'], html: `<p>Fuel enters through the <b>inlet needle valve and seat</b>. As the level rises the <b>float</b> lifts and pushes the needle onto its seat <span class="src">[SHOP]</span>.</p><ul><li><b>Fuel level: 24 ± 1 mm (0.94 ± 0.04 in)</b> <span class="src">[SMA, SHOP, CMS]</span>.</li><li><b>Fuel valve seat: 2 mm</b> <span class="src">[SHOP]</span>.</li><li>Inspect the inlet needle valve and seat for wear or contamination; replace them as a set <span class="src">[SHOP]</span>.</li><li>Remove the float bowl cover (four screws); the main jet is under a cover in the float bowl <span class="src">[SHOP]</span>.</li></ul>` },
 { k: 'pilot', t: 'Pilot (idle) circuit', th: 0.05, parts: ['carb-pilot-jet', 'carb-pilot-screw'], html: `<p>At idle and small throttle openings the fuel is metered by the <b>pilot jet</b>, and the <b>pilot screw</b> trims the idle mixture (shop-manual "idle system" drawing) <span class="src">[SHOP]</span>.</p><ul><li>Pilot jet <b>#27.5</b> <span class="src">[SMA, SHOP, CMS]</span>.</li><li>Pilot screw <b>2¼ turns out</b> <span class="src">[SMA, CMS]</span>. The shop manual notes the low-speed mixture screw settings are adjusted at the factory with special equipment and should not be changed.</li><li>Idle speed <b>1,200 rpm</b> <span class="src">[SMA]</span>; fiche grid 1200 ± 50 rpm <span class="src">[CMS]</span>.</li></ul>` },
 { k: 'needle', t: 'Jet needle & needle jet', th: 0.5, parts: ['carb-jet-needle', 'carb-needle-jet', 'carb-slide'], html: `<p>The tapered <b>jet needle</b> hangs from the vacuum slide inside the <b>main nozzle (needle jet)</b>. As the slide rises, a thinner part of the taper sits in the jet, so the fuel flow grows with slide height <span class="src">[SHOP]</span>.</p><ul><li>Jet needle <b>502-3</b> <span class="src">[SMA, SHOP, CMS]</span>.</li><li>Needle jet <b>z-2</b> <span class="src">[SMA, SHOP, CMS]</span>.</li></ul>` },
 { k: 'main', t: 'Main metering system', th: 0.95, parts: ['carb-main-jet', 'carb-needle-jet', 'carb-airjets'], html: `<p>At large throttle openings the <b>main jet</b> at the bottom of the main nozzle is the smallest restriction and sets the maximum fuel flow <span class="src">[SHOP]</span>.</p><ul><li>Main jet <b>#135</b> <span class="src">[SMA, SHOP, CMS]</span>. The CMSNL fiche also lists #130 and #140 main jets as alternatives.</li><li>Air jet <b>#140</b> <span class="src">[SMA]</span>.</li></ul>` },
 { k: 'cv', t: 'Vacuum piston & diaphragm', th: 0.6, parts: ['carb-slide', 'carb-diaphragm', 'carb-spring', 'carb-cap'], html: `<p>Venturi vacuum (<i class="c vac"></i>) reaches the chamber above the diaphragm, and the pressure difference lifts the slide (vacuum piston) against the spring <span class="src">[SHOP]</span>.</p><ul><li>Throttle valve <b>#120</b> <span class="src">[SMA, CMS]</span>.</li><li>Inspect the piston valve and rubber diaphragm; if the piston is scratched or the diaphragm is torn, the assembly must be replaced. Note the tab on the diaphragm and the matching recesses in the body <span class="src">[SHOP]</span>.</li></ul>` },
 { k: 'choke', t: 'Starter (choke) circuit', th: 0.02, choke: 1, parts: ['carb-choke'], html: `<p>The starter system is a separate circuit with its own <b>starter plunger</b> in a starter body on the side of the carb. To inspect the starter jet, remove the three screws holding the starter body <span class="src">[SHOP]</span>.</p><ul><li>Starter jet <b>#80</b> <span class="src">[SHOP]</span>; service manual appendix: GS1 #80, GS2 0.5 <span class="src">[SMA]</span>.</li></ul>` },
 { k: 'sync', t: 'Sync & idle', th: 0.08, parts: ['carb-sync', 'intake-R', 'intake-L'], html: `<p>The two carburetors are joined by brackets and must be synchronized <span class="src">[SHOP]</span>.</p><ul><li>Ignition timing and valve clearances must be correct before the carburetors are synchronized <span class="src">[SHOP]</span>.</li><li>Set the engine idle speed to the specified rpm: <b>1,200 rpm</b> <span class="src">[SMA]</span>.</li><li>Vacuum synchronization: same readings <span class="src">[SMA]</span>.</li></ul>` },
 { k: 'jets', t: 'Stock jetting', th: 0.5, parts: ['carb-main-jet', 'carb-pilot-jet', 'carb-jet-needle', 'carb-needle-jet', 'carb-airjets'], html: `<table class="jt"><tr><th></th><th>XS650E Mikuni BS38 (2F00)</th></tr><tr><td>Main jet (MJ)</td><td>#135 ✓</td></tr><tr><td>Air jet (AJ)</td><td>#140 ⚠</td></tr><tr><td>Jet needle (JN)</td><td>502-3 ✓</td></tr><tr><td>Needle jet (NJ)</td><td>z-2 ✓</td></tr><tr><td>Throttle valve (Th.V)</td><td>#120 ✓</td></tr><tr><td>Pilot jet (PJ)</td><td>#27.5 ✓</td></tr><tr><td>Pilot screw</td><td>2¼ turns out ✓</td></tr><tr><td>Starter jet (GS)</td><td>#80 ✓</td></tr><tr><td>Fuel level (FL)</td><td>24 ± 1 mm ✓</td></tr><tr><td>Idle</td><td>1,200 rpm ✓</td></tr></table><p class="muted">✓ = 2+ sources (SMA = service manual appendix, SHOP = shop manual, CMS = CMSNL fiche service-data grid). ⚠ = one source.</p>` },
];
// ---------- Scene ----------
const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene(); scene.background = new THREE.Color(0x0d0f12);
const pmrem = new THREE.PMREMGenerator(renderer);
function studioEnv() { // dark studio with soft boxes: gives chrome and polished alloy real reflections
  const sc = new THREE.Scene();
  const room = new THREE.Mesh(new THREE.BoxGeometry(44, 24, 44), new THREE.MeshBasicMaterial({ color: 0x45494f, side: THREE.BackSide })); room.position.y = 6; sc.add(room);
  const fl = new THREE.Mesh(new THREE.PlaneGeometry(44, 44), new THREE.MeshBasicMaterial({ color: 0x57534e })); fl.rotation.x = -Math.PI / 2; fl.position.y = -8.4; sc.add(fl);
  const box = (w, h, pos, look, k, col = 0xffffff) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(col).multiplyScalar(k), side: THREE.DoubleSide })); m.position.copy(pos); m.lookAt(look); sc.add(m); };
  const O = v3(0, 4, 0);
  box(26, 14, v3(0, 17.8, 2), O, 5.0);                 // overhead softbox
  box(8, 16, v3(21.8, 7, 6), O, 3.2); box(6, 14, v3(21.8, 5, -10), O, 1.8);                 // right strip (cam side)
  box(8, 16, v3(-21.8, 7, -6), O, 2.6); box(6, 14, v3(-21.8, 5, 10), O, 1.6);               // left strip (primary side)
  box(24, 8, v3(4, 5, 21.8), O, 2.0);                 // front fill
  box(12, 4, v3(-4, 3, -21.8), O, 0.9, 0xffd2a8);     // warm back kicker
  box(3, 3, v3(15, 15, 15), O, 6.0);                  // small hot spot for specular glints
  for (let i = 0; i < 6; i++) { const a = i / 6 * Math.PI * 2 + 0.3; box(9, 1.2, v3(Math.cos(a) * 21, 11 + (i % 2) * 3, Math.sin(a) * 21), O, 3.0); } // strip lights -> chrome banding
  const t = pmrem.fromScene(sc, 0.025).texture; return t;
}
scene.environment = studioEnv(); scene.environmentIntensity = 1.15;
const key = new THREE.DirectionalLight(0xffffff, 1.6); key.position.set(12, 26, 16);
key.shadow.mapSize.set(2048, 2048); Object.assign(key.shadow.camera, { left: -17, right: 17, top: 20, bottom: -16, near: 2, far: 80 }); key.shadow.bias = -0.0004; key.shadow.normalBias = 0.03; key.shadow.radius = 4;
scene.add(key);
const rim = new THREE.DirectionalLight(0xffe2cc, 0.4); rim.position.set(-14, 6, -12); scene.add(rim);
scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x202020, 0.25));
const grid = new THREE.Mesh(new THREE.CircleGeometry(30, 72), new THREE.MeshStandardMaterial({ color: 0x14171b, roughness: 0.92, metalness: 0 }));
grid.rotation.x = -Math.PI / 2; grid.position.y = -7.8;   // floor below the head pipes (about 198 mm under the crank) grid.receiveShadow = true; scene.add(grid);
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 500);
const controls = new OrbitControls(camera, canvas); controls.enableDamping = true; controls.dampingFactor = 0.08; controls.minDistance = 3; controls.maxDistance = 120;
const mouseLegend = installMouseLegend({ canvas, controls, THREE, hintEl: document.getElementById('hint') });
window.__gsMouse = mouseLegend;
// Middle-click starts browser autoscroll on Windows/Linux (and can paste on Linux). Block that on the canvas whenever middle is bound.
function blockMiddleAutoscroll(e) { if (e.button === 1 && mouseLegend.isBound(1)) e.preventDefault(); }
canvas.addEventListener('mousedown', blockMiddleAutoscroll);
canvas.addEventListener('auxclick', blockMiddleAutoscroll);
canvas.addEventListener('pointerdown', blockMiddleAutoscroll);
const root = new THREE.Group(); scene.add(root);
function headerCurve(c) {
  const s = c === 'R' ? 1 : -1; const x = CX[c]; const p0 = onAx(D.headBase + 36, 104, x); const d = FWD.clone();
  const pts = [p0, p0.clone().addScaledVector(d, 26), p0.clone().addScaledVector(d, 52).add(v3(s * 6, -22, 0)), v3(x + s * 14, 128, 188), v3(x + s * 20, 40, 204), v3(x + s * 24, -60, 196), v3(x + s * 30, -128, 160), v3(x + s * 38, -158, 90), v3(x + s * 52, -166, 0), v3(x + s * 66, -164, -110), v3(x + s * 74, -158, -230), v3(x + s * 78, -154, -300)];
  return new THREE.CatmullRomCurve3(pts, false, 'centripetal');
}
const HEADER_CURVE = { R: headerCurve('R'), L: headerCurve('L') };
let engineFx = null;
function ensureEngineFx() {
  if (engineFx) return engineFx;
  engineFx = createEngineFx({
    root, cylNames, CX, onAx, AXd, FWD, headBase: D.headBase,
    plugPoint: c => PLUG_P(c).clone().addScaledVector(PLUG_DIR(c), -4),
    headerEnd: c => HEADER_CURVE[c].getPointAt(1),
    headerTan: c => HEADER_CURVE[c].getTangentAt(1),
    qualityHigh: QUALITY.level === 'high',
  });
  return engineFx;
}
// Moving markers on the cam chain so the 2:1 chain run is visible while the engine turns.
const chainLinks = new THREE.Group(); chainLinks.name = 'camChainLinks'; chainLinks.visible = false; root.add(chainLinks);
const chainPath = (() => {
  const pts = [];
  const arc = (c, r, a0, a1, n) => { for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; pts.push(v3(0, c.y + Math.cos(a) * r, c.z + Math.sin(a) * r)); } };
  arc(v3(0, 0, 0), 25, Math.PI * 0.5, Math.PI * 1.5, 18); arc(CAMC, 47, -Math.PI * 0.5, Math.PI * 0.5, 18);
  return new THREE.CatmullRomCurve3(pts, true, 'centripetal');
})();
const CHAIN_N = 28;
for (let i = 0; i < CHAIN_N; i++) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(5.2, 3.2, 4.2), M.steel);
  m.userData.chainLink = true; m.raycast = () => {}; m.castShadow = false;
  chainLinks.add(m);
}
function updateCamChain() {
  const show = state.spinning && state.explode < 0.05;
  chainLinks.visible = show;
  if (!show) return;
  // Chain pitch speed follows the crank sprocket: one crank turn advances the chain by the 18T pitch circumference.
  const u0 = ((state.theta / (Math.PI * 2)) * 18 / 106) % 1;
  for (let i = 0; i < CHAIN_N; i++) {
    const u = (u0 + i / CHAIN_N) % 1;
    const p = chainPath.getPointAt(u);
    const t = chainPath.getTangentAt(u);
    const link = chainLinks.children[i];
    link.position.copy(p);
    link.quaternion.setFromUnitVectors(v3(0, 0, 1), t);
  }
}
// ---- quality (High: soft shadows + GTAO ambient occlusion, Low: plain render for phones)
let composer = null, gtao = null, heatPass = null;
function ensureComposer() {
  if (composer) return;
  const rt = new THREE.WebGLRenderTarget(innerWidth, innerHeight, { type: THREE.HalfFloatType, samples: 4 });
  composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  gtao = new GTAOPass(scene, camera, innerWidth, innerHeight);
  gtao.output = GTAOPass.OUTPUT.Default; gtao.blendIntensity = 1.0;
  gtao.updateGtaoMaterial({ radius: 1.1, distanceExponent: 1.4, thickness: 1.6, scale: 1.0, samples: 16, distanceFallOff: 1.0 });
  gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 5, rings: 2, samples: 16 });
  composer.addPass(gtao);
  heatPass = new ShaderPass(HeatShader);
  heatPass.uniforms.uResolution.value.set(innerWidth, innerHeight);
  composer.addPass(heatPass);
  composer.addPass(new OutputPass());
  hideIsoFadeFromAo();
}
function hideIsoFadeFromAo() {
  if (!gtao || gtao._isoFadePatched) return;
  const orig = gtao.overrideVisibility.bind(gtao);
  gtao.overrideVisibility = function () {
    orig();
    scene.traverse(object => { if (object.isMesh && object.userData.isoFade) object.visible = false; });
  };
  gtao._isoFadePatched = true;
}
function applyQuality() {
  const hi = QUALITY.level === 'high'; QUALITY.shadows = hi; QUALITY.ao = hi;
  renderer.setPixelRatio(Math.min(devicePixelRatio, hi ? 2 : 1.5));
  key.castShadow = hi;
  parts.forEach(p => p.obj.traverse(o => { if (o.isMesh && !o.userData.dimOutline) o.castShadow = o.receiveShadow = hi; }));
  if (typeof refreshAllVisuals === 'function') refreshAllVisuals();
  if (hi) ensureComposer();
  resize();
  const b = document.getElementById('qualityBtn'); if (b) { b.textContent = innerWidth <= 720 ? (hi ? '◆ HQ' : '◇ Fast') : (hi ? '◆ High quality' : '◇ Fast mode'); b.title = hi ? 'High quality: soft shadows + ambient occlusion. Tap for fast mode.' : 'Fast mode for phones. Tap for high quality (shadows + ambient occlusion).'; b.classList.toggle('active', hi); }
}

// ======================= ENGINE SOUND: a real Yamaha XS650 recording (CC BY 3.0) =======================
// Source: YouTube video cs-Xjl4W1aM "YAMAHA XS650SPL 3G5 447 ..." by リパーツRS (RS Fukuyama), 2019-07-16, published under the
// Creative Commons Attribution licence (CC BY 3.0). Trimmed to a 10 s idle loop and a 12.6 s throttle-blip clip, mono 96 kbit/s.
const SND = { ctx: null, master: null, idleG: null, revG: null, idleBuf: null, revBuf: null, revRpm: null, idleSrc: null, revSrc: null, revT0: 0, loading: null, on: false,
  vol: 0.7, muted: false, IDLE_RPM: 1230, rpm: 1230, credit: 'Engine sound: real Yamaha XS650 (447-type engine) recorded by リパーツRS, YouTube cs-Xjl4W1aM, licensed CC BY 3.0. Trimmed into an idle loop and a throttle-blip clip.' };
try { const v = parseFloat(localStorage.getItem('xsVol')); if (v >= 0 && v <= 1) SND.vol = v; SND.muted = localStorage.getItem('xsMute') === '1'; } catch (e) {}
function sndGain() { return SND.muted ? 0 : SND.vol; }
async function sndLoad() {
  if (SND.loading) return SND.loading;
  SND.loading = (async () => {
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) throw new Error('no WebAudio');
    SND.ctx = new AC(); SND.master = SND.ctx.createGain(); SND.master.gain.value = sndGain(); SND.master.connect(SND.ctx.destination);
    SND.idleG = SND.ctx.createGain(); SND.revG = SND.ctx.createGain(); SND.idleG.gain.value = 0; SND.revG.gain.value = 0; SND.idleG.connect(SND.master); SND.revG.connect(SND.master);
    const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); return r; };
    const dec = (ab) => new Promise((res, rej) => { const p = SND.ctx.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); });
    const [a, b, j] = await Promise.all([get('audio/xs650_idle.mp3').then(r => r.arrayBuffer()), get('audio/xs650_rev.mp3').then(r => r.arrayBuffer()), get('audio/rev_rpm.json').then(r => r.json()).catch(() => null)]);
    SND.idleBuf = await dec(a); SND.revBuf = await dec(b); SND.revRpm = j; if (j && j.idle) SND.IDLE_RPM = j.idle;
    // MP3 decoders may add encoder-priming silence at the start: find the first audible sample so the 10.0 s loop is seamless
    const d = SND.idleBuf.getChannelData(0); let k = 0; const lim = Math.min(d.length, Math.floor(SND.idleBuf.sampleRate * 0.15)); while (k < lim && Math.abs(d[k]) < 0.004) k++;
    SND.loopStart = k / SND.idleBuf.sampleRate; SND.loopEnd = Math.min(SND.idleBuf.duration, SND.loopStart + 10.0);
  })();
  return SND.loading;
}
function sndRamp(g, v, t = 0.35) { const now = SND.ctx.currentTime; g.gain.cancelScheduledValues(now); g.gain.setValueAtTime(g.gain.value, now); g.gain.linearRampToValueAtTime(v, now + t); }
async function sndStart() {
  SND.on = true; SND.rpm = SND.IDLE_RPM;
  try { await sndLoad(); } catch (e) { console.warn('engine audio unavailable', e); sndUI(); return; }
  if (!SND.on) return; if (SND.ctx.state === 'suspended') await SND.ctx.resume();
  if (!SND.idleSrc) { const s = SND.ctx.createBufferSource(); s.buffer = SND.idleBuf; s.loop = true; s.loopStart = SND.loopStart; s.loopEnd = SND.loopEnd; s.playbackRate.value = gearPlaybackRate(SND.IDLE_RPM, state.gear); s.connect(SND.idleG); s.start(0, SND.loopStart); SND.idleSrc = s; }
  sndApplyRate(); sndRamp(SND.idleG, 1, 0.5); sndUI();
}
function sndStop() { SND.on = false; SND.rpm = SND.IDLE_RPM; SND.appliedRate = null; if (!SND.ctx) { sndUI(); return; }
  sndRamp(SND.idleG, 0, 0.35); sndRamp(SND.revG, 0, 0.25); const a = SND.idleSrc, b = SND.revSrc; SND.idleSrc = null; SND.revSrc = null;
  setTimeout(() => { try { a && a.stop(); } catch (e) {} try { b && b.stop(); } catch (e) {} }, 450); sndUI(); }
function sndRev() { if (!SND.on || !SND.revBuf) return;
  if (SND.revSrc) { try { SND.revSrc.stop(); } catch (e) {} SND.revSrc = null; }
  const s = SND.ctx.createBufferSource(); s.buffer = SND.revBuf; s.connect(SND.revG);
  const rate = gearPlaybackRate(sndRecordingRpm(), state.gear);
  s.playbackRate.value = rate;
  const t0 = SND.ctx.currentTime + 0.02; s.start(t0); SND.revSrc = s; SND.revT0 = t0; SND.revClip0 = 0; SND.revRate = rate;
  // the clip itself contains idle before and after the blips, so crossfade fully to it and back
  sndRamp(SND.idleG, 0, 0.25); sndRamp(SND.revG, 1, 0.2);
  const dur = SND.revBuf.duration / Math.max(0.25, rate); const back = setTimeout(() => { if (SND.revSrc === s && SND.on) { sndRamp(SND.revG, 0, 0.6); sndRamp(SND.idleG, 1, 0.6); } }, Math.max(0.2, dur - 0.8) * 1000);
  s.onended = () => { clearTimeout(back); if (SND.revSrc === s) { SND.revSrc = null; if (SND.on) { sndRamp(SND.revG, 0, 0.2); sndRamp(SND.idleG, 1, 0.3); } } };
  sndUI(); }
function sndClipTime(audioTime) {
  if (!SND.revSrc || !SND.ctx) return -1;
  const rate = SND.revSrc.playbackRate.value || 1;
  const now = audioTime == null ? SND.ctx.currentTime : audioTime;
  return (SND.revClip0 || 0) + (now - SND.revT0) * rate;
}
function sndApplyRate() {
  if (!SND.ctx) return;
  const recording = sndRecordingRpm();
  const rate = gearPlaybackRate(recording, state.gear);
  if (SND.appliedRate != null && Math.abs(SND.appliedRate - rate) < 0.002) return;
  if (SND.idleSrc) SND.idleSrc.playbackRate.setTargetAtTime(rate, SND.ctx.currentTime, 0.04);
  if (SND.revSrc) {
    SND.revClip0 = Math.max(0, sndClipTime());
    SND.revT0 = SND.ctx.currentTime;
    SND.revSrc.playbackRate.setTargetAtTime(rate, SND.ctx.currentTime, 0.04);
  }
  SND.appliedRate = rate;
  SND.revRate = rate;
}
// Recording rpm from the clip envelope, in clip time so a gear-dependent playback rate stays aligned.
function sndRecordingRpm(audioTime) { if (!SND.on) return SND.IDLE_RPM;
  if (SND.revSrc && SND.revRpm && SND.ctx) { const t = sndClipTime(audioTime), r = SND.revRpm.rpm, i = t / SND.revRpm.dt; if (t >= 0 && i < r.length - 1) { const k = Math.floor(i), f = i - k; return r[k] * (1 - f) + r[k + 1] * f; } }
  return SND.IDLE_RPM; }
// Audible engine rpm: recording rpm scaled by the current gear playback rate.
function sndRpm(audioTime) { const recording = sndRecordingRpm(audioTime); return gearEngineRpm(recording, state.gear); }
// Integrate crank turns across the audio interval so a late frame still matches the sound.
function crankDeltaForAudio(t0, t1) {
  const span = Math.max(0, t1 - t0);
  if (span <= 0) return 0;
  const steps = Math.max(1, Math.ceil(span / 0.02));
  let revs = 0;
  for (let i = 0; i < steps; i++) {
    const t = t0 + span * (i + 0.5) / steps;
    revs += sndRpm(t) / 60 * (span / steps);
  }
  return revs * Math.PI * 2;
}
function sndSetVol(v) { SND.vol = v; try { localStorage.setItem('xsVol', String(v)); } catch (e) {} if (SND.master) sndRamp(SND.master, sndGain(), 0.08); sndUI(); }
function sndSetMute(m) { SND.muted = m; try { localStorage.setItem('xsMute', m ? '1' : '0'); } catch (e) {} if (SND.master) sndRamp(SND.master, sndGain(), 0.08); sndUI(); }
function sndUI() { const bar = document.getElementById('soundBar'); if (!bar) return; bar.hidden = !SND.on;
  const mb = document.getElementById('muteBtn'); mb.textContent = SND.muted || SND.vol === 0 ? '🔇' : '🔊'; mb.setAttribute('aria-pressed', SND.muted ? 'true' : 'false'); mb.title = SND.muted ? 'Sound off. Tap to unmute.' : 'Sound on. Tap to mute.';
  const vs = document.getElementById('volSlider'); if (vs && +vs.value !== SND.vol) vs.value = SND.vol;
  const rb = document.getElementById('revBtn'); if (rb) rb.disabled = !SND.on || !SND.revBuf; }
root.scale.setScalar(1 / 25.4); root.add(labGroup);
parts.forEach(p => root.add(p.obj));
const HOME_OFFSET = v3(30, 7.8, 26.5); // camera offset from the orbit pivot; same framing as the previous home view
const HOME = { pos: v3(30, 12, 26), target: v3(0, 4.2, -0.5) };
function engineBounds() {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  parts.forEach(p => { if (p.obj) box.expandByObject(p.obj); });
  return box;
}
function syncHome() {
  const box = engineBounds();
  if (box.isEmpty()) return HOME;
  box.getCenter(HOME.target);
  HOME.pos.copy(HOME.target).add(HOME_OFFSET);
  return HOME;
}
const LABVIEW = () => { const c = CARB.R.clone().divideScalar(25.4); const m = innerWidth <= 720; return { pos: c.clone().add(m ? v3(13, 1.5, 3) : v3(10.5, 2.5, 4.5)), target: c.clone().add(m ? v3(-0.6, -2.2, 0) : v3(-0.8, -0.8, 2.0)) }; };
function resize() { const w = innerWidth, h = innerHeight; renderer.setSize(w, h, false); camera.aspect = w / h; camera.fov = w < h ? 50 : 38; camera.updateProjectionMatrix();
  if (composer) { composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(w, h); }
  if (heatPass) heatPass.uniforms.uResolution.value.set(w, h);
}
addEventListener('resize', resize); resize();
let camAnim = null;
function flyTo(pos, target, ms = 650) { camAnim = { p0: camera.position.clone(), t0: controls.target.clone(), p1: pos, t1: target, start: performance.now(), ms }; }
function frameObject(obj) {
  const box = new THREE.Box3().setFromObject(obj); const s = box.getBoundingSphere(new THREE.Sphere());
  const r = Math.max(s.radius, 0.6); const dist = r / Math.sin(THREE.MathUtils.degToRad(camera.fov) / 2) * (camera.aspect < 1 ? 1.7 : 1.2);
  const dir = camera.position.clone().sub(controls.target).normalize();
  const pos = s.center.clone().add(dir.clone().multiplyScalar(dist));
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(pos, s.center, Y));
  const up = Y.clone().applyQuaternion(q), right = XV.clone().applyQuaternion(q);
  const halfH = dist * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const shift = innerWidth <= 720 ? up.multiplyScalar(-halfH * 0.42) : right.multiplyScalar(halfH * camera.aspect * 0.28);
  flyTo(pos.add(shift), s.center.clone().add(shift));
}
function home(instant) { const H = syncHome(); const p = H.target.clone().add(H.pos.clone().sub(H.target).multiplyScalar(camera.aspect < 1 ? 1.3 : 1)); if (instant) { camera.position.copy(p); controls.target.copy(H.target); controls.update(); } else flyTo(p, H.target.clone()); }

// ---------- UI ----------
let SPEC = null; const specById = {}; const srcById = {};
let selected = null, isolated = null, hovered = null;
// ---- Dim & Isolate (see-through) ----
const DIM_OPACITY = 0.15, ISO_OPACITY = 0.0025, SEL_OPACITY = 0.5;
const dimmed = new Set();
const dimMatCache = new WeakMap();
const dimMatCacheIso = new WeakMap();
const dimMatCacheSel = new WeakMap();
const outlineMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthWrite: false, depthTest: true });
const selOutlineMat = new THREE.LineBasicMaterial({ color: 0xffe34a, transparent: true, opacity: 0.95, depthWrite: false, depthTest: true });
function cloneKeepShader(m, suffix) { const c = m.clone(); if (m.onBeforeCompile) { c.onBeforeCompile = m.onBeforeCompile; const k = typeof m.customProgramCacheKey === 'function' ? m.customProgramCacheKey() : ''; c.customProgramCacheKey = () => k + suffix; } return c; }
function dimMaterial(m, op) {
  if (m.userData && m.userData.isDimMat && Math.abs(m.opacity - op) < 1e-4) return m;
  const strong = op <= 0.2;
  const cache = !strong ? dimMatCacheSel : (op <= 0.08 ? dimMatCacheIso : dimMatCache);
  if (cache.has(m)) return cache.get(m);
  const d = cloneKeepShader(m, !strong ? 's' : (op <= 0.08 ? 'i' : 'd'));
  d.transparent = true; d.opacity = op; d.depthWrite = !strong;
  if (strong) d.side = THREE.DoubleSide;
  d.userData = Object.assign({}, d.userData, { isDimMat: true }); cache.set(m, d); return d;
}
function isVisMesh(o) { return o && o.isMesh && !o.isLineSegments && !o.userData.dimOutline && !o.userData.selOutline; }
function shouldDimPart(id) { return dimmed.has(id) || !!(isolated && isolated !== id); }
function partOpacity(id) { if (dimmed.has(id)) return DIM_OPACITY; if (isolated && isolated !== id) return ISO_OPACITY; if (selected && selected !== id) return SEL_OPACITY; return 1; }
function partIsGhosted(id) { return typeof state !== 'undefined' && state.lab && typeof ghostable !== 'undefined' && ghostable.has(id) && typeof ghostOf === 'function'; }
function clearOutlines(obj) { obj.children.filter(c => c.userData && (c.userData.dimOutline || c.userData.selOutline)).forEach(c => { obj.remove(c); c.geometry && c.geometry.dispose(); }); }
function addOutlines(p, kind) {
  clearOutlines(p.obj);
  const mat = kind === 'sel' ? selOutlineMat : outlineMat;
  const flag = kind === 'sel' ? 'selOutline' : 'dimOutline';
  p.obj.children.filter(isVisMesh).forEach(mesh => { const line = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 28), mat); line.userData[flag] = true; line.userData.partId = p.id; line.renderOrder = 8; line.raycast = function () {}; p.obj.add(line); });
}
function refreshPartVisual(id) {
  const p = byId[id]; if (!p) return;
  const op = partOpacity(id); const fade = op < 1; const strong = op <= 0.2;
  const isoFade = !!(isolated && isolated !== id && !dimmed.has(id));
  p.obj.children.slice().forEach(o => {
    if (!isVisMesh(o)) return;
    if (!o.userData.baseMat && !(o.material.userData && o.material.userData.isDimMat)) o.userData.baseMat = o.material;
    const base = o.userData.baseMat || o.material;
    const src = partIsGhosted(id) ? ghostOf(base) : base;
    if (partIsGhosted(id)) o.userData.solid = base;
    else if (o.userData.solid) delete o.userData.solid;
    if (fade) { o.material = dimMaterial(src, op); o.castShadow = !strong && QUALITY.shadows; o.receiveShadow = QUALITY.shadows; }
    else { o.material = src; o.castShadow = o.receiveShadow = QUALITY.shadows; }
    o.userData.isoFade = isoFade;
  });
  if (dimmed.has(id)) addOutlines(p, 'dim');
  else if (selected === id) addOutlines(p, 'sel');
  else clearOutlines(p.obj);
}
function refreshAllVisuals() { parts.forEach(p => refreshPartVisual(p.id)); if (typeof syncBikeFade === 'function') syncBikeFade(); }
function syncDimIsoUI() {
  const on = !!selected, isDim = !!(selected && dimmed.has(selected)), isIso = !!isolated;
  document.querySelectorAll('.dim-btn').forEach(b => { b.textContent = innerWidth <= 720 ? (isDim ? 'See-through ✓' : 'See-through') : (isDim ? 'Transparent ✓' : 'Make Transparent'); b.classList.toggle('hot', isDim); b.setAttribute('aria-pressed', isDim ? 'true' : 'false'); b.title = isDim ? 'This part is see-through (15%). Tap to make it solid again.' : 'See through this part (15% opacity).'; });
  document.querySelectorAll('.iso-btn').forEach(b => { b.textContent = isIso ? 'Show all' : 'Isolate'; b.classList.toggle('hot', false); b.setAttribute('aria-pressed', isIso ? 'true' : 'false'); b.title = isIso ? 'Show every part again, but keep this one selected.' : 'Fade every other part (0.25% opacity) so this one stands out.'; });
  const ib = $('#isoBanner'), db = $('#dimBanner');
  if (isIso) { ib.hidden = false; $('#isoBannerText').textContent = 'ISOLATED: ' + byId[isolated].name + '  (tap to exit)'; } else ib.hidden = true;
  const n = dimmed.size, undim = $('#undimAllBtn');
  if (n === 0) db.hidden = true;
  else { db.hidden = false; if (n === 1) { $('#dimBannerText').textContent = 'TRANSPARENT: ' + byId[[...dimmed][0]].name + '  (tap to undo)'; undim.hidden = true; } else { $('#dimBannerText').textContent = n + ' parts transparent'; undim.hidden = false; } }
  document.body.classList.toggle('has-banners', isIso || n > 0);
  document.body.classList.toggle('has-iso', isIso);
  const bar = $('#isoBar'); if (bar) { bar.hidden = !isIso; if (isIso && $('#isoName')) $('#isoName').textContent = byId[isolated].name; }
}
function setDim(id, on) { if (!id || !byId[id]) return; if (typeof setHover === 'function') setHover(null); if (on) dimmed.add(id); else dimmed.delete(id); refreshPartVisual(id); syncDimIsoUI(); buildList(); }
function toggleDim(id) { if (!id) return; setDim(id, !dimmed.has(id)); }
function undimAll() { dimmed.clear(); refreshAllVisuals(); syncDimIsoUI(); if (typeof buildList === 'function') buildList(); else highlightList(); }
function exitIsolate() { if (!isolated) return; isolated = null; refreshAllVisuals(); syncDimIsoUI(); buildList(); }
function clearSelection() {
  isolated = null; selected = null;
  refreshAllVisuals();
  const info = $('#info'); if (info) info.hidden = true;
  highlightList(); syncDimIsoUI(); if (typeof buildList === 'function') buildList();
}
function selectPart(id, opts = {}) {
  const p = byId[id]; if (!p) return;
  if (typeof setHover === 'function') setHover(null);
  selected = id;
  if (isolated && isolated !== id) isolated = null;
  refreshAllVisuals();
  renderInfo(p); highlightList(); syncDimIsoUI();
  if (typeof buildList === 'function' && $('#list') && !$('#list').hidden) buildList();
  if (opts.frame) frameObject(p.obj);
  if (typeof state !== 'undefined' && state.lab && typeof glow === 'function') glow([id]);
}
function isolate(id, opts = {}) {
  const p = byId[id]; if (!p) return;
  if (typeof setHover === 'function') setHover(null);
  selected = id; isolated = id;
  if (typeof state !== 'undefined' && state.lab) parts.forEach(q => { q.obj.visible = q.carb || LABSHOW.has(q.id) || q.id === id; });
  else parts.forEach(q => { q.obj.visible = true; });
  if (typeof grid !== 'undefined') grid.visible = true;
  refreshAllVisuals();
  if (!opts.keepList) { const list = $('#list'); if (list) list.hidden = true; }
  renderInfo(p); highlightList(); syncDimIsoUI();
  if (opts.keepList && typeof buildList === 'function' && $('#list') && !$('#list').hidden) buildList();
  if (typeof applyTransforms === 'function') applyTransforms();
  if (!opts.keepCam) frameObject(p.obj);
}

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const badge = s => `<span class="badge ${s.status === 'verified' ? 'ok' : 'warn'}">${s.status === 'verified' ? '✓ verified' : '⚠ unverified'}</span>${s.fromStd ? '' : ''}`;

const PN = (window.PN_CATALOG && window.PN_CATALOG.parts) || {};
const PN_FOOT = (window.PN_CATALOG && window.PN_CATALOG.meta && window.PN_CATALOG.meta.footnote) || 'OEM numbers; verify fitment by VIN with a dealer.';
function pnRec(id) { return PN[id] || null; }
function pnNumber(rec) {
  if (!rec) return 'unverified';
  const n = rec.number;
  if (n && typeof n === 'object') {
    const v = (typeof state !== 'undefined' && state.variant) ? state.variant : null;
    return n[v] || Object.values(n).join(' / ');
  }
  return n || 'unverified';
}
function pnHay(rec) {
  if (!rec) return '';
  const n = rec.number;
  const nums = n && typeof n === 'object' ? Object.values(n).join(' ') : (n || '');
  return [nums, rec.supersededFrom || '', rec.catalogOriginal || '', rec.notes || ''].join(' ').toLowerCase();
}
function pnBlockHTML(rec) {
  const num = pnNumber(rec);
  const ok = rec && rec.confidence === 'verified';
  const ss = rec && rec.supersededFrom;
  const note = rec && rec.notes;
  return `<div class="spec pn-block"><div class="k"><span>OEM part no.</span><span class="badge ${ok ? 'ok' : 'warn'}">${ok ? '✓ verified' : 'unverified'}</span></div><div class="v">${esc(num)}</div>${ss ? `<div class="n">Supersedes ${esc(ss)}</div>` : ''}${note ? `<div class="n">${esc(note)}</div>` : ''}<div class="n pn-foot">${esc(PN_FOOT)}</div></div>`;
}
function fillPnFoot() { const el = document.getElementById('pnFoot'); if (el) el.textContent = PN_FOOT; }

function renderInfo(p) {
  $('#infoSys').textContent = SYS[p.sys]; $('#infoName').textContent = p.name; $('#infoFn').textContent = p.fn;
  const used = new Set();
  $('#infoSpecs').innerHTML = pnBlockHTML(pnRec(p.id)) + ((p.specs || []).map(id => specById[id]).filter(Boolean).map(s => {
    s.sources.forEach(x => used.add(x));
    return `<div class="spec"><div class="k"><span>${esc(s.label)}</span><span>${badge(s)}</span></div><div class="v">${esc(s.value)}</div>${s.note ? `<div class="n">${esc(s.note)}</div>` : ''}<div class="n">Sources: ${s.sources.map(esc).join(', ')}</div></div>`;
  }).join('') || '<div class="spec n">No spec values are linked to this part. Its shape is illustrative.</div>');
  $('#infoSrc').innerHTML = used.size ? `<div class="src"><b>Sources</b>${[...used].map(id => srcById[id]).filter(Boolean).map(s => s.urls.length ? `<a href="${s.urls[0]}" target="_blank" rel="noopener">[${s.id}] ${esc(s.title)}</a>` : `<div>[${s.id}] ${esc(s.title)}</div>`).join('')}</div>` : '';
  $('#info').hidden = false; syncDimIsoUI();
}
function showAll(keepCam) {
  isolated = null; selected = null;
  parts.forEach(q => q.obj.visible = !state.lab || q.carb || LABSHOW.has(q.id)); grid.visible = true;
  refreshAllVisuals();
  $('#isoBar').hidden = true; $('#info').hidden = true; highlightList(); syncDimIsoUI();
  if (!keepCam) { if (state.lab) { const v = LABVIEW(); flyTo(v.pos, v.target); } else home(); }
}
function buildList() {
  fillPnFoot();
  const q = ($('#search').value || '').toLowerCase();
  const html = Object.entries(SYS).map(([k, label]) => {
    const items = parts.filter(p => p.sys === k && (!q || p.name.toLowerCase().includes(q) || pnHay(pnRec(p.id)).includes(q)));
    if (!items.length) return '';
    return `<div class="grp">${label} <small>(${items.length})</small></div>` + items.map(p => `<button class="item${dimmed.has(p.id) ? ' is-dim' : ''}${isolated === p.id ? ' is-iso' : ''}" data-id="${p.id}"><span class="item-main"><span>${esc(p.name)}</span><span class="pn">${esc(pnNumber(pnRec(p.id)))}</span></span>${dimmed.has(p.id) ? '<span class="dim-tag" title="Transparent — tap to undo">CLEAR</span>' : ''}${isolated === p.id ? '<span class="iso-tag">ISO</span>' : ''}</button>`).join('');
  }).join('');
  $('#listBody').innerHTML = html || '<p class="muted">No matches</p>';
  highlightList();
}
function highlightList() { document.querySelectorAll('.item').forEach(b => b.classList.toggle('sel', b.dataset.id === selected)); }
$('#listBody').addEventListener('click', e => { const tag = e.target.closest('.dim-tag'); const b = e.target.closest('.item'); if (tag && b) { e.stopPropagation(); toggleDim(b.dataset.id); return; } if (b) isolate(b.dataset.id, { keepCam: true, keepList: true }); });
fillPnFoot(); $('#search').addEventListener('input', buildList);
$('#partsBtn').onclick = () => { $('#list').hidden = !$('#list').hidden; if (!$('#list').hidden && innerWidth <= 720) { $('#info').hidden = true; $('#lab').classList.add('min'); } };
$('#listClose').onclick = () => $('#list').hidden = true;
$('#infoClose').onclick = () => { $('#info').hidden = true; };
const SHEET_KEY = 'xsSheetSize';
const SHEET_STOPS = { s: 0.30, m: 0.50, l: 0.92 };
const SHEET_ORDER = ['s', 'm', 'l'];
const SHEET_LABEL = { s: 'Small', m: 'Half', l: 'Full' };
const sheetCtl = (() => {
  let size = 's';
  try { const v = localStorage.getItem(SHEET_KEY); if (SHEET_STOPS[v]) size = v; } catch (e) {}
  function nfSafe() { const n = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nf-safe')); return Number.isFinite(n) ? n : 64; }
  function isPhoneSheet() { return matchMedia('(max-width:720px)').matches; }
  function heightFor(sz) { return Math.round(innerHeight * SHEET_STOPS[sz]); }
  function apply(sz, px) {
    size = sz;
    document.body.dataset.sheet = sz;
    const h = Math.round(px != null ? px : heightFor(sz));
    const els = document.querySelectorAll('#info, #list');
    const phone = isPhoneSheet();
    document.body.classList.add('sheet-drag');
    document.documentElement.style.setProperty('--sheet-h', h + 'px');
    els.forEach(el => {
      if (phone) { el.style.height = h + 'px'; el.style.maxHeight = h + 'px'; }
      else { el.style.height = ''; el.style.maxHeight = ''; }
    });
    els.forEach(el => el.offsetHeight);
    document.body.classList.remove('sheet-drag');
    document.querySelectorAll('.sheetSize').forEach(b => {
      b.textContent = SHEET_LABEL[sz];
      b.title = 'Sheet size: ' + SHEET_LABEL[sz] + '. Tap to cycle Small / Half / Full.';
      b.setAttribute('aria-label', b.title);
    });
  }
  function persist() { try { localStorage.setItem(SHEET_KEY, size); } catch (e) {} }
  function set(sz) { if (!SHEET_STOPS[sz]) return; apply(sz); persist(); }
  function cycle() { set(SHEET_ORDER[(SHEET_ORDER.indexOf(size) + 1) % SHEET_ORDER.length]); }
  function snap(px) {
    const frac = px / innerHeight;
    let best = 's', d = Infinity;
    for (const k of SHEET_ORDER) { const e = Math.abs(frac - SHEET_STOPS[k]); if (e < d) { d = e; best = k; } }
    set(best);
  }
  apply(size);
  document.querySelectorAll('.sheetSize').forEach(b => b.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); cycle(); }));
  function bindGrab(sheet) {
    const grab = sheet && sheet.querySelector('.grab'); if (!grab) return;
    let drag = null;
    grab.addEventListener('pointerdown', e => {
      if (e.button) return;
      e.preventDefault(); e.stopPropagation();
      drag = { y: e.clientY, h: sheet.getBoundingClientRect().height };
      document.body.classList.add('sheet-drag');
      try { grab.setPointerCapture(e.pointerId); } catch (err) {}
    });
    const finish = e => {
      if (!drag) return;
      const h = Math.max(innerHeight * 0.22, Math.min(innerHeight * 0.96, drag.h + (drag.y - e.clientY)));
      drag = null; document.body.classList.remove('sheet-drag'); snap(h);
    };
    grab.addEventListener('pointermove', e => {
      if (!drag) return;
      const h = Math.max(innerHeight * 0.22, Math.min(innerHeight * 0.96, drag.h + (drag.y - e.clientY)));
      const hx = Math.round(h);
      document.documentElement.style.setProperty('--sheet-h', hx + 'px');
      document.querySelectorAll('#info, #list').forEach(el => { el.style.height = hx + 'px'; el.style.maxHeight = hx + 'px'; });
    });
    grab.addEventListener('pointerup', finish);
    grab.addEventListener('pointercancel', () => { if (!drag) return; drag = null; document.body.classList.remove('sheet-drag'); apply(size); });
  }
  bindGrab(document.getElementById('info'));
  bindGrab(document.getElementById('list'));
  addEventListener('resize', () => { if (!document.body.classList.contains('sheet-drag')) apply(size); });
  return { get size() { return size; }, set, cycle, apply };
})();

$('#backBtn').onclick = () => { if (isolated || selected) clearSelection(); else showAll(); };
$('#dimBtn').onclick = () => toggleDim(selected);
$('#isoDimBtn').onclick = () => toggleDim(isolated || selected);
$('#isoBtn').onclick = () => { if (!selected) return; if (isolated === selected) exitIsolate(); else isolate(selected); };
$('#isoBanner').onclick = () => clearSelection();
$('#dimBannerText').onclick = () => { if (dimmed.size === 1) toggleDim([...dimmed][0]); };
$('#undimAllBtn').onclick = e => { e.stopPropagation(); undimAll(); };
$('#resetBtn').onclick = () => { if (state.lab) setLab(false); dimmed.clear(); isolated = null; state.explode = 0; $('#explode').value = 0; state.spinning = false; state.rpm = 0; state.animRpm = 0; sndStop(); $('#crankBtn').textContent = '▶ Run engine'; $('#crankBtn').classList.remove('active'); state.theta = 22 * DEG; updateKinematics(); applyTransforms(); showAll(true); home(); refreshAllVisuals(); syncDimIsoUI(); buildList(); updateGauge(); };
$('#explode').addEventListener('input', e => { state.explode = +e.target.value; applyTransforms();
  if (!isolated && !camAnim && !state.lab ) { syncHome(); const want = HOME.pos.distanceTo(HOME.target) * (camera.aspect < 1 ? 1.3 : 1) * (1 + 0.95 * state.explode), d = camera.position.distanceTo(controls.target);
    const t = HOME.target.clone(); const dirc = camera.position.clone().sub(controls.target);
    controls.target.copy(t); camera.position.copy(t).add(dirc.setLength(Math.max(d, want))); } });
$('#crankBtn').onclick = () => { state.spinning = !state.spinning; $('#crankBtn').textContent = state.spinning ? (innerWidth <= 720 ? '❚❚ Stop' : '❚❚ Stop engine') : '▶ Run engine'; $('#crankBtn').classList.toggle('active', state.spinning); if (state.spinning) { ensureEngineFx(); sndStart(); } else { state.rpm = 0; sndStop(); } updateGauge(); };
$('#revBtn').onclick = () => sndRev();
$('#muteBtn').onclick = () => sndSetMute(!SND.muted);
$('#volSlider').addEventListener('input', e => { const v = +e.target.value; if (SND.muted && v > 0) SND.muted = false; sndSetVol(v); });
addEventListener('keydown', e => { if ((e.key === 'r' || e.key === 'R') && state.spinning && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) sndRev(); });
$('#gear').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.gear = b.dataset.g; document.querySelectorAll('#gear button').forEach(x => x.classList.toggle('on', x === b)); if (state.spinning) { state.rpm = sndRpm(); sndApplyRate(); } updateKinematics(); applyTransforms(); updateGauge(); });
$('#specBtn').onclick = () => { $('#specSheet').hidden = false; };
$('#qualityBtn').onclick = () => { QUALITY.level = QUALITY.level === 'high' ? 'low' : 'high'; try { localStorage.setItem('xsQ', QUALITY.level); } catch (e) {} applyQuality(); if (state.lab) applyGhost(true); };
$('#specClose').onclick = () => { $('#specSheet').hidden = true; };
$('#specSheet').addEventListener('click', e => { if (e.target.id === 'specSheet') $('#specSheet').hidden = true; });
addEventListener('keydown', e => { if (e.key === 'Escape') { if (!$('#specSheet').hidden) $('#specSheet').hidden = true; else if (isolated || selected) clearSelection(); else if (state.lab) setLab(false); } });

// ---- glow helper (used by Carb lab chapters)
const glowMats = new Map(); let glowing = [];
function glow(ids) { glowing.forEach(id => byId[id]?.obj.children.forEach(m => { if (glowMats.has(m)) { m.material = glowMats.get(m); glowMats.delete(m); } }));
  glowing = ids.filter(id => byId[id] && !ghostable.has(id));
  glowing = glowing.filter(id => !shouldDimPart(id));
  glowing.forEach(id => byId[id].obj.children.filter(isVisMesh).forEach(m => { glowMats.set(m, m.material); const hm = m.material.clone(); if (m.material.onBeforeCompile) { hm.onBeforeCompile = m.material.onBeforeCompile; const k = m.material.customProgramCacheKey(); hm.customProgramCacheKey = () => k + 'h'; } hm.emissive = new THREE.Color(0xff7a1a); hm.emissiveIntensity = 0.45; m.material = hm; })); }
// ---- Carb lab
const LABSHOW = new Set(['carb-left', 'carb-sync', 'fuel-tee', 'intake-R', 'intake-L', 'boot-R', 'boot-L']);
let chapter = 'overview';
function setLab(on) {
  if (isolated) exitIsolate();
  state.lab = on; labGroup.visible = on; $('#lab').hidden = !on; $('#labBtn').classList.toggle('active', on); document.body.classList.toggle('lab', on);
  parts.forEach(q => q.obj.visible = !on || q.carb || LABSHOW.has(q.id));
  applyGhost(on); if (!on) { glow([]); CST.t = 0; CST.choke = 0; CST.slide = 0; updateCarb(); setK('carb-floats'); setK('carb-needle-valve'); applyTransforms(); home(); }
  else { state.explode = 0; $('#explode').value = 0; applyTransforms(); const v = LABVIEW(); flyTo(v.pos, v.target, 900); renderChapter(chapter); }
}
function renderChapter(k) { chapter = k; const c = CH.find(x => x.k === k);
  $('#labTabs').innerHTML = CH.map(x => `<button data-k="${x.k}" class="${x.k === k ? 'on' : ''}">${esc(x.t)}</button>`).join('');
  $('#labText').innerHTML = c.html + `<p class="parts">Parts: ${c.parts.map(id => `<a href="#" data-id="${id}">${esc(byId[id].name)}</a>`).join(' · ')}</p>`;
  setThrottle(c.th); CST.choke = c.choke || 0; $('#chokeBtn').classList.toggle('active', !!CST.choke); if (c.pump) CST.pump = 1; glow(c.parts); }
function setThrottle(t) { CST.t = t; $('#throttle').value = t; $('#thrVal').textContent = Math.round(t * 100) + '%'; }
$('#labBtn').onclick = () => setLab(!state.lab);
$('#labClose').onclick = () => setLab(false);
$('#labMin').onclick = () => $('#lab').classList.toggle('min');
$('#labTabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) renderChapter(b.dataset.k); });
$('#labText').addEventListener('click', e => { const a = e.target.closest('a[data-id]'); if (a) { e.preventDefault(); isolate(a.dataset.id); } });
$('#throttle').addEventListener('input', e => { const t = +e.target.value; if (t - CST.t > 0.15) CST.pump = 1; setThrottle(t); });
$('#snapBtn').onclick = () => { CST.pump = 1; setThrottle(CST.t < 0.5 ? 0.9 : 0.05); };
$('#chokeBtn').onclick = () => { CST.choke = CST.choke ? 0 : 1; $('#chokeBtn').classList.toggle('active', !!CST.choke); };
$('#flowBtn').onclick = () => { CST.flow = !CST.flow; $('#flowBtn').classList.toggle('active', CST.flow); };

function renderSpecTable() {
  const sysName = { engine: 'Engine', dims: 'Bore / stroke / displacement', bottom: 'Bottom end (crank, rods)', top: 'Cylinders & pistons', head: 'Cylinder head', valvetrain: 'SOHC cam, rockers & valves', clutch: 'Primary drive & clutch', gearbox: 'Transmission & shifter', drive: 'Final drive', oil: 'Lubrication', ignition: 'Ignition & electrics', fuel: 'Intake & air cleaner', carb: 'Carburetors (Mikuni BS38)', perf: 'Performance & capacities' };
  let cur = null, html = '<table><tr><th>Spec</th><th>Value</th><th>Status</th><th>Sources</th></tr>';
  const list = [...SPEC.specs].sort((a, b) => Object.keys(sysName).indexOf(a.system) - Object.keys(sysName).indexOf(b.system));
  list.forEach(s => {
    if (s.system !== cur) { cur = s.system; html += `<tr><th colspan="4" style="padding-top:14px">${sysName[cur] || cur}</th></tr>`; }
    html += `<tr><td>${esc(s.label)}</td><td>${esc(s.value)}${s.note ? `<div class="muted" style="font-size:11.5px">${esc(s.note)}</div>` : ''}</td><td>${badge(s)}</td><td>${s.sources.map(id => { const x = srcById[id]; return x && x.urls[0] ? `<a href="${x.urls[0]}" target="_blank" rel="noopener" title="${esc(x.title)}">${id}</a>` : id; }).join(', ')}</td></tr>`;
  });
  const nv = SPEC.specs.filter(s => s.status === 'verified').length;
  html = `<p class="muted"><b>${nv}</b> of ${SPEC.specs.length} values are verified (2+ independent sources) and <b>${SPEC.specs.length - nv}</b> are flagged unverified.</p>` + html;
  html += '</table><h3 style="margin-top:18px">Sources</h3>' + SPEC.sources.map(s => `<div class="src" style="margin:4px 0"><b>${s.id}</b>: ${esc(s.title)} ${s.urls.map(u => `<a style="display:inline" href="${u}" target="_blank" rel="noopener">${esc(u)}</a>`).join(' ')}</div>`).join('');
  html += `<h3 style="margin-top:18px">What is approximate</h3><p class="muted">The 3D model is procedural. Bore (75 mm), stroke (74 mm), the 360° crank with its in-line crank pins, the 130 mm 447-type rods, valve head sizes (41 / 35 mm), cam timing, lobe lifts and rocker ratio, the gear tooth counts and ratios (primary 72/27, gearbox, secondary 34/17), and the BS38 jetting use the sourced figures above. Derived rather than published: bore pitch 120 mm (crank width D 186 − wheel-pair width C 66), deck height 205.7 mm (8.1 in, forum measurement), compression height about 38.7 mm, included valve angle 76° (forum). Not published, and drawn from the CMSNL exploded views, shop-manual illustrations and the reference photos listed in the README: the cylinder forward-incline angle (drawn at 10° from photos), the valve length, the head and cover heights (scaled from photos), the crankcase, cover, head and fin contours, fin counts, shaft positions in the case, and fastener counts. The cam-lobe profile, the rocker motion and the CV-slide lift curve in the animation are illustrations of the principles, not measured data.</p>`;
  html += `<h3 style="margin-top:18px">Engine sound</h3><p class="muted">${esc(SND.credit)} <a style="display:inline" href="https://www.youtube.com/watch?v=cs-Xjl4W1aM" target="_blank" rel="noopener">Source video</a> · <a style="display:inline" href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noopener">CC BY 3.0</a>. The bike in the recording is a 1980-era XS650 Special (3G5), which uses the same 447-type 653 cc engine family. The rpm readout during the throttle blips is estimated from the recording, not read from a tachometer.</p>`;
  $('#specTable').innerHTML = html;
}
// picking
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
const TAP_PX = 10, TAP_MS = 650;
let down = null;
canvas.addEventListener('pointerdown', e => {
  if (!mouseLegend.isSelectEvent(e)) { down = null; return; }
  down = { x: e.clientX, y: e.clientY, t: performance.now(), button: e.button };
});
canvas.addEventListener('pointercancel', () => { down = null; });
canvas.addEventListener('pointerup', e => {
  if (!mouseLegend.isSelectEvent(e) || !down || down.button !== e.button) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y); const dt = performance.now() - down.t; down = null;
  if (moved > TAP_PX || dt > TAP_MS) return;
  const hit = pick(e);
  if (hit) { if (isolated === hit && selected === hit) frameObject(byId[hit].obj); else selectPart(hit); }
  else if (isolated || selected) clearSelection();
});
canvas.addEventListener('pointermove', e => { if (e.pointerType !== 'mouse' || down) return; const h = pick(e); if (h !== hovered) setHover(h); });
function pick(e) {
  const r = canvas.getBoundingClientRect(); ndc.set((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hits = ray.intersectObjects(parts.filter(p => p.obj.visible).map(p => p.obj), true).filter(h => !(state.lab && ghostable.has(h.object.userData.partId)));
  return hits.length ? hits[0].object.userData.partId : null;
}
const partMenu = installPartMenu({
  canvas, pick,
  partName: id => byId[id]?.name || '',
  partOem: id => pnNumber(pnRec(id)),
  isDimmed: id => dimmed.has(id),
  isIsolated: id => isolated === id,
  toggleDim, isolate, exitIsolate,
  isMenuEvent: e => mouseLegend.isMenuEvent(e),
  isBound: button => mouseLegend.isBound(button),
  menuButton: () => mouseLegend.menuButton(),
});
window.__gsPartMenu = partMenu;
const hoverMats = new Map();
function setHover(id) {
  if (hovered) byId[hovered]?.obj.children.forEach(m => { if (hoverMats.has(m)) { m.material = hoverMats.get(m); hoverMats.delete(m); } });
  hovered = id; canvas.style.cursor = id ? 'pointer' : 'default';
  if (id && id !== selected && !shouldDimPart(id) && !glowing.includes(id) && !(state.lab && ghostable.has(id))) byId[id].obj.children.filter(isVisMesh).forEach(m => { hoverMats.set(m, m.material); const hm = m.material.clone(); if (m.material.onBeforeCompile) { hm.onBeforeCompile = m.material.onBeforeCompile; const k = m.material.customProgramCacheKey(); hm.customProgramCacheKey = () => k + 'h'; } hm.emissive = new THREE.Color(0xffe34a); hm.emissiveIntensity = 0.35; m.material = hm; });
}
// level of detail: small detail meshes (fasteners, lettering, fin lips, gauze rings) are hidden when the camera is far away, and sooner in Fast mode
let lodShown = true; const rpmEl = document.getElementById('rpmVal');
function lodUpdate(force) { const dist = camera.position.distanceTo(controls.target); const lim = QUALITY.level === 'high' ? 75 : 38; const show = dist < lim;
  if (show !== lodShown || force) { lodShown = show; detailMeshes.forEach(m => { m.visible = show; }); } }
// loop
let last = performance.now();
let lastAudio = null;
let gaugeClock = 0;
function tick(now) {
  const rawDt = (now - last) / 1000; last = now;
  const dt = Math.min(0.05, rawDt);
  // Crank angle follows the audio clock so animation rpm stays with the soundtrack even if a frame is late.
  const spinDt = Math.max(0, rawDt);
  if (state.spinning) {
    sndApplyRate();
    const tgt = sndRpm();
    // Crank speed follows the audible engine rpm, including the gear playback rate.
    state.rpm = tgt;
    state.recordingRpm = sndRecordingRpm();
    let d;
    if (SND.ctx && SND.on) {
      const audioNow = SND.ctx.currentTime;
      if (lastAudio == null) lastAudio = audioNow;
      d = crankDeltaForAudio(lastAudio, audioNow);
      lastAudio = audioNow;
    } else d = spinDt * (state.rpm / 60) * Math.PI * 2;
    const prev = state.theta;
    state.theta += d;
    state.animRpm = rawDt > 0 ? (d / rawDt) * 60 / (Math.PI * 2) : 0;
    // animRpm equals the commanded rpm unless the pause cap clipped this frame.
    updateKinematics(d);
    updateCamChain();
    if (rpmEl) rpmEl.textContent = Math.round(state.rpm / 10) * 10 + ' rpm';
    const fx = ensureEngineFx();
    fx.update(spinDt, { running: true, rpm: state.rpm, psi: cyclePsi(), explode: state.explode, lab: state.lab });
    state._prevTheta = prev;
  } else {
    lastAudio = null;
    state.animRpm = 0;
    if (engineFx) engineFx.update(dt, { running: false, rpm: 0, psi: cyclePsi(), explode: state.explode, lab: state.lab });
    chainLinks.visible = false;
  }
  lodUpdate();
  if (state.lab) { const tgt = slideTarget(CST.t) * (CST.choke && CST.t < 0.1 ? 0.6 : 1); CST.slide += (tgt - CST.slide) * Math.min(1, dt * 3.2); updateCarb(); updateFlows(dt); }
  if (state.spinning || state.lab) applyTransforms();
  if (camAnim) { const t = Math.min(1, (now - camAnim.start) / camAnim.ms), e = 1 - Math.pow(1 - t, 3);
    camera.position.lerpVectors(camAnim.p0, camAnim.p1, e); controls.target.lerpVectors(camAnim.t0, camAnim.t1, e); if (t >= 1) camAnim = null; }
  controls.update();
  updateHeatPass();
  updateGauge();
  if (QUALITY.ao && composer) composer.render(); else renderer.render(scene, camera);
  requestAnimationFrame(tick);
}
function updateHeatPass() {
  if (!heatPass || !engineFx) return;
  const hs = engineFx.heatState();
  heatPass.uniforms.uTime.value = performance.now() / 1000;
  heatPass.uniforms.uStrength.value = (state.spinning && QUALITY.level === 'high') ? 1 : 0;
  root.updateMatrixWorld(true);
  const toUv = (p) => {
    const w = p.clone(); root.localToWorld(w); w.project(camera);
    return { x: w.x * 0.5 + 0.5, y: w.y * 0.5 + 0.5 };
  };
  if (hs.anchors[0]) { const a = toUv(hs.anchors[0]); heatPass.uniforms.uP0.value.set(a.x, a.y); }
  if (hs.anchors[1]) { const b = toUv(hs.anchors[1]); heatPass.uniforms.uP1.value.set(b.x, b.y); }
}
function setupGauges() {
  const btn = document.getElementById('gaugeBtn');
  const panel = document.getElementById('gaugePanel');
  if (!btn || !panel) return;
  let on = false;
  try { on = localStorage.getItem('xsGauges') === '1'; } catch (e) {}
  const apply = () => {
    panel.hidden = !on;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.textContent = on ? 'Gauges on' : 'Gauges';
    if (on) updateGauge();
  };
  btn.addEventListener('click', () => { on = !on; try { localStorage.setItem('xsGauges', on ? '1' : '0'); } catch (e) {} apply(); });
  apply();
}
function updateGauge() {
  const panel = document.getElementById('gaugePanel');
  if (!panel || panel.hidden) return;
  const rpm = state.spinning ? state.rpm : 0;
  const mph = state.spinning ? roadSpeedMph(rpm, state.gear) : 0;
  const hp = state.spinning ? horsepowerAt(rpm) : 0;
  const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  set('gRpm', Math.round(rpm) + '');
  set('gGear', state.gear);
  set('gMph', mph.toFixed(1));
  set('gKmh', (mph * 1.60934).toFixed(1));
  set('gHp', hp.toFixed(1));
  set('gOut', state.gear === 'N' || !state.spinning ? '0' : Math.round(rpm / overallRatio(state.gear)) + '');
  const note = document.querySelector('#gaugePanel .gaugeNote');
  if (note) note.textContent = state.gear === 'N'
    ? 'Neutral: engine rpm follows the free-rev recording, and road speed is 0. Horsepower is an estimate.'
    : 'In gear, road speed is the speed this recording rpm would make in 5th. Engine rpm is whatever that road speed needs in the selected gear, capped at the unverified 7,500 rpm redline. Horsepower is an estimate.';
  drawSpeedo(mph);
}
function drawSpeedo(mph) {
  const cv = document.getElementById('speedo'); if (!cv) return;
  const g = cv.getContext('2d'); const w = cv.width, h = cv.height;
  g.clearRect(0, 0, w, h);
  const cx = w / 2, cy = h * 0.62, r = Math.min(w, h) * 0.42;
  g.strokeStyle = 'rgba(255,255,255,.18)'; g.lineWidth = 8; g.beginPath(); g.arc(cx, cy, r, Math.PI * 0.85, Math.PI * 2.15); g.stroke();
  const maxMph = 120;
  const frac = Math.max(0, Math.min(1, mph / maxMph));
  g.strokeStyle = '#ff7a1a'; g.beginPath(); g.arc(cx, cy, r, Math.PI * 0.85, Math.PI * 0.85 + frac * Math.PI * 1.3); g.stroke();
  const ang = Math.PI * 0.85 + frac * Math.PI * 1.3;
  g.strokeStyle = '#f4f7fb'; g.lineWidth = 2; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(ang) * (r - 8), cy + Math.sin(ang) * (r - 8)); g.stroke();
  g.fillStyle = '#93a0ae'; g.font = '11px system-ui'; g.textAlign = 'center';
  g.fillText('0', cx - r + 6, cy + 16); g.fillText('120', cx + r - 8, cy + 16);
}
async function init() {
  for (let i = 0; i < 4 && !SPEC; i++) { try { SPEC = await (await fetch('specs.json', { cache: 'no-cache' })).json(); } catch (e) { await new Promise(r => setTimeout(r, 400 * (i + 1))); } }
  if (!SPEC) { SPEC = { specs: [], sources: [] }; console.warn('specs.json failed'); }
  SPEC.specs.forEach(s => specById[s.id] = s); SPEC.sources.forEach(s => srcById[s.id] = s);
  buildStatic(); updateKinematics(); updateCarb(); applyTransforms(); applyQuality(); ensureEngineFx(); home(true); buildList(); renderSpecTable(); setupGauges();
  $('#loading').remove(); setTimeout(() => { const h = $('#hint'); if (h) h.style.opacity = 0; }, 6000);
  if (new URLSearchParams(location.search).has('lab')) setLab(true);
  requestAnimationFrame(tick);
}
window.__gs = { SND, sndRev, sndRpm, lodUpdate, detailMeshes, parts, byId, isolate, showAll, selectPart, camera, controls, toggleDim, undimAll, exitIsolate, clearSelection, sheetCtl, get isolated() { return isolated; }, get selected() { return selected; }, dimmed, state, CST, QUALITY, setLab, renderChapter, setThrottle, view: (p, t) => { camAnim = null; camera.position.set(...p); controls.target.set(...t); controls.update(); }, setQuality: l => { QUALITY.level = l; applyQuality(); }, setExplode: k => { const el = $('#explode'); el.value = k; el.dispatchEvent(new Event('input')); }, step: (n = 1, d = 0.05) => { for (let i = 0; i < n; i++) { state.theta += d; updateKinematics(d); } applyTransforms(); }, renderer, engineBounds, home,
  roadSpeedMph, horsepowerAt, overallRatio, sparkAdvanceDeg,
  sampleRun: () => ({ spinning: state.spinning, gear: state.gear, recordingRpm: sndRecordingRpm(), soundRpm: sndRpm(), playbackRate: gearPlaybackRate(sndRecordingRpm(), state.gear), animRpm: state.animRpm, displayRpm: state.rpm, mph: roadSpeedMph(state.spinning ? state.rpm : 0, state.gear), hp: horsepowerAt(state.spinning ? state.rpm : 0), theta: state.theta, audioReady: !!(SND.idleBuf && SND.revBuf) }),
  setGear: g => { state.gear = g; document.querySelectorAll('#gear button').forEach(x => x.classList.toggle('on', x.dataset.g === g)); if (state.spinning) { state.rpm = sndRpm(); sndApplyRate(); } updateKinematics(); applyTransforms(); updateGauge(); },
  gearEngineRpm, gearPlaybackRate,
};
init();
// ---------- Ask-the-engine: synonyms (1978 Yamaha XS650E) ----------
// Tightening torques are intentionally omitted: none are in specs.json. Do not invent them.
const ASK_NO_TORQUE = "This site's specs don't list a tightening torque for that. Use a Yamaha XS650 service manual — don't guess a number.";
const ASK_FLAG = "⚠ General outline for the 1978 Yamaha XS650E; confirm the sequence in the Yamaha service manual.";

/** @type {Array<{phrases:string[], ids:string[]}>} */
const ASK_SYNONYMS = [
  { phrases: ['spark plug', 'spark plugs', 'sparkplug', 'sparkplugs', 'plug cap'], ids: ['plug-R', 'plug-L'] },
  { phrases: ['plugs', 'plug'], ids: ['plug-R', 'plug-L'] },
  { phrases: ['left spark plug', 'left plug'], ids: ['plug-L'] },
  { phrases: ['right spark plug', 'right plug'], ids: ['plug-R'] },
  { phrases: ['left carburetor', 'left carburettor', 'left carb', 'left carburetter'], ids: ['carb-left'] },
  { phrases: ['right carburetor', 'right carburettor', 'right carb', 'right carburetter'], ids: ['carb-body'] },
  { phrases: ['carburetor', 'carburettor', 'carburetter', 'carbs', 'carb', 'mikuni', 'bs38'], ids: ['carb-body'] },
  { phrases: ['cam chain', 'camchain', 'timing chain', 'cam chain tension'], ids: ['cam-chain'] },
  { phrases: ['cam chain tensioner', 'chain tensioner', 'tensioner', 'cct'], ids: ['cct'] },
  { phrases: ['cam chain guide', 'chain guide', 'chain guides', 'slipper'], ids: ['chain-guides'] },
  { phrases: ['intake cam', 'inlet cam', 'intake camshaft'], ids: ['cam'] },
  { phrases: ['exhaust cam', 'exhaust camshaft'], ids: ['cam'] },
  { phrases: ['camshaft', 'cam shaft', 'cams', 'cam'], ids: ['cam'] },
  { phrases: ['cam sprocket', 'cam sprockets'], ids: ['cam'] },
  { phrases: ['cam cover', 'head cover', 'valve cover', 'rocker cover'], ids: ['cam-cover'] },
  { phrases: ['cam cap', 'cam caps', 'cam journal cap', 'journal caps'], ids: ['cam-caps'] },
  { phrases: ['cylinder head', 'the head'], ids: ['head'] },
  { phrases: ['cylinder block', 'cylinders', 'barrels', 'jugs', 'the block'], ids: ['cyl-block'] },
  { phrases: ['head gasket'], ids: ['head-gasket'] },
  { phrases: ['base gasket', 'base gasket'], ids: ['base-gasket'] },
  { phrases: ['crankshaft', 'the crank'], ids: ['crank'] },
  { phrases: ['connecting rod', 'con rod', 'conrod', 'rods'], ids: ['rod-R', 'rod-L'] },
  { phrases: ['piston', 'pistons'], ids: ['piston-R', 'piston-L'] },
  { phrases: ['piston pin', 'wrist pin', 'gudgeon pin', 'circlip'], ids: ['pin-R', 'pin-L'] },
  { phrases: ['piston ring', 'piston rings', 'rings', 'oil ring', 'compression ring'], ids: ['ring-top-R', 'ring-top-L'] },
  { phrases: ['valve clearance', 'valve lash', 'lash', 'shim', 'shims', 'tappet', 'bucket tappet', 'buckets', 'rocker', 'rocker arm'], ids: ['rocker-in-R', 'rocker-in-L', 'rocker-ex-R', 'rocker-ex-L'] },
  { phrases: ['intake valve', 'inlet valve'], ids: ['valve-in-R', 'valve-in-L'] },
  { phrases: ['exhaust valve'], ids: ['valve-ex-R', 'valve-ex-L'] },
  { phrases: ['valve spring', 'valve springs'], ids: ['spring-in-R', 'spring-in-L'] },
  { phrases: ['valves', 'valve'], ids: ['valve-in-R', 'valve-in-L', 'valve-ex-R', 'valve-ex-L'] },
  { phrases: ['oil filter', 'filter cap', 'oil cartridge'], ids: ['oil-filter'] },
  { phrases: ['oil pan', 'sump', 'oil sump'], ids: ['case-lower'] },
  { phrases: ['oil strainer', 'pickup screen', 'sump screen', 'oil screen'], ids: ['oil-strainer'] },
  { phrases: ['oil pump'], ids: ['oil-pump'] },
  { phrases: ['oil cooler', 'oil cooler hoses', 'cooler'], ids: ['oil-filter'] },
  { phrases: ['oil pressure regulator', 'oil regulator', 'relief valve', 'oil pressure switch'], ids: ['oil-pump'] },
  { phrases: ['impeller', 'converter pump', 'pump half'], ids: ['clutch-housing'] },
  { phrases: ['stator', 'one way clutch', 'sprag'], ids: ['clutch-housing'] },
  { phrases: ['turbine'], ids: ['clutch-housing'] },
  { phrases: ['converter cover', 'converter shell'], ids: ['clutch-housing'] },
  { phrases: ['clutch cover', 'right cover', 'side cover'], ids: ['cover-right'] },
  { phrases: ['generator cover', 'alternator cover', 'left cover'], ids: ['cover-gen'] },
  { phrases: ['signal generator cover', 'ignition cover', 'pickup cover'], ids: ['breaker-housing'] },
  { phrases: ['starter cover', 'starter motor cover'], ids: ['cover-starter'] },
  { phrases: ['alternator', 'generator', 'ac generator'], ids: ['gen-stator', 'gen-rotor'] },
  { phrases: ['generator stator', 'alternator stator'], ids: ['gen-stator'] },
  { phrases: ['generator rotor', 'alternator rotor', 'flywheel'], ids: ['gen-rotor'] },
  { phrases: ['starter motor', 'starter', 'electric starter'], ids: ['starter-motor'] },
  { phrases: ['starter clutch'], ids: ['starter-idle'] },
  { phrases: ['starter idle', 'starter gear'], ids: ['starter-idle'] },
  { phrases: ['upper case', 'upper crankcase', 'top case'], ids: ['case-upper'] },
  { phrases: ['lower case', 'lower crankcase', 'bottom case'], ids: ['case-lower'] },
  { phrases: ['crankcase', 'the cases', 'cases'], ids: ['case-upper', 'case-lower'] },
  { phrases: ['primary drive', 'primary gear'], ids: ['prim-drive'] },
  { phrases: ['primary driven', 'primary driven gear'], ids: ['clutch-housing'] },
  { phrases: ['float bowl', 'float chamber', 'bowl'], ids: ['carb-bowl'] },
  { phrases: ['floats', 'float arm', 'float'], ids: ['carb-floats'] },
  { phrases: ['float needle', 'needle valve', 'float valve'], ids: ['carb-needle-valve'] },
  { phrases: ['main jet'], ids: ['carb-main-jet'] },
  { phrases: ['pilot jet', 'slow jet', 'idle jet'], ids: ['carb-pilot-jet'] },
  { phrases: ['needle jet', 'emulsion tube'], ids: ['carb-needle-jet'] },
  { phrases: ['jet needle', 'needle clip'], ids: ['carb-jet-needle'] },
  { phrases: ['cv slide', 'vacuum piston', 'carb slide', 'the slide'], ids: ['carb-slide'] },
  { phrases: ['diaphragm', 'diaphragm tab'], ids: ['carb-diaphragm'] },
  { phrases: ['slide spring', 'piston spring'], ids: ['carb-spring'] },
  { phrases: ['carb cap', 'top cap', 'diaphragm cover'], ids: ['carb-cap'] },
  { phrases: ['butterfly', 'throttle valve', 'throttle plate', 'throttle shaft'], ids: ['carb-butterfly'] },
  { phrases: ['pilot screw', 'mixture screw', 'air screw', 'idle mixture'], ids: ['carb-pilot-screw'] },
  { phrases: ['choke', 'starter enricher', 'enrichener'], ids: ['carb-choke'] },
  { phrases: ['accelerator pump', 'accel pump', 'acc pump', 'pump squirt'], ids: ['carb-body'] },
  { phrases: ['air jet', 'air jets', 'pilot air jet', 'main air jet'], ids: ['carb-airjets'] },
  { phrases: ['passages', 'pilot circuit', 'pilot passage'], ids: ['carb-passages'] },
  { phrases: ['sync screw', 'balance screw', 'synchronizer', 'sync linkage', 'idle knob', 'throttle stop'], ids: ['carb-sync'] },
  { phrases: ['fuel tee', 'fuel t pipe', 't pipe', 'fuel hose', 'fuel hoses'], ids: ['fuel-tee'] },
  { phrases: ['intake manifold', 'intake pipe', 'intake boot', 'carb manifold', 'carb boot'], ids: ['intake-R', 'intake-L'] },
  { phrases: ['air box boot', 'airbox boot', 'air boot'], ids: ['boot-R', 'boot-L'] },
  { phrases: ['air box', 'airbox', 'air filter', 'air cleaner'], ids: ['airbox'] },
  { phrases: ['exhaust pipe', 'header', 'head pipe', 'exhaust header'], ids: ['header-R', 'header-L'] },
  { phrases: ['shift drum'], ids: ['shift-drum'] },
  { phrases: ['shift fork'], ids: ['shift-drum'] },
  { phrases: ['shift shaft', 'shift lever', 'gear lever', 'shifter'], ids: ['shift-shaft'] },
  { phrases: ['sliding dog', 'dog'], ids: ['drive-axle'] },
  { phrases: ['low gear', 'first gear', 'low'], ids: ['main-axle'] },
  { phrases: ['drive gear', 'second gear', 'high gear'], ids: ['drive-axle'] },
  { phrases: ['main-axle', 'input shaft'], ids: ['main-axle'] },
  { phrases: ['drive-axle', 'drive shaft', 'output shaft'], ids: ['drive-axle'] },
  { phrases: ['secondary drive', 'pinion'], ids: ['front-sprocket'] },
  { phrases: ['secondary driven', 'ring gear'], ids: ['front-sprocket'] },
  { phrases: ['drive sprocket', 'front sprocket'], ids: ['front-sprocket'] },
  { phrases: ['breaker-housing', 'ignition pickup', 'signal generator', 'reluctor', 'timing rotor'], ids: ['breaker-housing', 'breaker-housing'] },
  { phrases: ['signal rotor'], ids: ['breaker-housing'] },
];

const _COV = "Remove the fasteners around the cover and ease it off the gasket — don't pry on the sealing face. Drain or catch oil if the cover holds oil. " + ASK_NO_TORQUE + " " + ASK_FLAG;
const _MAJOR = "This is a major teardown: the engine usually has to come out, fluids drained, and the cases split. " + ASK_NO_TORQUE + " " + ASK_FLAG;
const _CARB_OFF = "Loosen the clamps on the intake pipe and the air-box boot, disconnect the throttle and choke linkage and the fuel T-pipe, then ease the carb off its manifold. Sync the carbs after they go back on. " + ASK_NO_TORQUE + " " + ASK_FLAG;

/** Per-id or prefix notes. Prefixes (e.g. 'plug', 'rod') cover -L/-R variants. */
// XS650: no hand-written Ask notes; answers fall back to each part's sourced description (fn) and the specs.
const ASK_NOTES = {};

function askNotesFor(id) {
  if (!id) return {};
  if (ASK_NOTES[id]) return ASK_NOTES[id];
  const bits = id.split('-');
  for (let i = bits.length - 1; i > 0; i--) {
    const k = bits.slice(0, i).join('-');
    if (ASK_NOTES[k]) return ASK_NOTES[k];
  }
  return {};
}
// ---------- Ask the engine (client-side, keyless; optional remote hook) ----------
window.GS_ASK = window.GS_ASK || {};
if (window.GS_ASK.endpoint == null) window.GS_ASK.endpoint = '/api/ask';

const ASK_STOP = new Set('a an the of and or to for on in at is are was be as by with from than then so if just please tell show me my you your can could would should do does did how what whats what\'s which who where when why about some any this that these those there here its it\'s into onto off out up down over under again also too very'.split(' '));

function askNorm(s) {
  return String(s || '').toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/what's/g, 'what is').replace(/whats/g, 'what is')
    .replace(/how's/g, 'how is').replace(/hows/g, 'how is')
    .replace(/it's/g, 'it is').replace(/its a /g, 'it is a ')
    .replace(/how do i/g, 'how to').replace(/how can i/g, 'how to').replace(/how would i/g, 'how to').replace(/how do you/g, 'how to')
    .replace(/take it off/g, 'remove').replace(/take them off/g, 'remove').replace(/take off/g, 'remove').replace(/take out/g, 'remove')
    .replace(/[^a-z0-9.+#]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function askTokens(s) { return askNorm(s).split(' ').filter(t => t && t.length > 1 && !ASK_STOP.has(t)); }
function askFirstSentences(text, n = 2) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const parts = t.split(/(?<=[.!?])\s+/);
  return parts.slice(0, n).join(' ');
}
function askStatusBits(s) {
  if (!s) return '';
  const bits = [];
  if (s.status === 'verified') bits.push('verified');
  else if (s.status === 'unverified') bits.push('unverified');
  if (s.fromStd) bits.push('');
  if (s.sources && s.sources.length) bits.push('sources: ' + s.sources.join(', '));
  return bits.length ? ' (' + bits.join('; ') + ')' : '';
}
function askFormatSpec(s) {
  if (!s) return '';
  let t = s.label + ': ' + s.value + askStatusBits(s) + '.';
  if (s.note) t += ' ' + s.note;
  return t;
}

function askDetectIntent(q) {
  const n = askNorm(q);
  const raw = String(q || '').toLowerCase();
  const intent = { remove: false, spec: false, tighten: false, does: false, work: false, what: false, lab: false };
  if (/\b(remove|removal|unbolt|unfasten|uninstall|replace|swap|change the|get at|get off|pull the|service the)\b/.test(n) || /\bhow to (remove|replace|change|service)\b/.test(n)) intent.remove = true;
  if (/\b(tightening torque|bolt torque|nut torque|torque (the|those|these) (bolts|nuts|screws)|to what torque|what torque (should|do i|to use)|torque (spec|setting) for)\b/.test(n)) intent.tighten = true;
  if (intent.tighten) intent.spec = true;
  if (/\b(gap|clearance|lash|float height|fuel level|idle speed|idle rpm|main jet|pilot jet|air jet|needle jet|jet needle|oil capacity|how much oil|what oil|oil type|sae|cable play|ignition timing|compression ratio|compression pressure|valve lift|cam timing|valve timing|ignition timing|displacement|bore|stroke|stall speed|oil pressure|free length|gear ratio|primary reduction|final reduction|claimed (power|torque)|spark plug gap|plug gap)\b/.test(n)) intent.spec = true;
  if (/\b(spec|specification|measurement|what size|what gap|what clearance|how much|how many mm|how many litres|how many liters)\b/.test(n)) intent.spec = true;
  if (/\b(what does|what is it for|what is this for|purpose|function|used for|role of)\b/.test(n) || /\bwhat does .+ do\b/.test(n)) intent.does = true;
  if (/\b(how does|how do they|how do these|how it works|how they work|how do .+ work)\b/.test(n)) intent.work = true;
  if (/\b(what is|what are|identify|tell me about|show me the|show me a|which part)\b/.test(n) || /\bwhat is this\b/.test(n) || /\bwhat is that\b/.test(n)) intent.what = true;
  if (/\b(carb lab|open the lab|open carb lab)\b/.test(n)) intent.lab = true;
  if (intent.remove || intent.does || intent.work) { /* keep spec if also a measurement question */ }
  return intent;
}

function askFindParts(q, ctx) {
  const nq = ' ' + askNorm(q) + ' ';
  const deixis = /\b(this part|that part|this one|that one)\b/.test(nq)
    || /\bwhat is (this|that|it)\b/.test(nq)
    || /\bwhat does (this|that|it)\b/.test(nq)
    || /\bhow (to|does) (remove |unbolt |replace |change )?(this|that|it)\b/.test(nq)
    || /\b(remove|replace|change|service|unbolt) (this|that|it)\b/.test(nq)
    || /\b(this|that)$/.test(nq.trim());
  const scores = {};
  const add = (id, s) => { if (byId[id]) scores[id] = (scores[id] || 0) + s; };
  (ASK_SYNONYMS || []).forEach(syn => {
    syn.phrases.forEach(ph => {
      const p = ' ' + askNorm(ph) + ' ';
      if (p.length > 3 && nq.indexOf(p) !== -1) syn.ids.forEach((id, i) => add(id, 140 - i * 6 + Math.min(40, ph.length)));
    });
  });
  const qt = askTokens(q);
  (parts || []).forEach(p => {
    const name = askNorm(p.name);
    if (name && nq.indexOf(' ' + name + ' ') !== -1) add(p.id, 120 + Math.min(40, name.length));
    const idw = p.id.replace(/-/g, ' ');
    if (nq.indexOf(' ' + idw + ' ') !== -1) add(p.id, 100);
    const nt = name.split(' ').filter(t => t.length > 2 && !ASK_STOP.has(t));
    let hit = 0;
    nt.forEach(t => { if (qt.indexOf(t) !== -1) hit++; });
    if (hit && nt.length && hit / nt.length >= 0.7) add(p.id, 18 * hit);
    const rec = typeof pnRec === 'function' ? pnRec(p.id) : null;
    const hay = typeof pnHay === 'function' ? pnHay(rec) : '';
    if (hay) {
      const num = (typeof pnNumber === 'function' ? pnNumber(rec) : '') || '';
      const compact = String(num).toLowerCase().replace(/\s+/g, '');
      if (compact && compact.length >= 7 && nq.replace(/ /g, '').indexOf(compact.replace(/-/g, '')) !== -1) add(p.id, 160);
    }
  });
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const strong = ranked.filter(x => x[1] >= 80);
  const pickGroup = list => {
    if (!list.length) return [];
    const top = list[0][1];
    const near = list.filter(x => x[1] >= top - 25).map(x => x[0]);
    const ctxId = ctx.isolated || ctx.selected;
    if (ctxId && near.indexOf(ctxId) !== -1) return [ctxId, ...near.filter(id => id !== ctxId)];
    return near;
  };
  if (strong.length) return { ids: pickGroup(strong), named: true, score: strong[0][1], deixis: false };
  if (deixis && (ctx.selected || ctx.isolated)) return { ids: [ctx.isolated || ctx.selected], named: false, deixis: true, score: 200 };
  if (ranked.length && ranked[0][1] >= 40) return { ids: pickGroup(ranked), named: true, score: ranked[0][1], deixis: false };
  return { ids: [], named: false, deixis: !!deixis, score: 0 };
}

const ASK_SPEC_HINTS = [
    { re: /fuel level/, ids: ['fuellevel'] },
  { re: /valve (clearance|lash)|tappet clearance|shim|lash/, ids: ['lash'] },
  { re: /spark plug gap|plug gap|\bgap\b|point gap|points gap|contact breaker/, ids: ['plug', 'points'] },
  { re: /idle (speed|rpm)/, ids: ['idle'] },
  { re: /ignition timing|(?<!valve )(?<!cam )\btiming\b/, ids: ['timing'] },
  { re: /compression ratio/, ids: ['cr'] },
  { re: /compression pressure|compression test/, ids: [] },
  { re: /main jet/, ids: ['mj'] },
  { re: /pilot jet|slow jet/, ids: ['pj'] },
  { re: /pilot air jet/, ids: ['aj'] },
  { re: /needle jet/, ids: ['nj'] },
  { re: /jet needle/, ids: ['jn'] },
  { re: /air jet/, ids: ['aj'] },
  { re: /float/, ids: ['fuellevel'] },
  { re: /pilot screw|mixture screw|turns out/, ids: ['ps'] },
  { re: /oil capacity|how much oil|what oil|oil type|sae|engine oil/, ids: ['oil'] },
  { re: /oil pressure|bypass valve/, ids: ['oilpump'] },
    { re: /cam timing|valve timing/, ids: ['timing_valve'] },
  { re: /valve lift|cam lift/, ids: ['valvelift'] },
  { re: /bore|stroke|displacement|\bcc\b|\b653\b/, ids: ['bore', 'disp'] },
    { re: /claimed torque|engine torque|peak torque|how much torque does/, ids: ['torque'] },
  { re: /claimed power|horsepower|\bhp\b|how much power/, ids: ['power'] },
  { re: /gear ratio|first gear|1st gear|low gear/, ids: ['gears'] },
  { re: /primary reduction|primary ratio/, ids: ['prim'] },
  { re: /secondary reduction|final drive ratio|sprocket/, ids: ['sec'] },
  { re: /spark plug|plug type|which plug|point gap|points gap|contact breaker/, ids: ['plug', 'points'] },
  { re: /sync|synchron/, ids: ['sync'] },
  { re: /valve spring|free length/, ids: ['vspring'] },
  { re: /big end|rod clearance|con-rod|connecting rod/, ids: ['bigend', 'rod'] },
];

function askPickSpecs(q, partIds) {
  const n = askNorm(q);
  const found = [];
  const add = id => {
    const s = (typeof specById !== 'undefined' && specById[id]) || (SPEC && SPEC.specs && SPEC.specs.find(x => x.id === id));
    if (s && !found.some(x => x.id === s.id)) found.push(s);
  };
  ASK_SPEC_HINTS.forEach(h => { if (h.re.test(n)) h.ids.forEach(add); });
  // If the question is about tightening torque, do not offer claimed engine torque.
  if (/\b(tightening torque|bolt torque|nut torque|torque (the|those|these) (bolts|nuts)|to what torque)\b/.test(n)) {
    return found.filter(s => s.id !== 'torque' && s.id !== 'tcmult');
  }
  // "torque converter" is a part, not claimed torque
  if (/\btorque converter\b/.test(n) && !/\bclaimed torque\b|\bengine torque\b|\bpeak torque\b/.test(n)) {
    return found.filter(s => s.id !== 'torque');
  }
  if (!found.length && partIds && partIds.length) {
    const p = byId[partIds[0]];
    (p && p.specs || []).forEach(add);
  }
  if (!found.length && SPEC && SPEC.specs) {
    const qt = askTokens(q);
    const scored = SPEC.specs.map(s => {
      const lab = askNorm(s.label).split(' ');
      let hit = 0;
      lab.forEach(t => { if (t.length > 2 && qt.indexOf(t) !== -1) hit++; });
      return [s, hit];
    }).filter(x => x[1] >= 2).sort((a, b) => b[1] - a[1]);
    scored.slice(0, 3).forEach(x => add(x[0].id));
  }
  return found.slice(0, 4);
}

function askChapterHits(q) {
  if (typeof CH === 'undefined' || !CH || !CH.length) return [];
  const qt = askTokens(q);
  if (!qt.length) return [];
  return CH.map(c => {
    const hay = askNorm(c.t + ' ' + String(c.html || '').replace(/<[^>]+>/g, ' '));
    let hit = 0;
    qt.forEach(t => { if (t.length > 2 && hay.indexOf(t) !== -1) hit++; });
    return { c, hit };
  }).filter(x => x.hit >= 2).sort((a, b) => b.hit - a.hit);
}

function askIdentityText(id) {
  const p = byId[id]; if (!p) return '';
  const notes = askNotesFor(id);
  const body = notes.does || askFirstSentences(p.fn, 2);
  let t = p.name + '. ' + body;
  const rec = typeof pnRec === 'function' ? pnRec(id) : null;
  const num = typeof pnNumber === 'function' ? pnNumber(rec) : '';
  if (num && rec && rec.confidence === 'verified') t += ' OEM part number ' + num + '.';
  else if (num && num !== 'unverified') t += ' Listed part number ' + num + ' (unverified in the catalog).';
  return t.replace(/\s+/g, ' ').trim();
}

function askRemoveText(id) {
  const p = byId[id]; if (!p) return '';
  const notes = askNotesFor(id);
  if (notes.remove) return p.name + ': ' + notes.remove;
  return p.name + ': no step-by-step removal note is on file for this part. ' + askFirstSentences(p.fn, 1) + ' ' + ASK_NO_TORQUE + ' ' + ASK_FLAG;
}

function askContext(question) {
  return {
    question,
    selected: typeof selected !== 'undefined' ? selected : null,
    isolated: typeof isolated !== 'undefined' ? isolated : null,
    lab: !!(typeof state !== 'undefined' && state.lab),
    chapter: typeof chapter !== 'undefined' ? chapter : null
  };
}

function answerLocal(question, ctx) {
  ctx = ctx || askContext(question);
  const intent = askDetectIntent(question);
  const found = askFindParts(question, ctx);
  const partIds = found.ids || [];
  const primary = partIds[0] || null;
  const others = partIds.slice(1);
  const flags = [];
  const result = { text: '', partId: primary, partIds, intent, source: 'local', flags, select: false };

  if (intent.lab && /\bopen\b/.test(askNorm(question))) {
    result.text = 'Opening the carb lab. It walks through the Mikuni BS34SS circuits on the right carb.';
    result.openLab = true;
    return result;
  }

  if (found.deixis && !primary && !intent.spec) {
    result.text = 'Select a part on the engine, or name one, and ask again. You can say things like “what is this”, “what does it do”, or “how do I remove it”.';
    return result;
  }

  if (intent.tighten) {
    const name = primary && byId[primary] ? byId[primary].name : 'that fastener';
    result.text = 'There is no tightening torque in this site\'s specs for ' + name + '. ' + ASK_NO_TORQUE;
    if (primary) result.select = found.named;
    return result;
  }

  if (intent.remove && primary) {
    result.text = askRemoveText(primary);
    if (others.length) result.text += ' The same idea applies to the ' + others.map(id => byId[id].name).join(' and ') + '.';
    result.select = true;
    return result;
  }
  if (intent.remove && !primary) {
    result.text = 'Which part do you want to remove? Select it on the engine, or name it (for example “how do I remove the oil filter”). Tightening torques are not listed in this site\'s specs.';
    return result;
  }

  if (intent.spec) {
    const specs = askPickSpecs(question, partIds);
    if (specs.length) {
      result.text = specs.map(askFormatSpec).join(' ');
      if (primary && found.named) result.select = true;
      return result;
    }
    if (primary) {
      result.text = 'No matching measurement for that is in this site\'s specs. ' + askIdentityText(primary);
      result.select = true;
      return result;
    }
  }

  if ((intent.does || intent.work) && primary) {
    const notes = askNotesFor(primary);
    result.text = notes.does || askFirstSentences(byId[primary].fn, 2);
    result.text = byId[primary].name + '. ' + result.text;
    const specs = askPickSpecs(question, partIds);
    if (specs.length && intent.work) result.text += ' ' + askFormatSpec(specs[0]);
    const ch = askChapterHits(question);
    if (intent.work && ch.length && primary.indexOf('carb') === 0) {
      const plain = String(ch[0].c.html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (plain) result.text += ' From the carb lab (' + ch[0].c.t + '): ' + askFirstSentences(plain, 2);
    }
    result.select = true;
    return result;
  }

  if (primary && (intent.what || found.named || found.deixis)) {
    result.text = askIdentityText(primary);
    if (others.length && /plug-|valve-|piston-|rod-|intake-|boot-|header-|ring-/.test(primary)) {
      result.text += ' There is a matching part on the other cylinder too.';
    }
    const specs = askPickSpecs(question, partIds);
    if (specs.length && intent.spec) result.text += ' ' + specs.map(askFormatSpec).join(' ');
    result.select = true;
    return result;
  }

  const specs = askPickSpecs(question, []);
  if (specs.length) {
    result.text = specs.map(askFormatSpec).join(' ');
    return result;
  }
  const ch = askChapterHits(question);
  if (ch.length) {
    const plain = String(ch[0].c.html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    result.text = 'From the carb lab chapter “' + ch[0].c.t + '”: ' + askFirstSentences(plain, 3);
    result.chapter = ch[0].c.k;
    return result;
  }
  if (primary) {
    result.text = askIdentityText(primary);
    result.select = true;
    return result;
  }
  result.text = 'I couldn\'t match that to a part or a spec in this explorer. Try naming a part (carb, spark plug, cam chain, oil filter…) or a measurement (valve clearance, float height, plug gap, oil capacity). “This” or “it” means the part you have selected.';
  return result;
}

function askShouldUseRemote(question, ctx, local) {
  if (local && local.openLab) return false;
  const intent = (local && local.intent) || askDetectIntent(question);
  if (intent.tighten) return false;
  if (intent.spec) {
    const found = askFindParts(question, ctx);
    const specs = askPickSpecs(question, found.ids || []);
    if (specs.length) return false;
  }
  if (local && !local.partId && /select a part on the engine/i.test(local.text || '')) return false;
  return true;
}

async function answerQuestion(question, opts) {
  opts = opts || {};
  const q = String(question || '').trim();
  const ctx = askContext(q);
  const local = answerLocal(q, ctx);
  const cfg = window.GS_ASK || {};
  const useRemote = !opts.forceLocal && cfg.endpoint && askShouldUseRemote(q, ctx, local);
  if (useRemote) {
    try {
      const r = await fetch(cfg.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ctx) });
      if (r.ok) {
        const data = await r.json();
        const text = (data && (data.text || data.answer || data.reply)) || '';
        const partId = data.partId || local.partId || null;
        if (text) return { text, partId, partIds: data.partIds || (partId ? [partId] : []), intent: local.intent || {}, source: 'remote', flags: data.flags || [], select: data.select !== false && !!partId, openLab: !!data.openLab, chapter: data.chapter, offline: false };
      }
    } catch (err) { /* fall through to the local index */ }
    return Object.assign({}, local, { source: 'local', offline: true });
  }
  return Object.assign({}, local, { source: 'local', offline: false });
}

let askMuted = true;
try { const v = localStorage.getItem('gsAskMute'); if (v === '0') askMuted = false; if (v === '1') askMuted = true; } catch (e) {}
let askLast = null;
let askRec = null;
let askListening = false;

function askSetMuted(on) {
  askMuted = !!on;
  try { localStorage.setItem('gsAskMute', askMuted ? '1' : '0'); } catch (e) {}
  if (askMuted && window.speechSynthesis) try { speechSynthesis.cancel(); } catch (e) {}
  const b = document.getElementById('askMute');
  if (b) { b.textContent = askMuted ? 'Muted' : 'Sound on'; b.classList.toggle('hot', !askMuted); b.setAttribute('aria-pressed', askMuted ? 'true' : 'false'); }
}
function askSpeak(text) {
  if (askMuted || !text || !window.speechSynthesis) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text).replace(/⚠/g, 'Note:').slice(0, 500));
    u.rate = 1.02; u.pitch = 1; u.lang = 'en-US';
    speechSynthesis.speak(u);
  } catch (e) {}
}

function askSupport() {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  return { rec: Rec || null, speech: !!(window.speechSynthesis) };
}

function askShowPanel(on) {
  const p = document.getElementById('askPanel');
  if (!p) return;
  p.hidden = on === false;
  if (on !== false) {
    const inp = document.getElementById('askInput');
    if (inp && innerWidth > 720) setTimeout(() => inp.focus(), 50);
  }
}
function askHandleEsc() {
  const p = document.getElementById('askPanel');
  if (askListening) { askStopListen(false); return true; }
  if (p && !p.hidden) { p.hidden = true; return true; }
  return false;
}

function askRenderAnswer(q, res) {
  const box = document.getElementById('askAnswer');
  if (!box) return;
  box.hidden = false;
  const qel = box.querySelector('.ask-q');
  const ael = box.querySelector('.ask-a');
  if (qel) qel.textContent = q;
  if (ael) ael.textContent = res.text;
  const off = box.querySelector('.ask-offline');
  if (off) { off.hidden = !res.offline; off.textContent = 'offline answer'; }
  box.setAttribute('aria-live', 'polite');
}

async function askRun(question, opts) {
  opts = opts || {};
  const q = String(question || '').trim();
  if (!q) return null;
  askShowPanel(true);
  const live = document.getElementById('askLive');
  const inp = document.getElementById('askInput');
  if (inp && !opts.fromVoice) inp.value = q;
  const res = await answerQuestion(q, opts);
  askLast = { q, res };
  if (res.openLab && typeof setLab === 'function') setLab(true);
  if (res.select && res.partId && typeof selectPart === 'function') {
    try { selectPart(res.partId, { frame: opts.frame !== false }); } catch (e) { try { selectPart(res.partId); } catch (e2) {} }
  }
  if (live) { live.hidden = true; live.textContent = ''; }
  const hint = document.querySelector('#askPanel .ask-hint');
  if (hint) hint.hidden = true;
  askRenderAnswer(q, res);
  if (opts.speak !== false) askSpeak(res.text);
  return res;
}

function askSyncMicUI(on) {
  const b = document.getElementById('askMic');
  const live = document.getElementById('askLive');
  document.body.classList.toggle('ask-listening', !!on);
  if (b) { b.classList.toggle('listening', !!on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
  if (live) { if (on) { live.hidden = false; if (!live.textContent) live.textContent = 'Listening…'; } }
}

function askStartListen() {
  const { rec: Rec } = askSupport();
  if (!Rec) { askShowPanel(true); const s = document.getElementById('askSupport'); if (s) s.hidden = false; return; }
  if (askListening) return;
  askShowPanel(true);
  try {
    if (!askRec) {
      askRec = new Rec();
      askRec.continuous = false;
      askRec.interimResults = true;
      askRec.lang = 'en-US';
      askRec.onresult = ev => {
        let interim = '', final = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const t = ev.results[i][0].transcript;
          if (ev.results[i].isFinal) final += t;
          else interim += t;
        }
        const live = document.getElementById('askLive');
        if (live) { live.hidden = false; live.textContent = final || interim || 'Listening…'; }
        const inp = document.getElementById('askInput');
        if (inp) inp.value = (final || interim || '').trim();
        if (final.trim()) askRec._final = (askRec._final || '') + ' ' + final;
      };
      askRec.onerror = ev => {
        const live = document.getElementById('askLive');
        if (live) { live.hidden = false; live.textContent = ev.error === 'not-allowed' ? 'Microphone permission was denied. Type your question instead.' : 'Voice input error. Type your question instead.'; }
        askListening = false; askSyncMicUI(false);
      };
      askRec.onend = () => {
        const said = ((askRec && askRec._final) || (document.getElementById('askInput') && document.getElementById('askInput').value) || '').trim();
        askListening = false; askSyncMicUI(false);
        if (said) askRun(said, { fromVoice: true });
      };
    }
    askRec._final = '';
    askListening = true;
    askSyncMicUI(true);
    const live = document.getElementById('askLive');
    if (live) { live.hidden = false; live.textContent = 'Listening…'; }
    askRec.start();
  } catch (e) {
    askListening = false; askSyncMicUI(false);
    const live = document.getElementById('askLive');
    if (live) { live.hidden = false; live.textContent = 'Voice input could not start. Type your question instead.'; }
  }
}
function askStopListen(submit) {
  if (!askListening || !askRec) { askListening = false; askSyncMicUI(false); return; }
  try { askRec.stop(); } catch (e) { askListening = false; askSyncMicUI(false); }
}

function askInField(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

function setupAsk() {
  const panel = document.getElementById('askPanel');
  if (!panel) return;
  const { rec: Rec } = askSupport();
  const sup = document.getElementById('askSupport');
  const mic = document.getElementById('askMic');
  if (!Rec) {
    if (sup) {
      sup.hidden = false;
      sup.textContent = 'Voice input isn\'t supported in this browser (Firefox and some others lack the Web Speech API). Type your question below. Spoken replies still work if you unmute.';
    }
    if (mic) { mic.disabled = true; mic.title = 'Voice input is not supported in this browser'; }
  } else if (sup) sup.hidden = true;
  askSetMuted(askMuted);

  const form = document.getElementById('askForm');
  if (form) form.addEventListener('submit', e => { e.preventDefault(); const v = (document.getElementById('askInput').value || '').trim(); if (v) askRun(v); });
  const btn = document.getElementById('askBtn');
  if (btn) btn.addEventListener('click', () => { const p = document.getElementById('askPanel'); askShowPanel(p && p.hidden); });
  const close = document.getElementById('askClose');
  if (close) close.addEventListener('click', () => askShowPanel(false));
  const mute = document.getElementById('askMute');
  if (mute) mute.addEventListener('click', () => askSetMuted(!askMuted));

  if (mic && Rec) {
    mic.addEventListener('pointerdown', e => { e.preventDefault(); askStartListen(); });
    const up = () => askStopListen(true);
    mic.addEventListener('pointerup', up);
    mic.addEventListener('pointercancel', up);
    mic.addEventListener('pointerleave', e => { if (askListening && e.pointerType !== 'mouse') up(); });
  }

  addEventListener('keydown', e => {
    if (e.key === 'Escape' && askHandleEsc()) { e.stopPropagation(); return; }
    if ((e.key === 'v' || e.key === 'V' || e.code === 'KeyV') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !askInField(e.target)) {
      e.preventDefault();
      if (Rec) askStartListen();
      else { askShowPanel(true); const inp = document.getElementById('askInput'); if (inp) inp.focus(); }
    }
  }, true);
  addEventListener('keyup', e => {
    if ((e.key === 'v' || e.key === 'V' || e.code === 'KeyV') && !askInField(e.target)) askStopListen(true);
  }, true);

  if (window.__gs) {
    Object.assign(window.__gs, {
      ask: (q, opts) => askRun(q, opts),
      answerLocal: (q) => answerLocal(q, askContext(q)),
      get askLast() { return askLast; },
      get askMuted() { return askMuted; },
      setAskMuted: askSetMuted,
      openAsk: () => askShowPanel(true),
      closeAsk: () => askShowPanel(false),
      askSupport,
      ASK: window.GS_ASK
    });
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupAsk);
else setupAsk();
