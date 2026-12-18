// Film look for the exposure: soft tissue, grey mid-tones, fused joints, grain.
// Everything is summed as film DENSITY (flesh + bone + scatter), then developed once with
// an exponential curve, so thick flesh is grey, bone is pale, and only overlaps reach white.

const FILM = {
  base: 0.05,          // film fog: the "black" is never pure black
  flesh: 0.125,        // density of the thickest muscle (about a third of one bone, once developed)
  fleshDepth: 0.5,     // how far in from the edge (x body unit) the flesh reaches full thickness
  fringe: 0.02,        // faint hairy halo just outside the silhouette
  lumps: 0.3,          // joint thickening strength
  bone: 2.1,           // how much the bone layer adds
  sharpen: 0.9,        // unsharp mask on the bone layer only
  scatter: 0.12,       // soft glow around bone (X-ray scatter)
  develop: 1.9,        // curve steepness: out = 1 - exp(-develop * density)
  grain: 0.045,
  unevenness: 0.18,    // low-frequency exposure variation across the sheet
};

// Body scale in pixels, stable in profile too (shoulder width collapses when turned sideways).
function bodyUnit(g, w, h) {
  const t = g.seg.torso;
  if (!t) return Math.min(w, h) * 0.15;
  return Math.max(t.halfW / 0.62, p5.Vector.dist(t.A, t.B) * 0.55);
}

// ---------- body silhouette ----------

let segmenter = null;
function loadSegmenter() {
  try { segmenter = ml5.bodySegmentation('SelfieSegmentation', { maskType: 'person' }); }
  catch (e) { segmenter = null; console.warn('no body segmentation', e); }
}

// Person mask of the frozen frame, as a canvas the size of the frame (alpha = body).
async function segmentBody(frozen) {
  if (!segmenter) return null;
  try {
    const r = await segmenter.detect(frozen);
    const prob = r && r.data;                       // per-pixel person probability, 0..255
    if (!prob || prob.length !== frozen.width * frozen.height) return null;
    const c = document.createElement('canvas');
    c.width = frozen.width; c.height = frozen.height;
    const x = c.getContext('2d');
    const d = x.createImageData(c.width, c.height), p = d.data;
    let on = 0;
    for (let k = 0, i = 0; k < prob.length; k++, i += 4) {
      p[i] = p[i + 1] = p[i + 2] = 255; p[i + 3] = prob[k];
      if (prob[k] > 128) on++;
    }
    x.putImageData(d, 0, 0);
    const frac = on / (c.width * c.height);
    return frac > 0.01 && frac < 0.8 ? c : null;   // nothing found, or the whole frame: fall back
  } catch (e) { console.warn('segmentation failed', e); return null; }
}

// Fallback silhouette: soft capsules along the skeleton.
function capsuleSilhouette(g, w, h, scale = 1) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d');
  x.strokeStyle = x.fillStyle = '#fff'; x.lineCap = 'round';
  const sw = bodyUnit(g, w, h);
  const widths = { torso: sw * 1.05, head: sw * 0.55, upperArmL: sw * 0.28, upperArmR: sw * 0.28, foreArmL: sw * 0.22, foreArmR: sw * 0.22,
                   thighL: sw * 0.42, thighR: sw * 0.42, shinL: sw * 0.3, shinR: sw * 0.3 };
  for (const [name, s] of Object.entries(g.seg)) {
    x.lineWidth = (widths[name] || sw * 0.3) * scale;
    x.beginPath(); x.moveTo(s.A.x, s.A.y); x.lineTo(s.B.x, s.B.y); x.stroke();
  }
  return c;
}

// ---------- layers ----------

function blurred(src, px, w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.filter = `blur(${Math.max(0.1, px)}px)`;
  x.drawImage(src, 0, 0);
  return x.getImageData(0, 0, w, h).data;
}

// Joints where two segments meet get a soft, slightly lumpy extra density, as if the
// parts had grown into each other.
const JOINTS = [
  ['left_shoulder', 0.55], ['right_shoulder', 0.55], ['left_elbow', 0.38], ['right_elbow', 0.38],
  ['left_hip', 0.55], ['right_hip', 0.55], ['left_knee', 0.4], ['right_knee', 0.4],
];
function drawCalluses(ctx, g, unit) {
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const blob = (x, y, r, a) => {
    const gr = ctx.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `rgba(255,255,255,${a})`); gr.addColorStop(0.55, `rgba(255,255,255,${a * 0.45})`); gr.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.fill();
  };
  const neck = g.k.left_shoulder && g.k.right_shoulder ? p5.Vector.lerp(g.k.left_shoulder, g.k.right_shoulder, 0.5) : null;
  const list = JOINTS.map(([n, s]) => g.k[n] && [g.k[n], s]).filter(Boolean);
  if (neck) list.push([neck, 0.5]);
  for (const [p, s] of list) {
    const r = unit * s;
    blob(p.x, p.y, r, 0.16);
    for (let i = 0; i < 3; i++) blob(p.x + random(-0.35, 0.35) * r, p.y + random(-0.35, 0.35) * r, r * random(0.3, 0.55), random(0.08, 0.16));
  }
  ctx.restore();
}

// ---------- develop ----------

// bones: canvas of bone density (additive, already includes calluses)
// flesh: muscle thickness per pixel (0..1) from muscleField, or null
function developFilm(bones, flesh, g, w, h, lumps) {
  const unit = bodyUnit(g, w, h);

  const boneD = bones.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const scat = blurred(bones, unit * 0.06, w, h);
  const boneBlur = blurred(bones, 2.5, w, h);          // for the unsharp mask
  const lump = lumps ? lumps.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data : null;
  const mottle = mottleField(w, h, unit);

  // low-frequency exposure field: a tilted gradient plus two soft hot spots
  const ang = random(TWO_PI), cx = random(0.35, 0.65) * w, cy = random(0.3, 0.6) * h;
  const ux = Math.cos(ang), uy = Math.sin(ang);
  const R2 = (Math.max(w, h) * 0.75) ** 2;

  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ox = out.getContext('2d');
  const img = ox.createImageData(w, h), o = img.data;

  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      const k = i >> 2;
      let D = FILM.base;
      if (flesh) {
        // muscle: bellies thick in the middle, thin over the joints, fibres along each segment
        const f = flesh[k];
        D += FILM.flesh * f * (0.85 + 0.3 * mottle[k]);
        // joints: a little lumpy extra density where there is tissue to carry it
        if (lump) D += FILM.lumps * lump[i] * lump[i + 3] / 65025 * Math.min(1, f * 3);
      }
      // bone: unsharp-masked so ribs and spines stay crisp on top of the flesh
      // (getImageData is un-premultiplied: density = colour x alpha)
      const b0 = boneD[i] * boneD[i + 3] / 65025, bb = boneBlur[i] * boneBlur[i + 3] / 65025;
      const b = Math.max(0, b0 + FILM.sharpen * (b0 - bb));
      D += FILM.bone * b + FILM.scatter * scat[i] * scat[i + 3] / 65025;

      // uneven exposure + vignette
      const lin = ((x / w - 0.5) * ux + (y / h - 0.5) * uy) * 2;
      const dx = x - cx, dy = y - cy;
      const vig = 1 - 0.45 * Math.min(1, (dx * dx + dy * dy) / R2);
      D *= (1 + FILM.unevenness * lin) * vig;

      let v = 1 - Math.exp(-FILM.develop * D);
      v += (Math.random() + Math.random() - 1) * FILM.grain * (0.6 + v);
      v = Math.min(1, Math.max(0, v)) * 255;
      o[i] = v * 0.94; o[i + 1] = v * 0.975; o[i + 2] = v; o[i + 3] = 255;
    }
  }
  ox.putImageData(img, 0, 0);
  // a whisper of halation: the brightest parts bleed light into the film
  ox.globalCompositeOperation = 'screen';
  ox.globalAlpha = 0.06;
  ox.filter = `blur(${Math.round(unit * 0.08)}px)`;
  ox.drawImage(out, 0, 0);
  ox.filter = 'none'; ox.globalAlpha = 1; ox.globalCompositeOperation = 'source-over';
  return out;
}

// Organic low-frequency variation (0..1): a few octaves of smoothed random noise.
function mottleField(w, h, unit) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#808080'; x.fillRect(0, 0, w, h);
  for (const [cell, a] of [[unit * 0.35, 0.6], [unit * 0.12, 0.35], [unit * 0.05, 0.2]]) {
    const gw = Math.max(2, Math.ceil(w / cell)), gh = Math.max(2, Math.ceil(h / cell));
    const n = document.createElement('canvas'); n.width = gw; n.height = gh;
    const nx = n.getContext('2d'), d = nx.createImageData(gw, gh);
    for (let i = 0; i < d.data.length; i += 4) { const v = Math.random() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
    nx.putImageData(d, 0, 0);
    x.globalAlpha = a; x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.filter = `blur(${Math.max(1, cell * 0.35)}px)`;
    x.drawImage(n, 0, 0, w, h);
  }
  const d = x.getImageData(0, 0, w, h).data, out = new Float32Array(w * h);
  for (let i = 0, k = 0; k < out.length; i += 4, k++) out[k] = d[i] / 255;
  return out;
}

// Keep only the segmented pixels near the skeleton: drops shadows on the wall and stray objects.
function limitToBody(sil, g, w, h) {
  const zone = capsuleSilhouette(g, w, h, 1.15);   // close to the skeleton: baggy clothes don't become flesh
  const z = zone.getContext('2d');
  z.filter = `blur(${Math.round(bodyUnit(g, w, h) * 0.12)}px)`;
  z.drawImage(zone, 0, 0); z.filter = 'none';
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const o = out.getContext('2d');
  o.drawImage(sil, 0, 0);
  o.globalCompositeOperation = 'destination-in';
  o.drawImage(zone, 0, 0);
  return out;
}

// Flesh thickness from the silhouette: distance to the edge (two-pass chamfer), shaped like a
// round limb's cross-section, sqrt(t(2-t)), then smoothed so the medial ridges don't show.
function thicknessMap(mask, w, h, depth) {
  const INF = 1e9, d = new Float32Array(w * h);
  for (let k = 0; k < d.length; k++) d[k] = mask[k] > 0.5 ? INF : 0;
  const a = 1, b = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x; if (!d[k]) continue;
    let v = d[k];
    if (x > 0) v = Math.min(v, d[k - 1] + a);
    if (y > 0) { v = Math.min(v, d[k - w] + a); if (x > 0) v = Math.min(v, d[k - w - 1] + b); if (x < w - 1) v = Math.min(v, d[k - w + 1] + b); }
    if (x === 0 || y === 0 || x === w - 1) v = Math.min(v, 1);
    d[k] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const k = y * w + x; if (!d[k]) continue;
    let v = d[k];
    if (x < w - 1) v = Math.min(v, d[k + 1] + a);
    if (y < h - 1) { v = Math.min(v, d[k + w] + a); if (x < w - 1) v = Math.min(v, d[k + w + 1] + b); if (x > 0) v = Math.min(v, d[k + w - 1] + b); }
    d[k] = v;
  }
  // shape + smooth through a canvas blur
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const cx = c.getContext('2d', { willReadFrequently: true }), im = cx.createImageData(w, h);
  for (let k = 0; k < d.length; k++) {
    const t = Math.min(1, d[k] / depth), th = Math.sqrt(t * (2 - t)) * mask[k];
    im.data[k * 4] = im.data[k * 4 + 1] = im.data[k * 4 + 2] = 255; im.data[k * 4 + 3] = th * 255;
  }
  cx.putImageData(im, 0, 0);
  const sm = blurred(c, Math.max(1, depth * 0.08), w, h), out = new Float32Array(w * h);
  for (let k = 0; k < out.length; k++) out[k] = sm[k * 4 + 3] / 255;
  return out;
}

// ---------- anatomical soft tissue ----------

// Muscle bellies along each segment of the skeleton. For segment A->B at position s (0..1)
// the half-width follows a belly profile (wide in the middle, narrow at the joints); across
// the width the thickness is a round cross-section; fibres run along the segment.
// hw = belly half-width, j0/j1 = half-width left over at each joint (x hw), bias = where the belly peaks.
const MUSCLES = {
  upperArm: { hw: 0.17, j0: 0.55, j1: 0.4, bias: 0.42 },   // deltoid / biceps, bulk toward the shoulder
  foreArm:  { hw: 0.13, j0: 0.55, j1: 0.3, bias: 0.3 },    // forearm flexors, bulk near the elbow
  thigh:    { hw: 0.26, j0: 0.75, j1: 0.4, bias: 0.38 },   // quadriceps
  shin:     { hw: 0.17, j0: 0.5,  j1: 0.25, bias: 0.3 },   // calf, bulk high
  tail:     { hw: 0.3,  j0: 0.9,  j1: 0.1, bias: 0.15 },   // fused legs taper to the fin
};

function muscleField(g, w, h, mermaid) {
  const unit = bodyUnit(g, w, h);
  const out = new Float32Array(w * h);
  // 1-D fibre noise, smoothed: indexed across the muscle so stripes run along it
  const N = 512, fib = new Float32Array(N);
  for (let i = 0; i < N; i++) fib[i] = Math.random();
  for (let r = 0; r < 1; r++) for (let i = 0; i < N; i++) fib[i] = (fib[i] + fib[(i + 1) % N] + fib[(i + N - 1) % N]) / 3;
  const lo = Math.min(...fib), hi = Math.max(...fib);
  for (let i = 0; i < N; i++) fib[i] = (fib[i] - lo) / (hi - lo);

  const belly = (A, B, hw, j0, j1, bias, ext = 0.08, fibre = 1, gain = 1, profile = null) => {
    const dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy);
    if (L < 2) return;
    const ux = dx / L, uy = dy / L;
    const pad = hw + 4;
    const x0 = Math.max(0, Math.floor(Math.min(A.x, B.x) - pad - ext * L)), x1 = Math.min(w - 1, Math.ceil(Math.max(A.x, B.x) + pad + ext * L));
    const y0 = Math.max(0, Math.floor(Math.min(A.y, B.y) - pad - ext * L)), y1 = Math.min(h - 1, Math.ceil(Math.max(A.y, B.y) + pad + ext * L));
    const off = Math.random() * N, twist = (Math.random() - 0.5) * 6;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x - A.x, py = y - A.y;
      const s = (px * ux + py * uy) / L;                 // along the segment
      if (s < -ext || s > 1 + ext) continue;
      const d = px * -uy + py * ux;                       // across
      // belly profile: joint width at the ends, full width at 'bias'
      const sc = Math.min(1, Math.max(0, s));
      const t = sc < bias ? sc / bias : (1 - sc) / (1 - bias);
      const prof = profile ? profile(sc) : (sc < bias ? j0 : j1) + (1 - (sc < bias ? j0 : j1)) * Math.sin(t * Math.PI / 2);
      const endFade = s < 0 ? 1 + s / ext : s > 1 ? 1 - (s - 1) / ext : 1;
      const r = hw * prof;
      const q = d / r;
      if (q <= -1 || q >= 1) continue;
      let th = Math.sqrt(1 - q * q) * Math.min(1, prof) * endFade * gain;   // round cross-section, thicker in the belly
      // fibres along the segment: strands indexed across the width, slightly twisted along it
      // about one strand every 5 px, however wide the muscle is
      const fi = ((q * 0.5 + 0.5) * Math.max(4, 2 * r / 4) + s * twist + off) % N;
      th *= 1 - 0.75 * fibre * fib[fi | 0] ** 1.6;      // sharp dark gaps between strands
      const k = y * w + x;
      out[k] = out[k] + th - out[k] * th * 0.5;           // overlapping masses add, but soften
    }
  };

  const S = g.seg;
  for (const [name, piece] of SEGMENTS) {
    const seg = S[name];
    if (!seg || piece === 'torso' || piece === 'head') continue;
    if (mermaid && (piece === 'thigh' || piece === 'shin')) continue;
    const m = MUSCLES[piece];
    belly(seg.A, seg.B, m.hw * unit, m.j0, m.j1, m.bias);
  }
  if (mermaid && g.tail) { const m = MUSCLES.tail; belly(g.tail.A, g.tail.B, m.hw * unit, m.j0, m.j1, m.bias); }

  const k = g.k;
  if (S.torso) {
    const T = S.torso, sh = k.left_shoulder && k.right_shoulder ? p5.Vector.lerp(k.left_shoulder, k.right_shoulder, 0.5) : T.A;
    const hp = k.left_hip && k.right_hip ? p5.Vector.lerp(k.left_hip, k.right_hip, 0.5) : T.B;
    // trunk: shoulders wide, waist narrow, hips flaring (a smooth profile along the spine)
    const knots = [[0, 0.45], [0.12, 1], [0.35, 0.92], [0.62, 0.7], [0.85, 0.86], [1, 0.55]];
    const trunk = sc => {
      for (let i = 1; i < knots.length; i++) if (sc <= knots[i][0]) {
        const [s0, v0] = knots[i - 1], [s1, v1] = knots[i], u = (sc - s0) / (s1 - s0);
        return v0 + (v1 - v0) * (1 - Math.cos(u * Math.PI)) / 2;
      }
      return knots[knots.length - 1][1];
    };
    belly(T.A, T.B, unit * 0.5, 0, 0, 0.5, 0.03, 0.35, 0.55, trunk);
    // the long muscles either side of the spine, running its length
    const ax = hp.x - sh.x, ay = hp.y - sh.y, al = Math.hypot(ax, ay) || 1, nx = -ay / al * unit * 0.1, ny = ax / al * unit * 0.1;
    for (const sgn of [-1, 1]) belly({ x: sh.x + nx * sgn, y: sh.y + ny * sgn }, { x: hp.x + nx * sgn, y: hp.y + ny * sgn }, unit * 0.09, 0.5, 0.4, 0.55, 0.05, 1, 0.7);
    // fan muscles that show the trunk's direction: chest (sternum -> shoulder) and the
    // broad back muscle (armpit -> lower spine), running diagonally
    const sternum = p5.Vector.lerp(sh, hp, 0.18), lowBack = p5.Vector.lerp(sh, hp, 0.82);
    for (const side of ['left', 'right']) {
      const s0 = k[side + '_shoulder'];
      if (!s0) continue;
      belly(sternum, p5.Vector.lerp(sternum, s0, 1.05), unit * 0.17, 0.7, 0.45, 0.4, 0.05, 1, 0.75);
      const armpit = p5.Vector.lerp(s0, p5.Vector.lerp(sh, hp, 0.2), 0.15);
      belly(armpit, p5.Vector.lerp(lowBack, armpit, 0.12), unit * 0.15, 0.7, 0.3, 0.3, 0.05, 1, 0.7);
    }
    // shoulder caps (deltoid / trapezius) bridging torso to arms
    for (const side of ['left', 'right']) {
      const s0 = k[side + '_shoulder'], e = k[side + '_elbow'];
      if (s0 && e) belly(p5.Vector.lerp(s0, sh, 0.45), p5.Vector.lerp(s0, e, 0.3), unit * 0.13, 0.5, 0.4, 0.5, 0.1);
    }
    // hip / glute mass bridging torso to thighs
    if (!mermaid) for (const side of ['left', 'right']) {
      const hh = k[side + '_hip'], kn = k[side + '_knee'];
      if (hh && kn) belly(p5.Vector.lerp(hh, hp, 0.4), p5.Vector.lerp(hh, kn, 0.25), unit * 0.2, 0.6, 0.6, 0.5, 0.08);
    }
  }
  if (S.head) {
    const H = S.head;
    // neck from the base of the skull to the shoulders, then a thin layer over the skull
    if (S.torso) belly(p5.Vector.lerp(H.A, H.B, 0.75), S.torso.A, unit * 0.13, 0.8, 0.9, 0.5, 0.15);
    belly(H.A, H.B, H.halfW * 0.95, 0.6, 0.7, 0.5, 0.05, 0.2);
  }
  // soften, so the separate masses melt into one body without losing their shapes
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const cx = c.getContext('2d', { willReadFrequently: true }), im = cx.createImageData(w, h);
  // overlapping masses roll off softly instead of clipping into flat plateaus
  for (let i = 0; i < out.length; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = 255; im.data[i * 4 + 3] = (1 - Math.exp(-1.3 * out[i])) * 255; }
  cx.putImageData(im, 0, 0);
  const sm = blurred(c, 0.8, w, h);
  for (let i = 0; i < out.length; i++) out[i] = sm[i * 4 + 3] / 255;
  return out;
}
