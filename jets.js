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
       fly smaller and higher, and a live occlusion mask (current frame vs
       the empty-sky first frame) lets them pass behind Srikanth's head.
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
  const OCC_THRESHOLD = 40;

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
  function bakeSprite(img, w, h, haze) {
    const c = document.createElement("canvas");
    const d = layout.dpr;
    c.width = Math.max(1, Math.round(w * d));
    c.height = Math.max(1, Math.round(h * d));
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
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
    occSampled = false; // refresh the occlusion mask for the current frame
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
    if (clock - occClock > 0.1 && (performance.now() - scrolledAt < 1500 || !occSampled)) {
      occClock = clock;
      sampleOcclusion();
    }
    if (occActive) {
      ctx.save();
      ctx.globalCompositeOperation = "destination-in";
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(occ, 0, 0, layout.w, layout.h);
      ctx.restore();
    }

    const flying = jets.some((j) => !j.done);
    if (!flying && !hasParticles()) {
      stop();
      jets = [];
      schedule(rand(1200, 3500));
    }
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
  }

  // ── Scroll: jets keep flying; past half the page they shrink ───────
  const scrollEl = document.querySelector(".scroll-container");
  let sizeScale = 1;
  let shrinkK = 0;
  let scrollFrame = 0;
  let scrolledAt = 0;
  function updateGate() {
    const max = scrollEl ? Math.max(1, scrollEl.offsetHeight - window.innerHeight) : 1;
    const progress = clamp(window.scrollY / max, 0, 1);
    scrollFrame = progress * (FRAME_COUNT - 1);
    shrinkK = smooth(SHRINK_FROM, SHRINK_TO, progress);
    sizeScale = lerp(1, SHRINK_MIN, shrinkK);
  }

  // ── Occlusion mask from the live background canvas ────────────────
  // Compare the sky region of the frame on screen with frame 1 (empty sky).
  // Pixels that changed a lot are Srikanth's head: hide jets there.
  const occ = document.createElement("canvas");
  occ.width = OCC_W;
  occ.height = OCC_H;
  const occCtx = occ.getContext("2d");
  const occOut = occCtx.createImageData(OCC_W, OCC_H);
  const probe = document.createElement("canvas");
  probe.width = OCC_W;
  probe.height = OCC_H;
  const probeCtx = probe.getContext("2d", { willReadFrequently: true });
  const visBuf = new Uint8Array(OCC_W * OCC_H);
  let baseline = null;
  let occActive = false;
  let occSampled = false;
  let occClock = -1;

  function loadBaseline() {
    const mobileFrames = window.matchMedia("(max-width: 768px)").matches;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      const k = img.naturalWidth / FRAME_W;
      probeCtx.drawImage(img, SKY.x * k, SKY.y * k, SKY.w * k, SKY.h * k, 0, 0, OCC_W, OCC_H);
      baseline = probeCtx.getImageData(0, 0, OCC_W, OCC_H).data.slice();
      occSampled = false;
    };
    img.src = `${mobileFrames ? "asset/nsri_frames_mobile" : "asset/nsri_frames"}/frame_0001.webp`;
  }

  function sampleOcclusion() {
    occSampled = true;
    if (!baseline || !bg || scrollFrame < OCC_FROM_FRAME) {
      occActive = false;
      return;
    }
    const r = bg.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const kx = bg.width / r.width;
    const ky = bg.height / r.height;
    probeCtx.drawImage(bg, layout.left * kx, layout.top * ky, layout.w * kx, layout.h * ky, 0, 0, OCC_W, OCC_H);
    const cur = probeCtx.getImageData(0, 0, OCC_W, OCC_H).data;
    for (let i = 0, p = 0; p < visBuf.length; p++, i += 4) {
      const dr = Math.abs(cur[i] - baseline[i]);
      const dg = Math.abs(cur[i + 1] - baseline[i + 1]);
      const db = Math.abs(cur[i + 2] - baseline[i + 2]);
      visBuf[p] = Math.max(dr, dg, db) <= OCC_THRESHOLD ? 1 : 0;
    }
    // Erode the visible sky by one cell: closes speckles inside the face and
    // keeps a hair of margin around the silhouette
    const out = occOut.data;
    for (let y = 0; y < OCC_H; y++) {
      for (let x = 0; x < OCC_W; x++) {
        let v = 1;
        for (let dy = -1; dy <= 1 && v; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= OCC_H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= OCC_W) continue;
            if (!visBuf[yy * OCC_W + xx]) {
              v = 0;
              break;
            }
          }
        }
        const o = (y * OCC_W + x) * 4;
        out[o] = out[o + 1] = out[o + 2] = 255;
        out[o + 3] = v ? 255 : 0;
      }
    }
    occCtx.putImageData(occOut, 0, 0);
    occActive = true;
  }

  function occludedAt(x, y) {
    if (!occActive) return false;
    const ox = Math.floor((x / layout.w) * OCC_W);
    const oy = Math.floor((y / layout.h) * OCC_H);
    return occOut.data[(oy * OCC_W + ox) * 4 + 3] === 0;
  }

  let gateQueued = false;
  window.addEventListener(
    "scroll",
    () => {
      scrolledAt = performance.now();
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
    }
  });

  // ── Click / tap on the sky launches a sortie on demand ─────────────
  let spritesReady = false;
  let skyAlpha = null;
  let skyMaskW = 0;
  let skyMaskH = 0;
  const maskImg = new Image();
  maskImg.onload = () => {
    const c = document.createElement("canvas");
    skyMaskW = c.width = maskImg.naturalWidth;
    skyMaskH = c.height = maskImg.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(maskImg, 0, 0);
    skyAlpha = g.getImageData(0, 0, skyMaskW, skyMaskH).data;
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
    loadBaseline();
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
