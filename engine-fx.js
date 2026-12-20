// Running-engine effects for the 1978 XS650E explorer.
// Cycle events use the sourced valve timing and the 360° firing interval.
// Particle shapes, flame colour and smoke density are illustrations, not measured flow.
import * as THREE from 'three';

const DEG = Math.PI / 180;

function wrap720(d) { d %= 720; return d < 0 ? d + 720 : d; }

// Spark advance: 15° BTDC at the 1,200 rpm idle timing (service manual).
// Full advance is not stated as one figure in the sources used here (forum citations
// disagree, 38° vs 40°). The rise from 1,500 to 3,500 rpm is an illustration so the
// spark stays near the factory idle timing at idle and earlier as rpm climbs.
export function sparkAdvanceDeg(rpm) {
  if (rpm <= 1200) return 15;
  if (rpm >= 3500) return 34;
  return 15 + (rpm - 1200) * (19 / 2300);
}

function crossed(prev, now, target) {
  // true if the crank moved forward across `target` on the 720° cycle
  const a = wrap720(prev), b = wrap720(now);
  const t = wrap720(target);
  if (b >= a) return t > a && t <= b;
  return t > a || t <= b; // wrapped past 720
}

function spriteMap() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.45, 'rgba(255,255,255,0.45)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}
const SPRITE = spriteMap();

function makePoints(n, color, size, additive) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  const m = new THREE.PointsMaterial({
    color, size, map: SPRITE, sizeAttenuation: true, transparent: true, opacity: 0,
    depthWrite: false, depthTest: true, blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const p = new THREE.Points(g, m);
  p.frustumCulled = false;
  p.renderOrder = 6;
  p.raycast = () => {};
  return p;
}

export function createEngineFx(ctx) {
  const { root, cylNames, CX, onAx, AXd, FWD, headBase, plugPoint, headerEnd, headerTan, qualityHigh } = ctx;
  const group = new THREE.Group();
  group.name = 'engineFx';
  group.visible = false;
  root.add(group);

  const nMix = qualityHigh ? 18 : 10;
  const nFire = qualityHigh ? 16 : 8;
  const nEx = qualityHigh ? 16 : 8;
    const nSmoke = qualityHigh ? 14 : 8;

  const cylinders = {};
  cylNames.forEach(c => {
    const chamber = onAx(headBase + 16, 0, CX[c]);
    const intake = onAx(headBase + 28, -78, CX[c]);
    const exhaustPort = onAx(headBase + 30, 92, CX[c]);
    const mix = makePoints(nMix, 0xc77dff, 7.5, true);
    const fire = makePoints(nFire, 0xff8a2a, 16, true);
    const gas = makePoints(nEx, 0xff6a2a, 5, true);
    const smoke = makePoints(nSmoke, 0x8d8984, 6.5, false);
    const heat = makePoints(qualityHigh ? 8 : 5, 0xffc090, 7, true);
    group.add(mix, fire, gas, smoke, heat);

    const flame = new THREE.Mesh(
      new THREE.SphereGeometry(26, 12, 10),
      new THREE.MeshBasicMaterial({ color: 0xff6a12, transparent: true, opacity: 0, depthWrite: false, blending: THREE.NormalBlending })
    );
    flame.position.copy(chamber);
    flame.raycast = () => {};
    flame.renderOrder = 5;
    flame.material.toneMapped = false;
    group.add(flame);

    const spark = new THREE.Mesh(
      new THREE.SphereGeometry(7, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xeaf6ff, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending })
    );
    spark.position.copy(plugPoint(c));
    spark.raycast = () => {};
    spark.renderOrder = 7;
    spark.material.toneMapped = false;
    group.add(spark);

    cylinders[c] = {
      chamber, intake, exhaustPort, mix, fire, gas, smoke, flame, spark,
      heat, heatN: qualityHigh ? 8 : 5, heatU: new Float32Array(qualityHigh ? 8 : 5),
      mixU: new Float32Array(nMix), fireU: new Float32Array(nFire), gasU: new Float32Array(nEx), smokeU: new Float32Array(nSmoke),
      sparkAge: 9, burn: 0, smokeLife: new Float32Array(nSmoke),
    };
    for (let i = 0; i < nMix; i++) cylinders[c].mixU[i] = i / nMix;
    for (let i = 0; i < nFire; i++) cylinders[c].fireU[i] = i / nFire;
    for (let i = 0; i < nEx; i++) cylinders[c].gasU[i] = i / nEx;
    for (let i = 0; i < nSmoke; i++) { cylinders[c].smokeU[i] = i / nSmoke; cylinders[c].smokeLife[i] = 1; }
    for (let i = 0; i < cylinders[c].heatN; i++) cylinders[c].heatU[i] = i / cylinders[c].heatN;
  });

  // Wavy heat sheets behind each header outlet. These are the low-cost haze;
  // the high-quality path also refracts the rendered frame.
  const heatSheets = [];
  cylNames.forEach(c => {
    const end = headerEnd(c);
    const tan = headerTan(c);
    for (let i = 0; i < 3; i++) {
      const geo = new THREE.PlaneGeometry(22 + i * 6, 34 + i * 8, 6, 8);
      const mat = new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
        uniforms: { uTime: { value: 0 }, uAmp: { value: 0 }, uSeed: { value: i * 1.7 + (c === 'R' ? 0 : 3) } },
        vertexShader: `
          uniform float uTime, uAmp, uSeed;
          varying vec2 vUv;
          void main(){
            vUv = uv;
            vec3 p = position;
            float w = sin(p.y * 0.16 + uTime * 8.0 + uSeed) * 9.0 + sin(p.x * 0.2 - uTime * 6.0) * 5.0;
            p.x += w * uAmp;
            p.z += cos(p.y * 0.12 + uTime * 7.0 + uSeed) * 7.0 * uAmp;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }`,
        fragmentShader: `
          uniform float uAmp, uTime, uSeed;
          varying vec2 vUv;
          void main(){
            float edge = smoothstep(0.0, 0.18, vUv.x) * smoothstep(1.0, 0.82, vUv.x) * smoothstep(0.0, 0.12, vUv.y) * smoothstep(1.0, 0.55, vUv.y);
            float wave = 0.55 + 0.45 * sin(vUv.y * 18.0 + uTime * 8.0 + uSeed + sin(vUv.x * 10.0 + uTime * 3.0));
            float a = edge * wave * 0.08 * uAmp;
            gl_FragColor = vec4(1.0, 0.55, 0.22, a);
          }`,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(end).addScaledVector(tan, 18 + i * 14);
      mesh.position.y += 16 + i * 10;
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), tan.clone().normalize());
      mesh.raycast = () => {};
      mesh.renderOrder = 4;
      mesh.frustumCulled = false;
      mesh.visible = false;
      group.add(mesh);
      heatSheets.push(mesh);
    }
  });

  const heatAnchors = cylNames.map(c => headerEnd(c).clone().addScaledVector(headerTan(c), 40));

  let prevPsi = { R: 0, L: 0 };
  let primed = false;
  const stateOut = { sparks: 0, lastSpark: null, burn: { R: 0, L: 0 } };

  function setPoint(attr, i, p) { attr.setXYZ(i, p.x, p.y, p.z); }

  function updateCylinder(c, psi, prev, rpm, dt, running, throttleish) {
    const cy = cylinders[c];
    const adv = sparkAdvanceDeg(rpm);
    const sparkAt = wrap720(720 - adv); // compression TDC is 720/0; spark is advance degrees before that
    if (running && primed && crossed(prev, psi, sparkAt)) {
      cy.sparkAge = 0;
      cy.burn = 1;
      stateOut.sparks++;
      stateOut.lastSpark = { cyl: c, psi: wrap720(psi), advance: adv, rpm };
    }
    // Keep the flash and flame on screen long enough to see, even when a frame is late.
    const visDt = Math.min(dt, 0.05);
    cy.sparkAge += visDt;
    cy.burn = Math.max(0, cy.burn - visDt * (rpm > 2500 ? 4.2 : 3.2));
    stateOut.burn[c] = cy.burn;

    const sparkOn = running && cy.sparkAge < 0.09;
    cy.spark.material.opacity = sparkOn ? 0.95 : 0;
    cy.spark.scale.setScalar(sparkOn ? 1.6 : 0.2);

    const phase = wrap720(psi);
    // Power stroke starts at compression TDC (0°) and runs to 180°.
    const onPower = phase < 180;
    const fireAmt = running ? cy.burn * (onPower ? 1 : 0.15) : 0;
    cy.flame.material.opacity = fireAmt * 0.9;
    cy.flame.material.depthTest = false;
    cy.flame.material.color.setHex(fireAmt > 0.45 ? 0xffb040 : 0xff7a28);
    cy.flame.scale.setScalar(0.7 + fireAmt * 0.85);
    cy.spark.material.depthTest = false;

    // Intake: 36° BTDC to 68° ABDC → cycle 684° through 248°.
    const intakeOpen = phase >= 684 || phase <= 248;
    // Exhaust: 68° BBDC to 36° ATDC → cycle 112° through 396°.
    const exhaustOpen = phase >= 112 && phase <= 396;

    const mixAttr = cy.mix.geometry.attributes.position;
    cy.mix.material.opacity = running && intakeOpen ? 0.45 : 0;
    cy.mix.visible = cy.mix.material.opacity > 0.02;
    for (let i = 0; i < nMix; i++) {
      cy.mixU[i] = (cy.mixU[i] + dt * (0.8 + rpm / 2500)) % 1;
      const u = cy.mixU[i];
      const p = cy.intake.clone().lerp(cy.chamber, u);
      p.x += Math.sin(u * 12 + i) * 4;
      setPoint(mixAttr, i, p);
    }
    mixAttr.needsUpdate = true;

    const fireAttr = cy.fire.geometry.attributes.position;
    cy.fire.material.opacity = fireAmt * 0.95;
    cy.fire.visible = fireAmt > 0.03;
    for (let i = 0; i < nFire; i++) {
      cy.fireU[i] = (cy.fireU[i] + dt * (1.4 + rpm / 1800)) % 1;
      const u = cy.fireU[i];
      const p = cy.chamber.clone();
      p.x += Math.sin(i * 1.7 + u * 8) * (6 + 10 * u);
      p.y += (u - 0.3) * 18;
      p.z += Math.cos(i + u * 6) * 7;
      setPoint(fireAttr, i, p);
    }
    fireAttr.needsUpdate = true;

    const gasAttr = cy.gas.geometry.attributes.position;
    const end = headerEnd(c);
    cy.gas.material.opacity = running && exhaustOpen ? 0.8 : 0;
    cy.gas.visible = cy.gas.material.opacity > 0.02;
    for (let i = 0; i < nEx; i++) {
      cy.gasU[i] = (cy.gasU[i] + dt * (0.9 + rpm / 2200)) % 1;
      const u = cy.gasU[i];
      const p = cy.exhaustPort.clone().lerp(end, u);
      p.y += Math.sin(u * 9 + i) * 3;
      setPoint(gasAttr, i, p);
    }
    gasAttr.needsUpdate = true;

    const smokeAttr = cy.smoke.geometry.attributes.position;
    const pulse = running ? (exhaustOpen ? 0.55 + 0.45 * throttleish : 0.22 + 0.25 * throttleish) : 0;
    cy.smoke.material.opacity = Math.min(0.32, pulse * 0.38);
    const tan = headerTan(c);
    cy.heat.material.opacity = running ? 0.10 + 0.08 * throttleish : 0;
    cy.heat.visible = cy.heat.material.opacity > 0.04;
    const heatAttr = cy.heat.geometry.attributes.position;
    for (let i = 0; i < cy.heatN; i++) {
      cy.heatU[i] = (cy.heatU[i] + visDt * (0.35 + rpm / 8000)) % 1;
      const u = cy.heatU[i];
      const p = end.clone().addScaledVector(tan, 6 + u * 28);
      p.x += Math.sin(u * 11 + i + cy.sparkAge * 3) * (2 + u * 5);
      p.y += 4 + u * 16;
      setPoint(heatAttr, i, p);
    }
    heatAttr.needsUpdate = true;
    cy.smoke.visible = pulse > 0.04;
    for (let i = 0; i < nSmoke; i++) {
      cy.smokeU[i] += dt * (0.25 + rpm / 6000);
      if (cy.smokeU[i] > 1) cy.smokeU[i] -= 1;
      const u = cy.smokeU[i];
      const p = end.clone().addScaledVector(tan, 4 + u * 36);
      p.x += Math.sin(u * 8 + i) * (1.5 + u * 4);
      p.y += u * 10 + Math.cos(i) * 1.5;
      p.z += Math.cos(u * 6 + i * 0.4) * (1.2 + u * 3);
      setPoint(smokeAttr, i, p);
    }
    smokeAttr.needsUpdate = true;
  }

  function update(dt, info) {
    const running = !!info.running;
    group.visible = running && info.explode < 0.08 && !info.lab;
    const rpm = info.rpm || 0;
    const throttleish = Math.min(1, Math.max(0, (rpm - 1100) / 2200));
    cylNames.forEach(c => {
      const psi = info.psi[c];
      updateCylinder(c, psi, prevPsi[c], rpm, dt, running && group.visible, throttleish);
      prevPsi[c] = psi;
    });
    primed = running;
    const amp = group.visible ? 0.35 + 0.65 * throttleish : 0;
    // Plane cards read as solid panels, so the visible exhaust cue is the smoke.
    // High quality adds screen-space heat distortion behind the outlets.
    heatSheets.forEach(m => { m.visible = false; m.material.uniforms.uAmp.value = 0; });
    return stateOut;
  }

  function heatState() {
    return { anchors: heatAnchors, strength: group.visible ? 1 : 0 };
  }

  return { group, update, heatState, cylinders, sparkAdvanceDeg };
}

export const HeatShader = {
  name: 'ExhaustHeatShader',
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uStrength: { value: 0 },
    uP0: { value: new THREE.Vector2(0.5, 0.5) },
    uP1: { value: new THREE.Vector2(0.5, 0.5) },
    uResolution: { value: new THREE.Vector2(1, 1) },
  },
  vertexShader: `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float uTime, uStrength;
    uniform vec2 uP0, uP1, uResolution;
    varying vec2 vUv;
    float blob(vec2 uv, vec2 p){
      vec2 d = (uv - p) * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
      return smoothstep(0.16, 0.015, length(d));
    }
    void main(){
      vec2 uv = vUv;
      float m = max(blob(uv, uP0), blob(uv, uP1)) * uStrength;
      // Behind the outlet the plume rises, so bias the sample upward in screen space.
      float wave = sin(uv.y * 56.0 + uTime * 11.0) * 0.006 + sin(uv.x * 38.0 - uTime * 7.5) * 0.0035;
      uv += vec2(wave, wave * 0.8) * m;
      vec4 col = texture2D(tDiffuse, uv);
      col.rgb += vec3(0.05, 0.02, 0.0) * m * 0.22;
      gl_FragColor = col;
    }`,
};
