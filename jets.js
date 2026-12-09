/* ═══════════════════════════════════════════════════════════════════
   JET FLYBYS
   Fighter jets cross the visible sky between the campus buildings.
   They enter and leave exactly at the building edges: the effect canvas
   is clipped by a sky mask segmented from the background frame and laid
   out with the same cover-fit math the background canvas uses.

   Flight model (per jet, point-mass longitudinal dynamics, SI units):
     dV/dt  = (T - D) / m - g sin(gamma)
     dgamma/dt = g (n - cos(gamma)) / V
     D      = q S (Cd0 + k CL^2 + Cdw(M))      transonic wave-drag rise
     CL     = n m g cos(gamma) / (q S)          lift needed for load factor n
     alpha  = CL / CLalpha                      so slower jets fly nose-higher
     theta  = gamma + alpha                     drawn pitch attitude
   Screen motion = V * pixels-per-metre * TIME_SCALE (a fixed "camera
   distance" factor). The path-angle equation uses the same scaled speed,
   so speed, drag rise and Mach number stay physical while turn radius
   matches what the eye sees on screen.

   Visual physics:
     - Wingtip vortex condensation scales with lift coefficient (pull-ups).
     - Engine contrails only on high/far jets, forming a short gap behind
       the nozzle (exhaust has to cool before it condenses); trails sink
       and widen by diffusion.
     - Afterburner flame with shock diamonds.
     - Prandtl-Glauert vapor cone peaking around Mach 1.
     - Bow and tail Mach cones at half-angle asin(1 / M) once supersonic.
     - Crossing Mach 1 fires a shock flash; GSAP shudders and lights the
       cloud layers.
     - Jets punching through the cloud band leave a wake of billows.
     - Formation wingmen fly a spring-damper station-keeping loop, so they
       lag and settle on maneuvers like real pilots.
     - Aerial perspective: farther jets are smaller, slower on screen and
       hazed toward the sky color; fast passes get shutter motion blur.
     - Jets keep flying while the page scrolls; past halfway new sorties
       fly smaller and higher, and a per-frame occlusion mask (each frame vs
       the empty-sky first frame, baked offline) lets them pass behind
       Srikanth's head.
═══════════════════════════════════════════════════════════════════ */
(() => {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const canvas = document.querySelector(".jets");
  if (!canvas || reduceMotion) {
    if (canvas) canvas.remove();
    return;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  // ── Scene constants ────────────────────────────────────────────────
  const FRAME_W = 1920;
  const FRAME_H = 1080;
  // Sky mask bounding box in background-frame pixels (see asset/sky-mask.png)
  const SKY = { x: 610, y: 8, w: 786, h: 428 };
  const CLOUD_BAND_PX = 110; // height of the .sky cloud band in CSS px
  const FRAME_COUNT = 192;
  // Past half the scroll, new sorties fly smaller and higher (farther away)
  const SHRINK_FROM = 0.5;
  const SHRINK_TO = 0.85;
  const SHRINK_MIN = 0.55;
  // Live occlusion: as Srikanth's head rises into the sky, jets pass behind it
  const OCC_W = 160;
  const OCC_H = Math.round((OCC_W * 428) / 786);
  const OCC_FROM_FRAME = 45;
  // (colour-difference threshold 40 was used by the offline bake)

  // ── Physics constants ──────────────────────────────────────────────
  const G = 9.81;
  const SOUND = 300; // m/s, roughly 7-8 km altitude
  const RHO = 0.55; // kg/m^3 at that altitude
  const MASS = 12000; // kg, combat-loaded light fighter
  const WING_AREA = 27.9; // m^2
  const CL_ALPHA = 4.0; // per radian
  const K_INDUCED = 0.12;
  const CD0 = 0.019;
  const JET_LENGTH_M = 15;
  const TIME_SCALE = 0.22;
  const THRUST_AB = 127000; // N, full afterburner
  const SKY_RGB = [118, 131, 160]; // haze tint sampled from the background sky

  const SKINS = {
    camo: {
      src: "asset/jets/jet-camo.webp",
      cg: [0.45, 0.56],
      nozzle: [0.03, 0.58],
      tipTop: [0.275, 0.27],
      tipBot: [0.184, 0.97],
      root: [0.44, 0.56],
      nose: [0.977, 0.55],
      tail: [0.07, 0.04]
    },
    stealth: {
      src: "asset/jets/jet-stealth.webp",
      cg: [0.45, 0.57],
      nozzle: [0.01, 0.565],
      tipTop: [0.258, 0.245],
      tipBot: [0.2, 0.95],
      root: [0.44, 0.57],
      nose: [0.97, 0.565],
      tail: [0.03, 0.03]
    },
    silver: {
      src: "asset/jets/jet-silver.webp",
      cg: [0.45, 0.55],
      nozzle: [0.025, 0.55],
      tipTop: [0.283, 0.25],
      tipBot: [0.195, 0.965],
      root: [0.44, 0.55],
      nose: [0.97, 0.54],
      tail: [0.06, 0.03]
    }
  };
  const SKIN_NAMES = Object.keys(SKINS);

  // ── Helpers ────────────────────────────────────────────────────────
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rand = (a, b) => a + Math.random() * (b - a);
  const smooth = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const pickSkins = (count) => shuffle(SKIN_NAMES).slice(0, count);
  const rgba = (rgb, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;

  // Transonic wave-drag rise (drag divergence near Mach 0.9-1.05)
  const waveDrag = (M) => 0.032 * smooth(0.86, 1.02, M) - 0.01 * smooth(1.1, 1.5, M);

  // ── Layout: match the background canvas cover-fit ──────────────────
  const layout = { left: 0, top: 0, w: 0, h: 0, dpr: 1, jetW: 100, cloudY: 0, ok: false };
  const bg = document.getElementById("parallax-canvas");

  function computeLayout() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = bg ? bg.getBoundingClientRect() : { width: vw, height: vh };
    const sx = rect.width / vw;
    const sy = rect.height / vh;
    const ratio = vw / vh;
    const imgRatio = FRAME_W / FRAME_H;
    let dw, dh, ox, oy;
    if (ratio < 0.85) {
      dh = vh * 0.65;
      dw = dh * imgRatio;
      ox = (vw - dw) / 2;
      oy = 0;
    } else if (ratio > imgRatio) {
      dw = vw;
      dh = vw / imgRatio;
      ox = 0;
      oy = (vh - dh) / 2;
    } else {
      dw = vh * imgRatio;
      dh = vh;
      ox = (vw - dw) / 2;
      oy = 0;
    }
    const k = dw / FRAME_W;
    layout.left = (ox + SKY.x * k) * sx;
    layout.top = (oy + SKY.y * k) * sy;
    layout.w = SKY.w * k * sx;
    layout.h = SKY.h * k * sy;
    layout.dpr = Math.min(window.devicePixelRatio || 1, 2);
    layout.jetW = layout.w * 0.14;
    layout.cloudY = CLOUD_BAND_PX - layout.top;
    layout.ok = layout.w > 40 && layout.h > 30;

    canvas.style.left = `${layout.left}px`;
    canvas.style.top = `${layout.top}px`;
    canvas.style.width = `${layout.w}px`;
    canvas.style.height = `${layout.h}px`;
    canvas.width = Math.max(1, Math.round(layout.w * layout.dpr));
    canvas.height = Math.max(1, Math.round(layout.h * layout.dpr));
  }

  // ── Sprites ────────────────────────────────────────────────────────
  const sprites = {};
  function loadSprites() {
    return Promise.all(
      SKIN_NAMES.map(
        (name) =>
          new Promise((resolve) => {
            const img = new Image();
            img.decoding = "async";
            img.onload = () => {
              sprites[name] = img;
              resolve();
            };
            img.onerror = () => resolve();
            img.src = SKINS[name].src;
          })
      )
    );
  }

  // Pre-render each jet once at its on-screen size with aerial-perspective
  // haze baked in, so per-frame drawing is a single blit.
  function bakeSprite(img, w, h, haze, blur = 0) {
    const c = document.createElement("canvas");
    const d = layout.dpr;
    c.width = Math.max(1, Math.round(w * d));
    c.height = Math.max(1, Math.round(h * d));
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    if (blur) g.filter = `blur(${blur * d}px)`;
    g.drawImage(img, 0, 0, c.width, c.height);
    g.filter = "none";
    g.globalCompositeOperation = "source-atop";
    g.fillStyle = rgba(SKY_RGB, haze);
    g.fillRect(0, 0, c.width, c.height);
    // Dusk key light from upper left: faint warm sheen on the upper surfaces
    const sheen = g.createLinearGradient(0, 0, 0, c.height);
    sheen.addColorStop(0, "rgba(255,214,170,0.10)");
    sheen.addColorStop(0.5, "rgba(255,214,170,0)");
    sheen.addColorStop(1, "rgba(10,14,30,0.18)");
    g.fillStyle = sheen;
    g.fillRect(0, 0, c.width, c.height);
    return c;
  }

  // ── Jet model ──────────────────────────────────────────────────────
  function createJet(opts) {
    const skin = SKINS[opts.skin];
    const img = sprites[opts.skin];
    const depth = opts.depth;
    const w = layout.jetW * depth * sizeScale;
    const h = (w * img.naturalHeight) / img.naturalWidth;
    const haze = clamp(0.1 + (1.05 - depth) * 0.75, 0.04, 0.5);
    const jet = {
      skin,
      dir: opts.dir,
      depth,
      w,
      h,
      ppm: w / JET_LENGTH_M,
      bitmap: bakeSprite(img, w, h, haze),
      x: opts.x,
      y: opts.y,
      vx: 0,
      vy: 0,
      V: opts.mach * SOUND,
      gamma: opts.gamma || 0,
      theta: 0,
      alpha: 0,
      CL: 0,
      M: opts.mach,
      t: 0,
      delay: opts.delay || 0,
      throttle: opts.throttle || "auto", // "auto" holds speed, "ab" = afterburner
      loadFactor: opts.loadFactor || (() => 1),
      turb: [rand(0, 6.28), rand(0, 6.28), rand(0, 6.28)],
      turbAmp: opts.turbAmp ?? 1,
      lead: opts.lead || null,
      slot: opts.slot || null,
      contrail: depth < 0.82,
      trails: { top: [], bot: [], eng: [] },
      emitClock: 0,
      boomed: opts.mach >= 1,
      strobePhase: rand(0, 1.4),
      done: false,
      active: false
    };
    return jet;
  }

  function bodyToScreen(j, u, v) {
    const lx = (u - j.skin.cg[0]) * j.w;
    const ly = (v - j.skin.cg[1]) * j.h;
    const c = Math.cos(j.theta);
    const s = Math.sin(j.theta);
    return [j.x + j.dir * (lx * c + ly * s), j.y + (-lx * s + ly * c)];
  }

  function stepLead(j, dt, tl) {
    const q = 0.5 * RHO * j.V * j.V;
    j.M = j.V / SOUND;
    const n = j.loadFactor(tl);
    j.CL = (n * MASS * G * Math.cos(j.gamma)) / (q * WING_AREA);
    const Cd = CD0 + K_INDUCED * j.CL * j.CL + waveDrag(j.M);
    const D = q * WING_AREA * Cd;
    const T = j.throttle === "ab" ? THRUST_AB : D + MASS * G * Math.sin(j.gamma);
    j.V += ((T - D) / MASS - G * Math.sin(j.gamma)) * dt;
    // Turn rate uses the screen-scaled kinematic speed so turn radius stays
    // consistent with how fast the jet moves across the screen
    j.gamma += ((G * (n - Math.cos(j.gamma))) / (j.V * TIME_SCALE)) * dt;

    // Atmospheric turbulence: a few incommensurate gust components
    const tt = tl;
    const gust =
      Math.sin(0.9 * tt + j.turb[0]) +
      0.55 * Math.sin(2.3 * tt + j.turb[1]) +
      0.25 * Math.sin(5.7 * tt + j.turb[2]);
    const gustMs = gust * 1.6 * j.turbAmp;

    j.alpha = clamp(j.CL / CL_ALPHA, -0.05, 0.3) + Math.atan2(gustMs, j.V) * 0.6;
    j.theta = j.gamma + j.alpha;

    const k = j.ppm * TIME_SCALE;
    j.vx = j.dir * j.V * Math.cos(j.gamma) * k;
    j.vy = -j.V * Math.sin(j.gamma) * k - gustMs * k * 0.35;
    j.x += j.vx * dt;
    j.y += j.vy * dt;
  }

  // Slot point a wingman holds: offset in the lead's flight-path frame,
  // plus the small continuous corrections a pilot makes to stay in it
  function slotPoint(j) {
    const L = j.lead;
    const c = Math.cos(L.gamma);
    const s = Math.sin(L.gamma);
    const ox = j.slot[0] * L.w + Math.sin(j.t * 1.3 + j.turb[0]) * 0.025 * L.w;
    const oy = j.slot[1] * L.w + Math.sin(j.t * 1.7 + j.turb[1]) * 0.03 * L.w;
    return [L.x + L.dir * (ox * c + oy * s), L.y + (-ox * s + oy * c)];
  }

  // Wingman: spring-damper station keeping on the lead's slot point
  function stepWing(j, dt) {
    const L = j.lead;
    const [tx, ty] = slotPoint(j);
    const omega = 3.2;
    const zeta = 0.62;
    const ax = omega * omega * (tx - j.x) + 2 * zeta * omega * (L.vx - j.vx);
    const ay = omega * omega * (ty - j.y) + 2 * zeta * omega * (L.vy - j.vy);
    j.vx += ax * dt;
    j.vy += ay * dt;
    j.x += j.vx * dt;
    j.y += j.vy * dt;
    j.V = L.V;
    j.M = L.M;
    j.gamma = Math.atan2(-j.vy, j.dir * j.vx);
    j.CL = L.CL * (1 + Math.abs(ay) / 4000);
    j.alpha = L.alpha;
    j.theta = j.gamma + j.alpha;
  }

  // ── Particles: trails, billows, shocks ─────────────────────────────
  const billows = [];
  const shocks = [];
  const WIND = 7; // px/s drift
  const SINK = 3; // vortex descent, px/s

  function emit(j, dt) {
    j.emitClock += dt;
    if (j.emitClock < 1 / 45) return;
    j.emitClock = 0;
    const scale = j.w / 100;
    const vortex = smooth(0.42, 0.95, j.CL);
    if (vortex > 0.02) {
      const top = bodyToScreen(j, ...j.skin.tipTop);
      const bot = bodyToScreen(j, ...j.skin.tipBot);
      j.trails.top.push({ x: top[0], y: top[1], age: 0, life: 0.9, w0: 0.6 * scale, w1: 2.4 * scale, a: 0.55 * vortex });
      j.trails.bot.push({ x: bot[0], y: bot[1], age: 0, life: 0.9, w0: 0.7 * scale, w1: 2.8 * scale, a: 0.6 * vortex });
    }
    if (j.contrail) {
      const n = bodyToScreen(j, ...j.skin.nozzle);
      j.trails.eng.push({ x: n[0], y: n[1], age: 0, life: 2.6, w0: 1.2 * scale, w1: 9 * scale, a: 0.42, form: 0.28 });
    }
    // Punching through the cloud band disturbs it: leave billows behind
    if (j.y < layout.cloudY + j.h * 0.4 && j.x > -j.w && j.x < layout.w + j.w) {
      const n = bodyToScreen(j, ...j.skin.nozzle);
      billows.push({
        x: n[0],
        y: n[1],
        vx: -j.vx * 0.06,
        vy: -j.vy * 0.06,
        age: 0,
        life: rand(2.2, 3.4),
        r0: j.h * 0.25,
        r1: j.h * rand(0.9, 1.4),
        a: 0.2 * clamp(j.V / 260, 0.6, 1.3)
      });
    }
  }

  function ageList(list, dt, sink) {
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      p.age += dt;
      if (p.age >= p.life) {
        list.splice(i, 1);
        continue;
      }
      p.x += WIND * dt;
      p.y += sink * dt;
      if (p.vx !== undefined) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vx *= 1 - 1.5 * dt;
        p.vy *= 1 - 1.5 * dt;
      }
    }
  }

  function drawTrail(list) {
    if (list.length < 2) return;
    ctx.lineCap = "butt";
    for (let i = 1; i < list.length; i++) {
      const p = list[i - 1];
      const q2 = list[i];
      const k = p.age / p.life;
      let a = p.a * Math.pow(1 - k, 1.6);
      if (p.form) a *= smooth(p.form * 0.6, p.form * 1.6, p.age);
      if (a < 0.01) continue;
      ctx.strokeStyle = `rgba(236,240,250,${a})`;
      ctx.lineWidth = p.w0 + (p.w1 - p.w0) * Math.sqrt(k);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q2.x, q2.y);
      ctx.stroke();
    }
  }

  function drawBillows() {
    for (const b of billows) {
      const k = b.age / b.life;
      const r = lerp(b.r0, b.r1, 1 - Math.pow(1 - k, 2.5));
      const a = b.a * Math.sin(Math.PI * Math.min(1, k * 1.4 + 0.05)) * (1 - k);
      if (a < 0.005) continue;
      const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, r);
      g.addColorStop(0, `rgba(214,222,238,${a})`);
      g.addColorStop(0.55, `rgba(196,206,228,${a * 0.5})`);
      g.addColorStop(1, "rgba(190,200,225,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawShocks() {
    for (const s of shocks) {
      const k = s.age / s.life;
      // Condensation flash at the shock origin
      if (s.age < 0.45) {
        const fa = 0.55 * (1 - s.age / 0.45);
        const fr = s.r0 * (1 + s.age * 6);
        const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, fr);
        g.addColorStop(0, `rgba(255,255,255,${fa})`);
        g.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(s.x, s.y, fr, 0, Math.PI * 2);
        ctx.fill();
      }
      // Pressure front expanding at the (screen-scaled) speed of sound
      // drawn as a soft band (wide faint stroke + thin bright core)
      const r = s.r0 + s.speed * s.age;
      const a = 0.24 * Math.pow(1 - k, 2);
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = `rgba(200,218,255,${a * 0.35})`;
      ctx.lineWidth = 6 + 14 * k;
      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = `rgba(225,236,255,${a})`;
      ctx.lineWidth = 1 + 2 * k;
      ctx.stroke();
      ctx.restore();
    }
  }

  // ── Per-jet effects ────────────────────────────────────────────────
  function drawAfterburner(j, now) {
    const [nx, ny] = bodyToScreen(j, ...j.skin.nozzle);
    ctx.save();
    ctx.translate(nx, ny);
    ctx.scale(j.dir, 1);
    ctx.rotate(-j.theta);
    ctx.globalCompositeOperation = "lighter";
    const r = j.h * 0.085;
    if (j.throttle === "ab") {
      const flick = 0.85 + 0.15 * Math.sin(now * 61) * Math.sin(now * 37);
      const len = j.w * 0.26 * flick;
      const g = ctx.createLinearGradient(0, 0, -len, 0);
      g.addColorStop(0, "rgba(255,246,235,0.95)");
      g.addColorStop(0.18, "rgba(255,190,120,0.8)");
      g.addColorStop(0.55, "rgba(255,110,60,0.35)");
      g.addColorStop(1, "rgba(120,80,255,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(0, -r);
      ctx.quadraticCurveTo(-len * 0.45, -r * 0.95, -len, 0);
      ctx.quadraticCurveTo(-len * 0.45, r * 0.95, 0, r);
      ctx.closePath();
      ctx.fill();
      // Shock diamonds: standing expansion/compression cells in the plume
      const spacing = j.w * 0.045;
      for (let i = 0; i < 4; i++) {
        const dx = -spacing * (i + 0.7);
        const rr = r * (0.62 - i * 0.11);
        const dg = ctx.createRadialGradient(dx, 0, 0, dx, 0, rr * 1.6);
        dg.addColorStop(0, `rgba(255,236,210,${0.85 - i * 0.18})`);
        dg.addColorStop(1, "rgba(255,170,120,0)");
        ctx.fillStyle = dg;
        ctx.beginPath();
        ctx.ellipse(dx, 0, rr * 1.6, rr, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      // Heat bloom around the nozzle
      const bloom = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 4);
      bloom.addColorStop(0, "rgba(255,170,100,0.35)");
      bloom.addColorStop(1, "rgba(255,120,60,0)");
      ctx.fillStyle = bloom;
      ctx.beginPath();
      ctx.arc(0, 0, r * 4, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Military power: dull exhaust glow only
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 2.2);
      g.addColorStop(0, "rgba(255,150,90,0.35)");
      g.addColorStop(1, "rgba(255,120,60,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, r * 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Prandtl-Glauert condensation: sharp leading edge aft of the canopy,
  // flaring and dissolving toward the tail. Peaks near Mach 1.
  function drawVaporCone(j, now) {
    const intensity = Math.exp(-Math.pow((j.M - 1.0) / 0.04, 2));
    if (intensity < 0.03) return;
    const [rx, ry] = bodyToScreen(j, ...j.skin.root);
    ctx.save();
    ctx.translate(rx, ry);
    ctx.scale(j.dir, 1);
    ctx.rotate(-j.theta);
    const apex = j.w * 0.2;
    const tailX = -j.w * 0.34;
    const flare = j.h * (0.5 + 0.04 * Math.sin(now * 23));
    const g = ctx.createLinearGradient(apex, 0, tailX, 0);
    const a = 0.62 * intensity * (0.88 + 0.12 * Math.sin(now * 47));
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.12, `rgba(240,245,255,${a * 0.85})`);
    g.addColorStop(0.6, `rgba(225,232,248,${a * 0.3})`);
    g.addColorStop(1, "rgba(220,228,245,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(apex, -j.h * 0.06);
    ctx.bezierCurveTo(apex - j.w * 0.05, -flare * 0.75, tailX * 0.4, -flare, tailX, -flare * 1.05);
    ctx.quadraticCurveTo(tailX - j.w * 0.06, 0, tailX, flare * 1.05);
    ctx.bezierCurveTo(tailX * 0.4, flare, apex - j.w * 0.05, flare * 0.75, apex, j.h * 0.06);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Bow shock off the nose and tail shock off the nozzle (the N-wave),
  // both at the Mach angle mu = asin(1 / M)
  function drawMachCones(j) {
    if (j.M <= 1.0) return;
    const mu = Math.asin(1 / j.M);
    const heading = Math.atan2(j.vy, j.vx);
    const back = heading + Math.PI;
    const strength = smooth(1.0, 1.04, j.M);
    const cones = [
      [bodyToScreen(j, ...j.skin.nose), 0.3, 3.2],
      [bodyToScreen(j, ...j.skin.nozzle), 0.16, 2.2]
    ];
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const [[px, py], a0, lenK] of cones) {
      const len = j.w * lenK;
      for (const side of [-1, 1]) {
        const ang = back + side * mu;
        const ex = px + Math.cos(ang) * len;
        const ey = py + Math.sin(ang) * len;
        const g = ctx.createLinearGradient(px, py, ex, ey);
        g.addColorStop(0, `rgba(225,235,255,${a0 * strength})`);
        g.addColorStop(1, "rgba(225,235,255,0)");
        ctx.strokeStyle = g;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Anti-collision strobe: double flash every 1.4 s
  function drawStrobe(j, now) {
    const p = (now + j.strobePhase) % 1.4;
    const on = p < 0.05 || (p > 0.16 && p < 0.21);
    if (!on) return;
    const [sx, sy] = bodyToScreen(j, ...j.skin.tail);
    const r = j.w * 0.06;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, r);
    g.addColorStop(0, "rgba(255,255,255,0.95)");
    g.addColorStop(0.25, "rgba(220,235,255,0.45)");
    g.addColorStop(1, "rgba(200,220,255,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawJet(j, dt) {
    const speedPx = Math.hypot(j.vx, j.vy);
    const ghosts = clamp(Math.floor(speedPx / 230), 0, 4);
    const ux = speedPx ? j.vx / speedPx : 0;
    const uy = speedPx ? j.vy / speedPx : 0;
    const shutter = speedPx * Math.min(dt, 1 / 30) * 0.9;
    const bw = j.bitmap.width / layout.dpr;
    const bh = j.bitmap.height / layout.dpr;
    const ox = -j.skin.cg[0] * bw;
    const oy = -j.skin.cg[1] * bh;
    for (let i = ghosts; i >= 0; i--) {
      const off = (i / Math.max(1, ghosts)) * shutter;
      ctx.save();
      ctx.globalAlpha = i === 0 ? 1 : 0.22 / i;
      ctx.translate(j.x - ux * off, j.y - uy * off);
      ctx.scale(j.dir, 1);
      ctx.rotate(-j.theta);
      ctx.drawImage(j.bitmap, ox, oy, bw, bh);
      ctx.restore();
    }
  }

  // ── Scenarios ──────────────────────────────────────────────────────
  // Each returns the jets for one sortie. Lead jets carry the physics;
  // wingmen fly slots relative to their lead (slot units: lead lengths).
  const bump = (t0, rise, hold, peak) => (t) => {
    const up = smooth(t0, t0 + rise, t);
    const down = 1 - smooth(t0 + rise + hold, t0 + 2 * rise + hold, t);
    return 1 + (peak - 1) * up * down;
  };

  function entry(dir, w) {
    return dir > 0 ? -w * 0.75 : layout.w + w * 0.75;
  }

  const SCENARIOS = {
    solo() {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const depth = rand(0.72, 0.95);
      const [skin] = pickSkins(1);
      return [
        createJet({
          skin, dir, depth,
          x: entry(dir, layout.jetW * depth),
          y: layout.h * rand(0.2, 0.42),
          mach: rand(0.72, 0.84),
          gamma: rand(-0.02, 0.05)
        })
      ];
    },

    pair() {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const depth = rand(0.8, 0.95);
      const [a, b] = pickSkins(2);
      const lead = createJet({
        skin: a, dir, depth,
        x: entry(dir, layout.jetW * depth),
        y: layout.h * rand(0.22, 0.36),
        mach: rand(0.8, 0.88),
        gamma: rand(0, 0.04)
      });
      const wing = createJet({ skin: b, dir, depth: depth * 0.9, lead, slot: [-1.05, 0.42], x: lead.x, y: lead.y });
      return [lead, wing];
    },

    vic() {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const depth = rand(0.78, 0.9);
      const [a, b, c] = pickSkins(3);
      const lead = createJet({
        skin: a, dir, depth,
        x: entry(dir, layout.jetW * depth),
        y: layout.h * rand(0.28, 0.38),
        mach: rand(0.6, 0.68),
        gamma: 0.02,
        turbAmp: 1.3
      });
      return [
        lead,
        createJet({ skin: b, dir, depth: depth * 0.86, lead, slot: [-0.95, -0.36], x: lead.x, y: lead.y }),
        createJet({ skin: c, dir, depth: depth * 1.1, lead, slot: [-1.0, 0.4], x: lead.x, y: lead.y })
      ];
    },

    supersonic() {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const depth = rand(1.0, 1.12);
      const [skin] = pickSkins(1);
      return [
        createJet({
          skin, dir, depth,
          x: entry(dir, layout.jetW * depth),
          y: layout.h * rand(0.3, 0.4),
          mach: 0.982,
          gamma: 0.035,
          throttle: "ab",
          turbAmp: 0.5
        })
      ];
    },

    trail() {
      // Three ships in trail at different altitudes and speeds; the last pulls up
      const dir = Math.random() < 0.5 ? 1 : -1;
      const skins = pickSkins(3);
      const specs = [
        { depth: 0.62, mach: 0.7, y: 0.18, delay: 0 },
        { depth: 0.84, mach: 0.82, y: 0.34, delay: 0.55 },
        { depth: 1.02, mach: 0.9, y: 0.48, delay: 1.1, pull: true }
      ];
      return specs.map((s, i) =>
        createJet({
          skin: skins[i], dir, depth: s.depth,
          x: entry(dir, layout.jetW * s.depth),
          y: layout.h * s.y,
          mach: s.mach,
          gamma: 0.01,
          delay: s.delay,
          throttle: s.pull ? "ab" : "auto",
          loadFactor: s.pull ? bump(1.0, 0.35, 0.9, 4.2) : undefined
        })
      );
    },

    pullup() {
      // Pair climbs out through the cloud deck under ~4 g
      const dir = Math.random() < 0.5 ? 1 : -1;
      const depth = rand(0.85, 1.0);
      const [a, b] = pickSkins(2);
      const lead = createJet({
        skin: a, dir, depth,
        x: entry(dir, layout.jetW * depth),
        y: layout.h * rand(0.5, 0.58),
        mach: 0.86,
        gamma: 0,
        throttle: "ab",
        loadFactor: bump(0.3, 0.35, 1.8, 4.5)
      });
      const wing = createJet({ skin: b, dir, depth: depth * 0.92, lead, slot: [-1.1, 0.45], x: lead.x, y: lead.y });
      return [lead, wing];
    }
  };

  // Weighted rotation: singles, pairs and three-ships mixed, with the
  // supersonic pass coming round regularly but never twice in a row.
  const ROTATION = ["solo", "pair", "vic", "supersonic", "trail", "pullup"];
  let bag = [];
  let lastScenario = "";
  function nextScenarioName() {
    const forced = new URLSearchParams(location.search).get("jets");
    if (forced && SCENARIOS[forced]) return forced;
    if (!bag.length) bag = shuffle(ROTATION);
    let name = bag.pop();
    if (name === lastScenario && bag.length) {
      bag.unshift(name);
      name = bag.pop();
    }
    lastScenario = name;
    return name;
  }

  // ── Drones ─────────────────────────────────────────────────────────
  // Quadcopters roam the whole viewport in depth. GSAP owns the
  // choreography (3D waypoint legs, hovers, close fly-bys, exits, rotor
  // spool-up, LED strobes); a quadrotor model owns the motion: to
  // accelerate sideways a quad tilts its thrust vector (a = g tan(phi)),
  // attitude lags the command, quadratic drag sets top speed, and rotor
  // speed follows thrust (omega ~ sqrt(T)), with diagonal pairs
  // counter-rotating. Rolling briefly speeds up the rotors on the lifting
  // side.
  // Depth z (1 = sky distance): beyond the buildings (z < Z_BUILDINGS) a
  // drone is drawn on the masked sky canvas, so it hides behind buildings
  // and the portrait; closer than that it moves to a full-viewport canvas
  // in front of the scene. It only changes layer while over open sky.
  const DRONE = {
    body: "asset/drone-body.svg",
    rotor: "asset/drone-rotor.svg",
    vb: [60, 140, 680, 320], // body viewBox
    center: [400, 290], // roll pivot in SVG units
    legDrop: 138, // SVG units from pivot to the feet
    rotors: [
      // SVG position, perspective squash, parked angle, spin direction, side
      { x: 228, y: 217, sy: 0.4, a: -0.73, dir: 1, side: -1 },
      { x: 568, y: 217, sy: 0.4, a: 0.73, dir: -1, side: 1 },
      { x: 195, y: 329, sy: 0.43, a: 0.56, dir: -1, side: -1 },
      { x: 613, y: 329, sy: 0.43, a: -0.56, dir: 1, side: 1 }
    ],
    frontLeds: [[195, 343], [605, 343]],
    rearLeds: [[228, 228], [572, 228]],
    maxTilt: 0.42, // rad, ~24 degrees
    tiltLag: 0.18 // s, attitude response time constant
  };
  const Z_BUILDINGS = 1.3;
  const Z_MAX = 3.6;
  // eBay rooftop column in background-frame pixels (takeoff pad); the
  // roofline height is read from the sky mask at runtime
  const ROOF_X = 1262;
  const droneArt = {};
  let drones = [];
  const front = document.querySelector(".drones");
  const fctx = front ? front.getContext("2d") : null;
  const view = { w: 0, h: 0, base: 60 };

  function layoutFront() {
    view.w = window.innerWidth;
    view.h = window.innerHeight;
    // Drone body width at depth 1, tied to the sky gap like the jets
    view.base = Math.max(34, layout.w * 0.15);
    if (!front) return;
    front.width = Math.round(view.w * layout.dpr);
    front.height = Math.round(view.h * layout.dpr);
  }

  function loadDroneArt() {
    const load = (key, src) =>
      new Promise((resolve) => {
        const img = new Image();
        img.decoding = "async";
        img.onload = () => {
          droneArt[key] = img;
          resolve();
        };
        img.onerror = () => resolve();
        img.src = src;
      });
    return Promise.all([load("body", DRONE.body), load("rotor", DRONE.rotor)]);
  }

  // Viewport point over open sky (not building, not the portrait)?
  const inSkyV = (x, y) => inSky(x - layout.left, y - layout.top);

  // DOF_BLUR: CSS px of defocus at the closest distance. Baked once
  // (soft variants) so no canvas filter runs per frame.
  const DOF_BLUR = 1.8;
  function bakeDrone(z, haze, soft) {
    const w = view.base * z;
    const k = w / DRONE.vb[2];
    const art = {
      k,
      body: bakeSprite(droneArt.body, w, DRONE.vb[3] * k, haze),
      rotor: bakeSprite(droneArt.rotor, 224 * k, 42 * k, haze)
    };
    if (soft) {
      art.bodySoft = bakeSprite(droneArt.body, w, DRONE.vb[3] * k, haze, DOF_BLUR);
      art.rotorSoft = bakeSprite(droneArt.rotor, 224 * k, 42 * k, haze, DOF_BLUR);
    }
    return art;
  }

  // Navigation-light glow sprites, baked once instead of a radial
  // gradient per light per frame
  function bakeGlow(rgb) {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, `rgba(${rgb},1)`);
    gr.addColorStop(1, `rgba(${rgb},0)`);
    g.fillStyle = gr;
    g.fillRect(0, 0, 64, 64);
    return c;
  }
  const GLOW_RED = bakeGlow("255,70,60");
  const GLOW_GREEN = bakeGlow("90,255,140");

  let artFar = null;
  let artNear = null;
  function createDrone(z) {
    return {
      // far: hazed art for the sky layer; near: crisp art for close passes
      far: artFar,
      near: artNear,
      x: 0,
      y: 0,
      z,
      vx: 0,
      vy: 0,
      vz: 0,
      phi: 0,
      phiRate: 0,
      ay: 0,
      target: { x: 0, y: 0, z },
      inFront: z >= Z_BUILDINGS,
      spool: 1, // rotor spool 0..1, GSAP-driven
      landed: false,
      led: 0,
      angles: DRONE.rotors.map((r) => r.a),
      bobPhase: rand(0, 6.28),
      tl: null,
      ledTl: null
    };
  }

  // Waypoints: far ones sit in open sky; near ones can be anywhere
  function farSpot() {
    for (let i = 0; i < 40; i++) {
      const x = layout.left + rand(0.1, 0.9) * layout.w;
      const y = layout.top + rand(0.14, 0.58) * layout.h * (1 - 0.35 * shrinkK);
      const half = view.base * 0.6;
      if (inSkyV(x, y) && inSkyV(x - half, y) && inSkyV(x + half, y)) return { x, y, z: rand(0.6, 1.2) };
    }
    return { x: layout.left + layout.w * 0.5, y: layout.top + layout.h * 0.2, z: 0.9 };
  }
  function nearSpot() {
    const z = rand(1.6, Z_MAX);
    const m = (view.base * z) / 2;
    return {
      x: rand(m, Math.max(m + 1, view.w - m)),
      y: rand(view.h * 0.14, view.h * 0.78),
      z
    };
  }

  // GSAP mission: eased 3D legs with hovers. Close fly-bys come in from
  // the sky and go back to it; sometimes the drone leaves the frame and
  // returns from the other side. Rebuilds itself when done.
  function mission(d) {
    const tl = gsap.timeline({ onComplete: () => mission(d) });
    d.tl = tl;
    const legs = 2 + Math.floor(Math.random() * 3);
    let p0 = { ...d.target };
    for (let i = 0; i < legs; i++) {
      const p = Math.random() < 0.5 ? nearSpot() : farSpot();
      const dist = Math.hypot(p.x - p0.x, p.y - p0.y) + Math.abs(p.z - p0.z) * view.base * 1.5;
      const dur = clamp(dist / (70 + 40 * Math.max(p.z, p0.z)), 1.8, 6);
      tl.to(d.target, { x: p.x, y: p.y, z: p.z, duration: dur, ease: "sine.inOut" });
      tl.to({}, { duration: rand(0.6, 2.6) }); // hover and look around
      p0 = p;
    }
    if (Math.random() < 0.3) {
      const side = p0.x < view.w / 2 ? -1 : 1;
      const out = side < 0 ? -view.base * p0.z * 2 : view.w + view.base * p0.z * 2;
      tl.to(d.target, { x: out, y: p0.y - rand(10, 60), duration: 2.4, ease: "power2.in" });
      tl.to({}, { duration: rand(1.5, 5) });
      tl.call(() => {
        const p = farSpot();
        const x = side < 0 ? view.w + view.base : -view.base;
        Object.assign(d, { x, y: p.y, z: p.z, vx: 0, vy: 0, vz: 0, phi: 0, inFront: false });
        Object.assign(d.target, { x, y: p.y, z: p.z });
      });
    }
  }

  // Takeoff from the rooftop: props spool up, the airframe buzzes,
  // lifts, climbs out and starts its mission
  function takeoff(d) {
    const tl = gsap.timeline();
    d.tl = tl;
    d.landed = true;
    d.spool = 0;
    tl.to({}, { duration: 0.8 })
      .to(d, { spool: 0.35, duration: 0.7, ease: "power1.in" })
      .to(d, { spool: 1, duration: 1.0, ease: "power2.in" })
      .call(() => {
        d.landed = false;
        d.target.y = d.y - layout.h * 0.22;
        d.target.x = d.x - layout.w * 0.08;
      })
      .to({}, { duration: 2.2 })
      .call(() => mission(d));
  }

  function ledStrobe(d) {
    d.ledTl = gsap
      .timeline({ repeat: -1, delay: rand(0, 1) })
      .to(d, { led: 1, duration: 0.05 })
      .to(d, { led: 0, duration: 0.3, ease: "power2.out" })
      .to({}, { duration: 0.85 });
  }

  function initDrones(allowTakeoff) {
    for (const d of drones) {
      if (d.tl) d.tl.kill();
      if (d.ledTl) d.ledTl.kill();
    }
    drones = [];
    layoutFront();
    if (typeof gsap === "undefined" || !droneArt.body || !droneArt.rotor || !layout.ok) return;

    artFar = bakeDrone(Z_BUILDINGS, 0.2, false);
    artNear = bakeDrone(Z_MAX, 0, true);
    const a = createDrone(1);
    const b = createDrone(0.7);
    drones = [b, a];

    const roofX = (ROOF_X - SKY.x) * (layout.w / SKY.w);
    let roofY = -1;
    for (let y = layout.h * 0.15; y < layout.h; y += 1) {
      if (!inSky(roofX, y)) {
        roofY = y;
        break;
      }
    }
    if (allowTakeoff && scrollFrame < 20 && roofY > 0) {
      a.x = a.target.x = layout.left + roofX;
      a.y = a.target.y = layout.top + roofY - DRONE.legDrop * (view.base / DRONE.vb[2]) * 0.92 * sizeScale;
      takeoff(a);
    } else {
      const p = farSpot();
      Object.assign(a, { x: p.x, y: p.y, z: p.z });
      Object.assign(a.target, p);
      mission(a);
    }

    const p = farSpot();
    b.x = b.target.x = -view.base;
    b.y = b.target.y = p.y;
    gsap.delayedCall(1.2, () => mission(b));

    drones.forEach(ledStrobe);
  }

  function stepDrone(d, dt) {
    const sc = d.z * (d.inFront ? 1 : sizeScale);
    const gS = 260 * sc; // screen-space gravity, px/s^2 (perspective-scaled)
    if (d.landed) {
      // Spooling on the pad: rotor wash makes the airframe buzz
      d.phi = Math.sin(clock * 47) * 0.012 * d.spool * d.spool * 0.35;
    } else {
      // Horizontal: PD command -> desired tilt -> lagged attitude -> accel
      const axCmd = 2.2 * (d.target.x - d.x) - 2.4 * d.vx;
      const phiCmd = clamp(Math.atan2(axCmd, gS), -DRONE.maxTilt, DRONE.maxTilt);
      const gust = 0.02 * Math.sin(clock * 1.3 + d.bobPhase) + 0.012 * Math.sin(clock * 3.7);
      const prev = d.phi;
      d.phi += (phiCmd + gust - d.phi) * Math.min(1, dt / DRONE.tiltLag);
      d.phiRate = (d.phi - prev) / dt;
      const drag = (gS * Math.tan(DRONE.maxTilt)) / Math.pow(115 * sc, 2);
      const ax = gS * Math.tan(d.phi) - drag * d.vx * Math.abs(d.vx);
      d.vx += ax * dt;
      d.x += d.vx * dt;

      // Vertical: altitude hold with a gentle hover bob
      const bob = (Math.sin(clock * 1.6 + d.bobPhase) * 2.2 + Math.sin(clock * 2.9 + d.bobPhase) * 0.9) * sc;
      const ayCmd = clamp(2.6 * (d.target.y + bob - d.y) - 2.8 * d.vy, -0.4 * gS, 0.4 * gS);
      d.ay = ayCmd;
      d.vy += (ayCmd - 0.6 * d.vy) * dt;
      d.y += d.vy * dt;

      // Depth: critically damped follow of the GSAP-tweened target
      d.vz += (9 * (d.target.z - d.z) - 6 * d.vz) * dt;
      d.z = clamp(d.z + d.vz * dt, 0.45, Z_MAX * 1.1);
    }

    // Layer change only over open sky, so it never pops through a wall
    const wantFront = d.z >= Z_BUILDINGS;
    if (wantFront !== d.inFront) {
      if (inSkyV(d.x, d.y)) d.inFront = wantFront;
      else d.z = d.inFront ? Math.max(d.z, Z_BUILDINGS) : Math.min(d.z, Z_BUILDINGS - 0.001);
    }

    // Rotor speed: omega ~ sqrt(thrust); thrust/weight = (1 - ay/g) / cos(phi)
    // (screen y points down, so climbing is negative ay)
    const tw = clamp((1 - d.ay / gS) / Math.cos(d.phi), 0.6, 1.8);
    const base = 30 * d.spool * Math.sqrt(tw);
    const rollBias = clamp(d.phiRate / 2, -1, 1) * 0.18;
    DRONE.rotors.forEach((r, i) => {
      d.angles[i] += r.dir * base * (1 - r.side * rollBias) * dt;
    });
  }

  // dof 0..1: crossfade toward the pre-blurred art (near drones only)
  function drawDrone(g, d, ox, oy, dof = 0) {
    const art = d.inFront ? d.near : d.far;
    const artZ = d.inFront ? Z_MAX : Z_BUILDINGS;
    const kk = art.k * (d.z / artZ) * (d.inFront ? 1 : sizeScale);
    const [vx, vy, vw, vh] = DRONE.vb;
    g.save();
    g.translate(d.x - ox, d.y - oy);
    g.rotate(d.phi);
    g.scale(kk, kk);
    g.translate(-DRONE.center[0], -DRONE.center[1]);
    if (dof > 0.02) {
      g.drawImage(art.bodySoft, vx, vy, vw, vh);
      g.globalAlpha = 1 - dof;
    }
    g.drawImage(art.body, vx, vy, vw, vh);
    g.globalAlpha = 1;
    const rotorArt = dof > 0.5 ? art.rotorSoft : art.rotor;

    const spin = d.spool;
    DRONE.rotors.forEach((r, i) => {
      g.save();
      g.translate(r.x, r.y);
      g.scale(1, r.sy);
      if (spin > 0.05) {
        // Rotor disc: faint blurred disc plus a light ring traced by the tips
        g.fillStyle = `rgba(52,56,52,${0.14 * spin})`;
        g.beginPath();
        g.arc(0, 0, 108, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = `rgba(232,236,228,${0.16 * spin})`;
        g.lineWidth = 5;
        g.beginPath();
        g.arc(0, 0, 103, 0, Math.PI * 2);
        g.stroke();
      }
      // Motion blur: the blade smeared back along its sweep
      const copies = spin > 0.05 ? 6 : 1;
      const sweep = 1.1 * spin;
      for (let c = copies - 1; c >= 0; c--) {
        g.save();
        g.rotate(d.angles[i] - r.dir * sweep * (c / copies));
        g.globalAlpha = copies === 1 ? 1 : c === 0 ? lerp(1, 0.32, spin) : 0.22 * (1 - c / copies) * spin + 0.02;
        g.drawImage(rotorArt, -112, -21, 224, 42);
        g.restore();
      }
      g.restore();
    });

    // Navigation lights: steady red forward, strobing green aft
    g.globalCompositeOperation = "lighter";
    g.globalAlpha = 0.55;
    for (const [x, y] of DRONE.frontLeds) g.drawImage(GLOW_RED, x - 16, y - 16, 32, 32);
    if (d.led > 0.01) {
      g.globalAlpha = 0.9 * d.led;
      for (const [x, y] of DRONE.rearLeds) g.drawImage(GLOW_GREEN, x - 26, y - 26, 52, 52);
    }
    g.restore();
  }

  // Close drones: crisp, in front of the scene, sorted far to near, with a
  // touch of depth-of-field blur when they come right up to the camera
  // Only the area drawn last frame is cleared, and an idle canvas is left
  // untouched so the compositor has nothing to re-upload.
  const frontDirty = { x0: 0, y0: 0, x1: 0, y1: 0, on: false };
  const nearList = [];
  function drawFrontDrones() {
    if (!fctx) return;
    nearList.length = 0;
    for (const d of drones) if (d.inFront) nearList.push(d);
    if (!nearList.length && !frontDirty.on) return;
    const dpr = layout.dpr;
    fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (frontDirty.on) {
      fctx.clearRect(frontDirty.x0, frontDirty.y0, frontDirty.x1 - frontDirty.x0, frontDirty.y1 - frontDirty.y0);
      frontDirty.on = false;
    }
    if (!nearList.length) return;
    nearList.sort((a, b) => a.z - b.z);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const d of nearList) {
      drawDrone(fctx, d, 0, 0, smooth(2.6, Z_MAX, d.z));
      // Half the drawn span: body half-width plus a rotor's reach, padded
      const r = d.near.k * (d.z / Z_MAX) * 470 + 8;
      x0 = Math.min(x0, d.x - r);
      y0 = Math.min(y0, d.y - r);
      x1 = Math.max(x1, d.x + r);
      y1 = Math.max(y1, d.y + r);
    }
    frontDirty.x0 = Math.floor(x0);
    frontDirty.y0 = Math.floor(y0);
    frontDirty.x1 = Math.ceil(x1);
    frontDirty.y1 = Math.ceil(y1);
    frontDirty.on = true;
  }

  // A sonic boom buffets the drones; the flight controller recovers
  function buffetDrones() {
    for (const d of drones) {
      if (d.landed) continue;
      d.vy -= rand(25, 45) * d.z;
      d.phi += rand(-0.3, 0.3);
    }
  }

  // ── Main loop ──────────────────────────────────────────────────────
  let jets = [];
  let running = false;
  let nextTimer = 0;
  let allowed = true;
  let clock = 0;
  const skyEl = document.querySelector(".sky");
  const skyLayers = document.querySelectorAll(".sky__layer");

  function sonicBoom(j) {
    shocks.push({ x: j.x, y: j.y, age: 0, life: 1.4, r0: j.h * 0.6, speed: SOUND * j.ppm * TIME_SCALE * 1.4 });
    buffetDrones();
    if (typeof gsap === "undefined") return;
    if (skyEl) {
      gsap.fromTo(
        skyEl,
        { filter: "brightness(1.9) contrast(1.15)" },
        { filter: "brightness(1) contrast(1)", duration: 1.6, ease: "expo.out", clearProps: "filter" }
      );
    }
    if (skyLayers.length) {
      gsap.fromTo(
        skyLayers,
        { y: (i) => -(i + 1) * 2.2, scaleY: (i) => 1 + (i + 1) * 0.012 },
        { y: 0, scaleY: 1, duration: 1.9, ease: "elastic.out(1, 0.22)", stagger: 0.07, clearProps: "transform" }
      );
    }
    gsap.fromTo(canvas, { x: -2 }, { x: 0, duration: 0.6, ease: "elastic.out(1.2, 0.2)", clearProps: "transform" });
  }

  // manual: launched by a click on the sky; aimY: altitude to fly at (canvas px)
  function launch(manual = false, aimY = null) {
    if (manual) {
      if (nextTimer) clearTimeout(nextTimer);
    } else if (!allowed || document.hidden || !layout.ok) {
      nextTimer = 0;
      schedule(2500);
      return;
    }
    nextTimer = 0;
    const sortie = SCENARIOS[nextScenarioName()]();
    if (aimY === null && shrinkK > 0) {
      for (const j of sortie) if (!j.lead) j.y *= 1 - 0.4 * shrinkK;
    }
    if (aimY !== null) {
      const leads = sortie.filter((j) => !j.lead);
      const dy = clamp(aimY, layout.h * 0.12, layout.h * 0.62) - leads[0].y;
      for (const j of leads) j.y += dy;
    }
    // Prime leads so wingmen can start exactly on their slots
    for (const j of sortie) if (!j.lead) stepLead(j, 0, 0);
    for (const j of sortie) {
      if (!j.lead) continue;
      [j.x, j.y] = slotPoint(j);
      j.vx = j.lead.vx;
      j.vy = j.lead.vy;
      j.theta = j.lead.theta;
    }
    jets = jets.concat(sortie).sort((a, b) => a.depth - b.depth); // far first
    start();
  }

  function schedule(ms) {
    if (nextTimer) clearTimeout(nextTimer);
    nextTimer = setTimeout(launch, ms);
  }

  function offscreen(j) {
    const m = j.w * 1.2;
    return j.x < -m * 1.5 || j.x > layout.w + m * 1.5 || j.y < -j.h * 2.5 || j.y > layout.h + j.h * 2;
  }

  function hasParticles() {
    if (billows.length || shocks.length) return true;
    return jets.some((j) => j.trails.top.length || j.trails.bot.length || j.trails.eng.length);
  }

  function tick(dtRaw) {
    const dt = Math.min(dtRaw, 0.05);
    clock += dt;
    const sub = Math.max(1, Math.ceil(dt / (1 / 120)));
    const h = dt / sub;

    for (let s = 0; s < sub; s++) {
      for (const d of drones) stepDrone(d, h);
      for (const j of jets) {
        if (j.done) continue;
        j.t += h;
        if (j.t < j.delay) continue;
        j.active = true;
        if (j.lead) stepWing(j, h);
        else stepLead(j, h, j.t - j.delay);
        if (!j.boomed && j.M >= 1) {
          j.boomed = true;
          sonicBoom(j);
        }
      }
    }

    for (const j of jets) {
      if (!j.active || j.done) continue;
      emit(j, dt);
      if (offscreen(j) && (!j.lead || j.lead.done)) j.done = true;
    }
    for (const j of jets) {
      ageList(j.trails.top, dt, SINK);
      ageList(j.trails.bot, dt, SINK);
      ageList(j.trails.eng, dt, SINK * 0.4);
    }
    ageList(billows, dt, 1.5);
    for (let i = shocks.length - 1; i >= 0; i--) {
      shocks[i].age += dt;
      if (shocks[i].age >= shocks[i].life) shocks.splice(i, 1);
    }

    // Render
    const d = layout.dpr;
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, layout.w, layout.h);
    drawBillows();
    for (const d of drones) if (!d.inFront) drawDrone(ctx, d, layout.left, layout.top);
    for (const j of jets) {
      drawTrail(j.trails.eng);
      drawTrail(j.trails.top);
    }
    for (const j of jets) {
      if (!j.active || j.done) continue;
      drawMachCones(j);
      drawAfterburner(j, clock);
      drawJet(j, dt);
      drawVaporCone(j, clock);
      drawStrobe(j, clock);
    }
    for (const j of jets) drawTrail(j.trails.bot);
    drawShocks();

    // Cut out whatever now stands in front of the sky (Srikanth's head)
    updateOcclusion();
    if (occActive) {
      ctx.save();
      ctx.globalCompositeOperation = "destination-in";
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(occ, 0, occRow * OCC_H, OCC_W, OCC_H, 0, 0, layout.w, layout.h);
      ctx.restore();
    }

    drawFrontDrones();

    // Sortie finished: queue the next one. The loop keeps running for drones.
    const flying = jets.some((j) => !j.done);
    if (!flying && !hasParticles() && jets.length) {
      jets = [];
      schedule(rand(1200, 3500));
    }
    if (!jets.length && !drones.length && !hasParticles()) stop();
  }

  let lastTs = 0;
  let rafId = 0;
  const useGsap = typeof gsap !== "undefined" && gsap.ticker;
  const gsapTick = (_time, deltaMs) => tick(deltaMs / 1000);
  function rafTick(ts) {
    const dt = lastTs ? (ts - lastTs) / 1000 : 1 / 60;
    lastTs = ts;
    tick(dt);
    if (running) rafId = requestAnimationFrame(rafTick);
  }

  function start() {
    if (running) return;
    running = true;
    if (useGsap) {
      gsap.ticker.add(gsapTick);
    } else {
      lastTs = 0;
      rafId = requestAnimationFrame(rafTick);
    }
  }

  function stop() {
    if (!running) return;
    running = false;
    if (useGsap) gsap.ticker.remove(gsapTick);
    else cancelAnimationFrame(rafId);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (fctx) {
      fctx.setTransform(1, 0, 0, 1, 0, 0);
      fctx.clearRect(0, 0, front.width, front.height);
      frontDirty.on = false;
    }
  }

  // ── Scroll: jets keep flying; past half the page they shrink ───────
  const scrollEl = document.querySelector(".scroll-container");
  let sizeScale = 1;
  let shrinkK = 0;
  let scrollFrame = 0;
  function updateGate() {
    const max = scrollEl ? Math.max(1, scrollEl.offsetHeight - window.innerHeight) : 1;
    const progress = clamp(window.scrollY / max, 0, 1);
    scrollFrame = progress * (FRAME_COUNT - 1);
    shrinkK = smooth(SHRINK_FROM, SHRINK_TO, progress);
    sizeScale = lerp(1, SHRINK_MIN, shrinkK);
  }

  // ── Occlusion: jets pass behind Srikanth's head ─────────────────
  // asset/sky-occlusion.png holds one OCC_W x OCC_H cell per frame from
  // OCC_FROM_FRAME on, baked offline (frame vs empty-sky frame 1, colour
  // difference > 40, eroded one cell): white = open sky.
  // At runtime the mask for the frame on screen is a single blit.
  const occ = document.createElement("canvas"); // same cells, as alpha
  let occAlpha = null; // per-pixel visibility, for hit tests
  let occActive = false;
  let occRow = -1;
  function loadOcclusion() {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      occ.width = img.naturalWidth;
      occ.height = img.naturalHeight;
      const g = occ.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      const px = g.getImageData(0, 0, occ.width, occ.height);
      const d = px.data;
      occAlpha = new Uint8Array(d.length / 4);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const v = d[i];
        occAlpha[p] = v;
        d[i] = d[i + 1] = d[i + 2] = 255;
        d[i + 3] = v;
      }
      g.putImageData(px, 0, 0);
    };
    img.src = "asset/sky-occlusion.png";
  }

  function updateOcclusion() {
    const f = bg ? bg._frameIndex : -1;
    occActive = !!occAlpha && f >= OCC_FROM_FRAME;
    occRow = occActive ? f - OCC_FROM_FRAME : -1;
    if (occRow >= occ.height / OCC_H) occActive = false;
  }

  function occludedAt(x, y) {
    if (!occActive) return false;
    const ox = Math.floor((x / layout.w) * OCC_W);
    const oy = Math.floor((y / layout.h) * OCC_H);
    if (ox < 0 || oy < 0 || ox >= OCC_W || oy >= OCC_H) return false;
    return occAlpha[(occRow * OCC_H + oy) * OCC_W + ox] === 0;
  }

  let gateQueued = false;
  window.addEventListener(
    "scroll",
    () => {
      if (gateQueued) return;
      gateQueued = true;
      requestAnimationFrame(() => {
        gateQueued = false;
        updateGate();
      });
    },
    { passive: true }
  );

  let resizeTimer = 0;
  window.addEventListener(
    "resize",
    () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const wasRunning = running;
        stop();
        jets = [];
        billows.length = 0;
        shocks.length = 0;
        computeLayout();
        initDrones(false);
        if (drones.length) start();
        if (wasRunning || !nextTimer) schedule(1500);
      }, 200);
    },
    { passive: true }
  );

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && running) {
      stop();
      jets = [];
      billows.length = 0;
      shocks.length = 0;
      schedule(2500);
    } else if (!document.hidden && drones.length) {
      start();
    }
  });

  // ── Click / tap on the sky launches a sortie on demand ─────────────
  let spritesReady = false;
  let skyAlpha = null;
  let skyMaskW = 0;
  let skyMaskH = 0;
  const maskImg = new Image();
  let maskResolve;
  const maskReady = new Promise((resolve) => (maskResolve = resolve));
  maskImg.onerror = () => maskResolve();
  maskImg.onload = () => {
    const c = document.createElement("canvas");
    skyMaskW = c.width = maskImg.naturalWidth;
    skyMaskH = c.height = maskImg.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(maskImg, 0, 0);
    skyAlpha = g.getImageData(0, 0, skyMaskW, skyMaskH).data;
    maskResolve();
  };

  // Point in canvas CSS px: is it open sky (not a building)?
  function inSky(x, y) {
    if (!skyAlpha || x < 0 || y < 0 || x >= layout.w || y >= layout.h) return false;
    const mx = Math.floor((x / layout.w) * skyMaskW);
    const my = Math.floor((y / layout.h) * skyMaskH);
    return skyAlpha[(my * skyMaskW + mx) * 4 + 3] > 128 && !occludedAt(x, y);
  }

  const INTERACTIVE = "a, button, input, textarea, select, label, .content-card, footer";
  function skyPoint(e) {
    if (!spritesReady || !allowed || !layout.ok) return null;
    if (e.target.closest && e.target.closest(INTERACTIVE)) return null;
    const x = e.clientX - layout.left;
    const y = e.clientY - layout.top;
    return inSky(x, y) ? [x, y] : null;
  }

  document.addEventListener("click", (e) => {
    const p = skyPoint(e);
    if (!p) return;
    if (jets.filter((j) => !j.done).length >= 7) return; // keep the sky readable
    launch(true, p[1]);
  });

  // Pointer cursor over the sky on devices with a mouse
  if (window.matchMedia("(hover: hover)").matches) {
    let hoverQueued = false;
    let lastEvent = null;
    document.addEventListener(
      "pointermove",
      (e) => {
        lastEvent = e;
        if (hoverQueued) return;
        hoverQueued = true;
        requestAnimationFrame(() => {
          hoverQueued = false;
          document.documentElement.classList.toggle("sky-hover", !!skyPoint(lastEvent));
        });
      },
      { passive: true }
    );
  }

  // ── Boot: after the page has loaded, so frames keep network priority ─
  function boot() {
    computeLayout();
    updateGate();
    maskImg.src = "asset/sky-mask.png";
    loadOcclusion();
    Promise.all([loadDroneArt(), maskReady]).then(() => {
      initDrones(true);
      if (drones.length) start();
    });
    loadSprites().then(() => {
      if (SKIN_NAMES.every((n) => sprites[n])) {
        spritesReady = true;
        schedule(1500);
      }
    });
  }
  if (document.readyState === "complete") boot();
  else window.addEventListener("load", boot, { once: true });
})();
