// Bone rig: for each species, which part of which X-ray image maps onto which body segment.
// All points are PERCENT of the source image [x, y].
//   p  = proximal joint in the X-ray (e.g. shoulder)   -> mapped onto the body's proximal joint
//   q  = distal joint in the X-ray (e.g. elbow)        -> mapped onto the body's distal joint
//   hw = half-width of the cut strip, as a fraction of |pq| (in source pixels)
//   ext0 / ext1 = extend the strip past p / past q, as a fraction of |pq| (to include hands, feet, overlap)
// center = a point inside the animal's body, used to mirror limbs correctly for left / right.
// levels = optional CSS filter overriding the default processing.
// invert = true for X-rays with light background + dark bones (old photo prints), so all look like white bone on black.

const REF = '../references/';

const SPECIES = {
  human: {
    src: REF + 'full_body/human/Normal_full_body_radiograph_of_a_child.jpg',
    invert: false,
    center: [58, 35],
    pieces: {
      head:     { p: [57.5, 3.5], q: [57.5, 19.5], hw: 0.62 },
      torso:    { p: [58, 20],  q: [58, 50],  hw: 0.42 },
      upperArm: { p: [40, 22],  q: [22, 31],  hw: 0.32, ext0: 0.08 },
      foreArm:  { p: [22, 31],  q: [36, 42],  hw: 0.28, ext1: 0.55 },
      thigh:    { p: [47, 51],  q: [50, 69],  hw: 0.28, ext0: 0.05 },
      shin:     { p: [50, 69],  q: [53, 88],  hw: 0.26, ext1: 0.45 },
    },
  },

  monkey: { // baboon, lateral X-ray, white bone on black
    src: REF + 'full_body/monkey/X-Ray_Scan_van_een_baviaan.jpg',
    invert: false,
    center: [25, 60],
    pieces: {
      head:     { p: [33, 4],  q: [45, 35], hw: 0.62 },
      torso:    { p: [15, 30], q: [20, 92], hw: 0.33 },
      upperArm: { p: [31, 35], q: [36, 72], hw: 0.18, ext0: 0.05 },
      foreArm:  { p: [36, 72], q: [45, 96], hw: 0.22, ext1: 0.1 },
      thigh:    { p: [77, 46], q: [66, 60], hw: 0.3, ext0: 0.15 },
      shin:     { p: [66, 60], q: [84, 98], hw: 0.17, ext1: 0.04 },
    },
  },

  bird: { // 1896 frontal, wings open
    src: REF + 'full_body/bird/1896_x-rays_of_Physikalischer_Verein_bird.jpg',
    invert: true,
    center: [47, 45],
    pieces: {
      head:     { p: [46, 1.5], q: [44, 12], hw: 1.15 },
      torso:    { p: [47, 12], q: [47, 68], hw: 0.3 },
      upperArm: { p: [40, 33], q: [29, 42], hw: 0.3, ext0: 0.1 },
      foreArm:  { p: [29, 42], q: [22, 27], hw: 0.3, ext1: 0.9 },
      thigh:    { p: [34, 54], q: [35, 71], hw: 0.28 },
      shin:     { p: [35, 71], q: [31, 92], hw: 0.3, ext1: 0.25 },
    },
  },

  fish: { // piranha, lateral. No limbs: spine for arms/thighs, tail fin for hands/feet.
    src: REF + 'full_body/fish/FMIB_52308_Radiograph_of_Serrasalmo_rhombeus_Linnaeus_I_U_M_No11650_20.jpg',
    invert: true,
    center: [60, 60],
    pieces: {
      head:     { p: [85, 22], q: [85, 82], hw: 0.55 },
      torso:    { p: [78, 42], q: [32, 46], hw: 0.55 },
      upperArm: { p: [62, 43], q: [40, 45], hw: 0.18 },
      // limbs: spine only, never the fin
      foreArm:  { p: [45, 44.5], q: [27, 46.5], hw: 0.2 },
      thigh:    { p: [62, 43], q: [40, 45], hw: 0.18 },
      shin:     { p: [45, 44.5], q: [27, 46.5], hw: 0.2 },
      // only used when both legs are together: hips -> ankles become one tail, fin past the feet
      tail:     { p: [62, 43], q: [26, 46.5], hw: 0.42, ext1: 0.62 },
    },
  },

  snake: { // coiled rainbow snake, vertebrae + ribs everywhere
    src: REF + 'full_body/snake/X-ray_of_a_rainbow_snake_Reeve_060630_National_Museum_of_Health_and_Me.jpg',
    invert: true,
    levels: 'grayscale(1) invert(1) brightness(0.85) contrast(2.2)',
    center: [50, 50],
    pieces: {
      head:     { p: [59, 40], q: [57, 58], hw: 0.55 },
      torso:    { p: [8, 40],  q: [8, 75],  hw: 0.2 },
      upperArm: { p: [35, 5.5], q: [70, 7.5], hw: 0.12 },
      foreArm:  { p: [93, 62], q: [85, 92], hw: 0.18 },
      thigh:    { p: [35, 25], q: [65, 25], hw: 0.15 },
      shin:     { p: [93, 62], q: [85, 92], hw: 0.18 },
    },
  },

  frog: { // only the hind legs are readable in this print
    src: REF + 'full_body/frog/Frog_by_Arthur_Schuster2.jpg',
    invert: true,
    levels: 'grayscale(1) invert(1) blur(2px) brightness(0.62) contrast(3.2)',
    center: [50, 40],
    pieces: {
      thigh:    { p: [44, 52], q: [21, 56], hw: 0.3, ext0: 0.05 },
      shin:     { p: [21, 57], q: [45, 72], hw: 0.25, ext1: 1.0 },
      upperArm: { p: [44, 52], q: [21, 56], hw: 0.3 },
      foreArm:  { p: [21, 57], q: [45, 72], hw: 0.25, ext1: 1.0 },
    },
  },
};

// Which body joints each segment spans (MoveNet keypoint names).
const SEGMENTS = [
  // name,        piece,      from,              to
  ['torso',       'torso',    null,              null],
  ['thighL',      'thigh',    'left_hip',        'left_knee'],
  ['thighR',      'thigh',    'right_hip',       'right_knee'],
  ['shinL',       'shin',     'left_knee',       'left_ankle'],
  ['shinR',       'shin',     'right_knee',      'right_ankle'],
  ['upperArmL',   'upperArm', 'left_shoulder',   'left_elbow'],
  ['upperArmR',   'upperArm', 'right_shoulder',  'right_elbow'],
  ['foreArmL',    'foreArm',  'left_elbow',      'left_wrist'],
  ['foreArmR',    'foreArm',  'right_elbow',     'right_wrist'],
  ['head',        'head',     null,              null],
];

// Bone-only mask: after levels, pixels darker than lo vanish, brighter than hi are solid bone.
// Tune with the atlas view (key a).
const MASK = {
  human:  [0.26, 0.62],
  monkey: [0.30, 0.72],
  bird:   [0.16, 0.48],
  fish:   [0.32, 0.70],
  snake:  [0.38, 0.75],
  frog:   [0.50, 0.85],
};

// How likely each species is picked for a segment at each shot. Human is rare on purpose.
const SHOT_WEIGHTS = { human: 0.1, monkey: 1, bird: 1, fish: 1, snake: 1, frog: 0.15 };
