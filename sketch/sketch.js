// X-ray Chimera — exposure version
// The body is shown as it is. At random moments a "shutter" fires: the frame freezes,
// one X-ray is composed from that single pose (random animal bone per segment),
// held for about a second on pure black, then gone.

// Keys 1 / 2 switch between these.
const VIDEOS = [
  '../media/pexels-31794243-dance-720p.mp4',          // 1: man facing camera
  '../media/pexels-7815786-contemporary-720p.mp4',    // 2: contemporary, black on white
];
const VIDEO_PATH = VIDEOS[1];

// Which way each X-ray was taken. At shutter time the body's orientation is measured
// and X-rays shot from the same side are favoured (front body -> front X-rays, profile -> lateral).
const VIEW = { human: 'front', bird: 'front', frog: 'front', monkey: 'side', fish: 'side', snake: 'any' };
const MIN_CONFIDENCE = 0.35;  // average keypoint confidence needed to take a shot
const SPECIES_KEYS = ['human', 'monkey', 'bird', 'fish', 'snake', 'frog'];
const LIMB_OVERLAP = 0.2;   // extra length at both ends of limb bones so neighbours touch

// Exposure = a short stutter, never long enough to inspect the (mismatched) bones.
// Each step: [what to show, ms]. 'flash' white · 'bones' X-ray on black · 'live' the body · 'black' nothing
const SEQUENCE = [
  ['flash', 60],
  ['bones', 140],
  ['live', 70],
  ['bones', 120],
  ['black', 40],
  ['bones', 90],
];
const T = {
  after: 180,               // afterimage fading over the live body
  gapMin: 2500, gapMax: 7000,
};
const SEQ_TOTAL = SEQUENCE.reduce((a, s) => a + s[1], 0);

let bodyPose, video, usingWebcam = false;
const masks = {};           // species -> canvas: white bone with alpha, black removed
let exposure = null;        // canvas holding the composed X-ray of the current shot
let shot = null;            // { start, picks, flickers[] }
let nextShotAt = 0;
let busy = false;
let freq = 1;               // shutter frequency multiplier
let hud = true, atlas = false, debugPose = null;
let recorder = null, chunks = [];

// Hooks so render.js can drive time frame-by-frame for offline video export.
const RENDER = typeof window.RENDER_MODE !== 'undefined';
let clock = () => millis();
const playVideo = () => { if (!RENDER && !usingWebcam) video.loop(); };
const pauseVideo = () => { if (!RENDER && !usingWebcam) video.pause(); };

function preload() {
  bodyPose = ml5.bodyPose('MoveNet', { modelType: 'SINGLEPOSE_THUNDER' });
  for (const sp of SPECIES_KEYS) SPECIES[sp].raw = loadImage(SPECIES[sp].src);
  loadSegmenter();
}

function setup() {
  createCanvas(windowWidth, windowHeight);
  pixelDensity(1);
  for (const sp of SPECIES_KEYS) masks[sp] = buildMask(sp);
  loadVideoSource(VIDEO_PATH);
  textFont('ui-monospace, Menlo, monospace');
  scheduleNext(1500);
}

// ---------- sources ----------

function loadVideoSource(path) {
  if (video) video.remove();
  usingWebcam = false;
  video = createVideo(path, () => {
    video.elt.muted = true; video.volume(0); if (RENDER) video.pause(); else video.loop();
    video.size(video.elt.videoWidth, video.elt.videoHeight);
    video.hide();
  });
}

function startWebcam() {
  if (video) video.remove();
  usingWebcam = true;
  video = createCapture(VIDEO, () => { video.size(video.elt.videoWidth || 640, video.elt.videoHeight || 480); video.hide(); });
}

// ---------- bone masks ----------

// grayscale + levels, then luminance -> alpha, so only bone survives (no rectangles, no film base)
function buildMask(sp) {
  const s = SPECIES[sp], img = s.raw;
  s.w = img.width; s.h = img.height;
  const c = document.createElement('canvas');
  c.width = s.w; c.height = s.h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.filter = s.levels || (s.invert ? 'grayscale(1) invert(1) contrast(1.6) brightness(0.9)' : 'grayscale(1) contrast(1.25)');
  g.drawImage(img.canvas || img.elt, 0, 0);
  g.filter = 'none';
  // local background: a heavy blur of the same image. Bone = brighter than its surroundings,
  // so uneven film base, stains and soft tissue (which make visible boxes) are subtracted away.
  const bg = document.createElement('canvas');
  bg.width = s.w; bg.height = s.h;
  const bgx = bg.getContext('2d', { willReadFrequently: true });
  bgx.filter = `blur(${Math.round(Math.max(s.w, s.h) * 0.025)}px)`;
  bgx.drawImage(c, 0, 0);
  const bd = bgx.getImageData(0, 0, s.w, s.h).data;
  const d = g.getImageData(0, 0, s.w, s.h), px = d.data;
  const [lo] = MASK[sp] || [0.35, 0.75];
  const ss = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
  for (let i = 0; i < px.length; i += 4) {
    const l = px[i] / 255, lb = bd[i] / 255;
    // keep the bone's own density (cortex brighter than marrow), compressed into the grey
    // range: this is film density, summed later, so overlaps get whiter, single bone stays grey
    const a = ss(0.004, 0.1, l - lb) * ss(lo * 0.45, lo, l);
    const v = 255 * 0.6 * (0.08 + 0.92 * Math.pow(l, 1.15));
    px[i] = px[i + 1] = px[i + 2] = v;
    px[i + 3] = a * 255;
  }
  g.putImageData(d, 0, 0);
  return c;
}

// ---------- geometry ----------

function fit(w, h) {
  const s = Math.min(width / w, height / h);
  return { s, ox: (width - w * s) / 2, oy: (height - h * s) / 2 };
}

function bodyGeometry(pose, vw, vh) {
  const { s, ox, oy } = fit(vw, vh);
  const k = {};
  for (const p of pose.keypoints) if ((p.confidence ?? 0) > 0.2) k[p.name] = createVector(ox + p.x * s, oy + p.y * s);
  const ls = k.left_shoulder, rs = k.right_shoulder, lh = k.left_hip, rh = k.right_hip;
  if (!ls || !rs) return null;
  const midSh = p5.Vector.lerp(ls, rs, 0.5);
  const shoulderW = p5.Vector.dist(ls, rs);
  const midHip = lh && rh ? p5.Vector.lerp(lh, rh, 0.5) : null;
  const g = { k, center: midHip ? p5.Vector.lerp(midSh, midHip, 0.5) : midSh.copy().add(0, shoulderW), seg: {} };
  // how "frontal" the body is: shoulder width vs torso length (~0.8 facing camera, ~0.25 in profile)
  g.frontal = midHip ? shoulderW / Math.max(p5.Vector.dist(midSh, midHip), 1) : 0.6;
  const confs = pose.keypoints.map(p => p.confidence ?? 0);
  g.confidence = confs.reduce((a, b) => a + b, 0) / confs.length;

  if (midHip) {
    const down = p5.Vector.sub(midHip, midSh);
    g.seg.torso = { A: p5.Vector.sub(midSh, p5.Vector.mult(down, 0.1)), B: p5.Vector.add(midHip, p5.Vector.mult(down, 0.14)), halfW: shoulderW * 0.62 };
  }
  if (k.nose) {
    const e = k.left_ear && k.right_ear ? Math.max(p5.Vector.dist(k.left_ear, k.right_ear), shoulderW * 0.3) : shoulderW * 0.38;
    const u = p5.Vector.sub(k.nose, midSh).normalize();
    g.seg.head = { A: p5.Vector.add(k.nose, p5.Vector.mult(u, 0.9 * e)), B: p5.Vector.sub(k.nose, p5.Vector.mult(u, 0.65 * e)), halfW: 0.62 * e };
  }
  for (const [name, , from, to] of SEGMENTS) if (from && k[from] && k[to]) g.seg[name] = { A: k[from], B: k[to] };

  // legs together (ankles and knees close) -> the two legs can become one fish tail
  const la = k.left_ankle, ra = k.right_ankle, lk = k.left_knee, rk = k.right_knee;
  if (midHip && la && ra && lk && rk) {
    g.legsTogether = p5.Vector.dist(la, ra) < shoulderW * 0.55 && p5.Vector.dist(lk, rk) < shoulderW * 0.75;
    if (g.legsTogether) g.tail = { A: midHip, B: p5.Vector.lerp(la, ra, 0.5), halfW: shoulderW * 0.42 };
  }
  return g;
}

// ---------- the shot ----------

function scheduleNext(delay) {
  nextShotAt = clock() + (delay ?? random(T.gapMin, T.gapMax) / freq);
}

function pickSpecies(piece, frontal) {
  const pool = SPECIES_KEYS.filter(sp => SPECIES[sp].pieces[piece]);
  const side = frontal < 0.45, front = frontal > 0.6;
  const w = sp => SHOT_WEIGHTS[sp] *
    (VIEW[sp] === 'front' ? (front ? 3 : side ? 0.25 : 1) :
     VIEW[sp] === 'side'  ? (side ? 3 : front ? 0.4 : 1) : 1);
  const total = pool.reduce((a, sp) => a + w(sp), 0);
  let r = random(total);
  for (const sp of pool) { r -= w(sp); if (r <= 0) return sp; }
  return pool[0];
}

async function fireShutter() {
  if (busy || !video || !video.width) return;
  busy = true;
  // freeze this exact frame
  const vw = video.width, vh = video.height;
  const frozen = document.createElement('canvas');
  frozen.width = vw; frozen.height = vh;
  frozen.getContext('2d').drawImage(video.elt, 0, 0, vw, vh);
  pauseVideo();

  const poses = await bodyPose.detect(frozen);
  const g = poses.length ? bodyGeometry(poses[0], vw, vh) : null;
  // only expose when the body is clearly readable: every segment found and confident.
  // Otherwise wait a moment and try again, so big blurred movements are skipped.
  if (!g || Object.keys(g.seg).length < SEGMENTS.length || g.confidence < MIN_CONFIDENCE) {
    playVideo();
    busy = false; scheduleNext(400); return;
  }
  debugPose = g;
  // body silhouette for the soft-tissue layer (segmentation, or capsules if that fails)
  let sil = null;
  const seg = await segmentBody(frozen);
  if (seg) {
    const { s, ox, oy } = fit(vw, vh);
    sil = document.createElement('canvas'); sil.width = width; sil.height = height;
    sil.getContext('2d').drawImage(seg, ox, oy, vw * s, vh * s);
    sil = limitToBody(sil, g, width, height);
  } else sil = capsuleSilhouette(g, width, height);
  const picks = {};
  exposure = composeExposure(g, picks, sil);
  shot = { start: clock(), picks, frozen, vw, vh };
}

function composeExposure(g, picks, sil) {
  const exp = document.createElement('canvas');
  exp.width = width; exp.height = height;
  const ex = exp.getContext('2d');
  const tmp = document.createElement('canvas');
  tmp.width = width; tmp.height = height;
  const tx = tmp.getContext('2d');

  const stamp = (sp, piece, seg) => {
    tx.clearRect(0, 0, width, height);
    drawBone(tx, sp, piece, seg, g);
    ex.globalCompositeOperation = 'lighter';     // overlapping bones read denser, like film
    ex.drawImage(tmp, 0, 0);
  };

  // legs together: usually they fuse into a single fish tail instead of two legs
  const mermaid = g.tail && random() < 0.7;
  if (mermaid) { picks.tail = 'fish'; stamp('fish', 'tail', g.tail); }

  for (const [name, piece] of SEGMENTS) {
    const seg = g.seg[name];
    if (!seg) continue;
    if (mermaid && (piece === 'thigh' || piece === 'shin')) continue;
    const sp = pickSpecies(piece, g.frontal);
    picks[name] = sp;
    stamp(sp, piece, seg);
  }
  // joints: extra lumpy density where two borrowed parts meet, so they read as grown together
  const lumps = document.createElement('canvas');
  lumps.width = width; lumps.height = height;
  drawCalluses(lumps.getContext('2d'), g, bodyUnit(g, width, height));
  return developFilm(exp, sil, g, width, height, lumps);
}

// Map strip p->q of an X-ray mask onto body segment A->B, with feathered ends and sides.
function drawBone(ctx, sp, piece, seg, g) {
  const s = SPECIES[sp], pc = s.pieces[piece], img = masks[sp];
  const Px = pc.p[0] / 100 * s.w, Py = pc.p[1] / 100 * s.h;
  const Qx = pc.q[0] / 100 * s.w, Qy = pc.q[1] / 100 * s.h;
  const L = Math.hypot(Qx - Px, Qy - Py);
  const srcAng = Math.atan2(Qy - Py, Qx - Px);
  const bv = p5.Vector.sub(seg.B, seg.A), bodyLen = bv.mag();
  if (bodyLen < 2) return;
  const kx = bodyLen / L;
  const ky = seg.halfW ? seg.halfW / (pc.hw * L) : kx;

  const cx = s.center[0] / 100 * s.w, cy = s.center[1] / 100 * s.h;
  const srcSide = Math.sign((Qx - Px) * (cy - Py) - (Qy - Py) * (cx - Px)) || 1;
  const bodySide = Math.sign(bv.x * (g.center.y - seg.A.y) - bv.y * (g.center.x - seg.A.x)) || 1;
  const limb = piece !== 'torso' && piece !== 'head';
  const flip = limb ? srcSide * bodySide : 1;

  const e0 = (pc.ext0 || 0) + (limb ? LIMB_OVERLAP : 0), e1 = (pc.ext1 || 0) + (limb ? LIMB_OVERLAP : 0);
  const x0 = -e0 * L, x1 = (1 + e1) * L, h = pc.hw * L;

  ctx.save();
  ctx.translate(seg.A.x, seg.A.y);
  ctx.rotate(bv.heading());
  ctx.scale(kx, ky * flip);
  ctx.save();
  ctx.beginPath(); ctx.rect(x0, -h, x1 - x0, 2 * h); ctx.clip();
  ctx.rotate(-srcAng); ctx.translate(-Px, -Py);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
  // feather: fade the strip's ends and sides so no edge is ever visible
  ctx.globalCompositeOperation = 'destination-in';
  const gx = ctx.createLinearGradient(x0, 0, x1, 0);
  gx.addColorStop(0, 'rgba(0,0,0,0)'); gx.addColorStop(0.22, '#000'); gx.addColorStop(0.78, '#000'); gx.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gx; ctx.fillRect(x0, -h, x1 - x0, 2 * h);
  const gy = ctx.createLinearGradient(0, -h, 0, h);
  gy.addColorStop(0, 'rgba(0,0,0,0)'); gy.addColorStop(0.25, '#000'); gy.addColorStop(0.75, '#000'); gy.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gy; ctx.fillRect(x0, -h, x1 - x0, 2 * h);
  ctx.restore();
}

// ---------- drawing ----------

function draw() {
  background(0);
  if (atlas) { drawAtlas(); drawHud(); return; }
  if (!video || !video.width) { drawHud('loading…'); return; }

  if (!shot && !busy && clock() > nextShotAt) fireShutter();

  const ctx = drawingContext;
  const live = () => { const { s, ox, oy } = fit(video.width, video.height); ctx.drawImage(video.elt, ox, oy, video.width * s, video.height * s); };

  if (!shot) { live(); drawHud(); return; }

  const t = clock() - shot.start;
  const frozenLive = () => { const { s, ox, oy } = fit(shot.vw, shot.vh); ctx.drawImage(shot.frozen, ox, oy, shot.vw * s, shot.vh * s); };
  if (t < SEQ_TOTAL) {
    let acc = 0, step = SEQUENCE[0][0];
    for (const [what, ms] of SEQUENCE) { if (t < acc + ms) { step = what; break; } acc += ms; }
    if (step === 'flash') background(255);
    else if (step === 'bones') drawExposure(1);
    else if (step === 'live') frozenLive();
    // 'black' -> nothing
  } else if (t < SEQ_TOTAL + T.after) {
    if (video.elt.paused) playVideo();
    live();
    drawExposure(1 - (t - SEQ_TOTAL) / T.after);
  } else {
    shot = null; busy = false; scheduleNext();
    live();
  }
  drawHud();
}

function drawExposure(alpha) {
  const ctx = drawingContext;
  ctx.save();
  ctx.globalAlpha = alpha;
  // full exposure replaces the frame; the fading afterimage is screened over the live body
  ctx.globalCompositeOperation = alpha >= 1 ? 'source-over' : 'screen';
  ctx.drawImage(exposure, 0, 0);
  ctx.restore();
}

function drawAtlas() {
  const cols = 3, rows = Math.ceil(SPECIES_KEYS.length / cols), cw = width / cols, ch = height / rows;
  SPECIES_KEYS.forEach((sp, i) => {
    const s = SPECIES[sp], sc = Math.min((cw - 20) / s.w, (ch - 40) / s.h);
    const x0 = (i % cols) * cw + (cw - s.w * sc) / 2, y0 = Math.floor(i / cols) * ch + 26;
    drawingContext.drawImage(masks[sp], x0, y0, s.w * sc, s.h * sc);
    noStroke(); fill(200); textSize(13); text(`${sp}  mask ${MASK[sp]}`, (i % cols) * cw + 10, Math.floor(i / cols) * ch + 18);
  });
}

function drawHud(msg) {
  if (!hud && !msg) return;
  noStroke(); fill(120); textSize(11);
  const left = shot ? 'EXPOSURE ' + Object.values(shot.picks).join(' ') : `next shot in ${Math.max(0, (nextShotAt - clock()) / 1000).toFixed(1)}s`;
  const lines = msg ? [msg] : [
    `${left}   freq ×${freq.toFixed(1)}${recorder ? '   ● REC' : ''}`,
    '1 / 2 video · 3 live camera · space shoot now · +/- frequency · p pause video · a masks · drop a video · r record · h hide',
  ];
  lines.forEach((l, i) => text(l, 14, height - 14 - (lines.length - 1 - i) * 15));
}

// ---------- input ----------

function keyPressed() {
  const k = key.toLowerCase();
  if (k === ' ') { if (!shot) fireShutter(); return false; }
  if (k === '1' || k === '2') { shot = null; busy = false; loadVideoSource(VIDEOS[+k - 1]); scheduleNext(1500); return; }
  if (k === '3') { shot = null; busy = false; startWebcam(); scheduleNext(2500); return; }   // real time, laptop camera
  if (k === '+' || k === '=') freq = Math.min(freq * 1.5, 8);
  else if (k === '-') freq = Math.max(freq / 1.5, 0.25);
  else if (k === 'p' && !usingWebcam && !shot) video.elt.paused ? video.loop() : video.pause();
  else if (k === 'a') atlas = !atlas;
  else if (k === 'h') hud = !hud;
  else if (k === 'w') startWebcam();
  else if (k === 'r') toggleRecord();
  if (k === '+' || k === '=' || k === '-') scheduleNext();
}

function toggleRecord() {
  if (recorder) { recorder.stop(); return; }
  chunks = [];
  recorder = new MediaRecorder(document.querySelector('canvas').captureStream(30), { mimeType: 'video/webm' });
  recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
  recorder.onstop = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
    a.download = `xray-chimera-${Date.now()}.webm`; a.click();
    recorder = null;
  };
  recorder.start();
}

function windowResized() { resizeCanvas(windowWidth, windowHeight); }

window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith('video')) loadVideoSource(URL.createObjectURL(f));
});
