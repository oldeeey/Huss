// Camera moves for the video studio.
// A shot never stores camera positions. It stores what the picture should look like over time,
// measured against the character: which point of the character is tracked, where that point sits
// in the frame, how much of the character the frame shows, and how far the camera is tilted.
// The real camera is solved from that for whatever skin is loaded, so one shot fits every
// character, tall or small, standing or floating.
import * as THREE from 'three';

const DEG = Math.PI / 180;

/** Smooth curve through [time, value] keys that never overshoots them (monotone cubic). */
function curve(keys) {
  const n = keys.length, x = keys.map((k) => k[0]), y = keys.map((k) => k[1]);
  const h = [], d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) { h[i] = x[i + 1] - x[i]; d[i] = (y[i + 1] - y[i]) / h[i]; }
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else { const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1]; m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]); }
  }
  return (t) => {
    if (t <= x[0]) return y[0];
    if (t >= x[n - 1]) return y[n - 1];
    let i = 0;
    while (t > x[i + 1]) i++;
    const s = (t - x[i]) / h[i], s2 = s * s, s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * y[i] + (s3 - 2 * s2 + s) * h[i] * m[i] + (-2 * s3 + 3 * s2) * y[i + 1] + (s3 - s2) * h[i] * m[i + 1];
  };
}

const lerp = (a, b, k) => a + (b - a) * k;
const inOut = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * x * (x * (6 * x - 15) + 10); };
const settle = (x) => { x = Math.min(1, Math.max(0, x)); return 1 - Math.pow(1 - x, 3); }; // quick start, long soft landing

/*
 * "Hero rise", measured frame by frame from the reference clip (1920x1080, 60 fps, 5.85 s).
 * The move has four beats: a slow creep up from the ground (0 to 1.2 s), a whip up to the body
 * (1.2 to 1.55 s, three times as fast), a soft landing (until 2.7 s), then a slow drift back out.
 *  - HERO_SPEED: how fast the character slides down through the picture, in frame heights per second
 *  - HERO_SCALE: size of the character in the picture, relative to the first frame
 *  - HERO_PITCH: camera tilt in degrees (negative looks down), read from the moon's position
 * The camera does not turn sideways at all: it rises, tilts up and backs away.
 */
const HERO_SPEED = curve([[0, 0.14], [0.1, 0.27], [0.2, 0.32], [0.3, 0.42], [0.4, 0.46], [0.5, 0.5], [0.6, 0.57], [0.7, 0.62], [0.8, 0.65], [0.9, 0.69], [1.0, 0.72], [1.1, 0.77],
  [1.15, 0.88], [1.2, 1.08], [1.25, 1.38], [1.3, 1.62], [1.35, 1.84], [1.4, 2.1], [1.43, 2.25], [1.47, 1.98], [1.5, 1.65], [1.53, 1.15], [1.57, 0.82], [1.6, 0.73], [1.65, 0.71], [1.7, 0.71],
  [1.8, 0.66], [1.9, 0.54], [2.0, 0.49], [2.1, 0.48], [2.2, 0.46], [2.3, 0.42], [2.4, 0.35], [2.5, 0.26], [2.6, 0.16], [2.7, 0.07], [2.8, 0.05], [2.9, 0.04], [3.0, 0.02],
  [3.2, -0.01], [3.5, -0.04], [3.8, -0.064], [4.0, -0.07], [4.5, -0.07], [4.8, -0.056], [5.0, -0.041], [5.2, -0.02], [5.4, -0.012], [5.85, -0.012]]);
const HERO_SCALE = curve([[0, 1.0], [0.4, 1.006], [0.8, 0.998], [1.0, 0.988], [1.1, 0.983], [1.2, 0.972], [1.3, 0.952], [1.4, 0.925], [1.5, 0.9], [1.6, 0.882], [1.7, 0.865],
  [1.85, 0.853], [2.0, 0.842], [2.3, 0.814], [2.6, 0.79], [3.0, 0.765], [3.5, 0.733], [4.0, 0.704], [4.5, 0.676], [5.0, 0.65], [5.5, 0.633], [5.85, 0.624]]);
const HERO_PITCH = curve([[0, -3.93], [0.1, -3.85], [0.2, -3.75], [0.3, -3.61], [0.4, -3.37], [0.5, -3.01], [0.6, -2.58], [0.7, -2.09], [0.8, -1.53], [0.9, -0.92],
  [1.0, -0.23], [1.1, 0.46], [1.2, 1.18], [1.3, 1.92], [1.4, 2.68], [1.5, 3.36], [1.6, 4.11], [1.7, 4.84], [1.8, 5.52], [1.9, 6.15], [2.0, 6.77], [2.1, 7.4],
  [2.2, 7.91], [2.3, 8.31], [2.4, 8.62], [2.5, 8.85], [2.6, 8.96], [2.7, 9.0], [2.8, 8.98], [2.9, 8.92], [3.0, 8.86], [3.3, 8.74], [3.5, 8.6], [3.7, 8.47],
  [4.0, 8.25], [4.3, 8.01], [4.5, 7.9], [4.8, 7.77], [5.1, 7.6], [5.4, 7.51], [5.6, 7.4], [5.85, 7.3]]);
const HERO_LENGTH = 5.85, HERO_FOCAL = 0.5 / Math.tan((30 * DEG) / 2); // focal length in frame heights
/**
 * The height on the character that sits at the centre of the picture, in heights of the first
 * frame. This is what the eye follows, so it is built straight from the measured speed: when the
 * picture's content slides down at v frame heights per second, the camera's aim climbs the
 * character by v times the height the frame shows there.
 */
const HERO_AIM = (() => {
  const dt = 1 / 480, n = Math.ceil(HERO_LENGTH / dt) + 2, table = new Float64Array(n);
  // first frame: the ground point is 92.2% of the way down the picture and the camera looks 3.93 degrees down
  const th0 = HERO_PITCH(0) * DEG, g0 = 0.922 - 0.5, L0 = HERO_FOCAL * Math.cos(th0);
  const cam0 = L0 * (g0 * Math.cos(th0) - HERO_FOCAL * Math.sin(th0)) / (HERO_FOCAL * Math.cos(th0) + g0 * Math.sin(th0));
  let y = cam0 + L0 * Math.tan(th0);
  table[0] = y;
  for (let i = 1; i < n; i++) {
    const t = (i - 0.5) * dt;
    y += HERO_SPEED(t) / (HERO_SCALE(t) * Math.cos(HERO_PITCH(t) * DEG)) * dt;
    table[i] = y;
  }
  return (t) => {
    const x = Math.min(Math.max(t, 0), HERO_LENGTH) / dt, i = Math.min(n - 2, Math.floor(x));
    return table[i] + (table[i + 1] - table[i]) * (x - i);
  };
})();
// At 5.5 s the very top of the reference character sits 11.5% below the top edge of the picture.
// That fixes how tall the character is (ground to top), in heights of the first frame.
const HERO_FRAMES_TALL = (() => {
  const th = HERO_PITCH(5.5) * DEG, shown = 1 / HERO_SCALE(5.5), above = 0.5 - 0.115;
  return HERO_AIM(5.5) + above * HERO_FOCAL * shown / (HERO_FOCAL * Math.cos(th) - above * Math.sin(th));
})();

/** The measured curves, for checks and tools. */
export const HERO = { speed: HERO_SPEED, scale: HERO_SCALE, aim: HERO_AIM, pitch: HERO_PITCH, framesTall: HERO_FRAMES_TALL };

/** The side-to-side path of the user's Deadlock openings, in metres and degrees (see 'Orbit'). */
const ORBIT = { length: 2.5, out: 150 * 0.0254, up: 50 * 0.0254, pitch: -1.90915, fov: 60, from: -90, to: 90, refHeight: 2 };

/**
 * Each shot: at(t, subject, options) -> { py, sy, vh, pitch, yaw, sx?, roll? }
 *   py     height of the tracked point on the character, 0 = ground, 1 = top
 *   sy     where that point sits in the picture, 0 = top edge, 1 = bottom edge
 *   vh     how much the frame shows at the character, in character heights
 *   pitch  camera tilt in degrees (up is positive); yaw: degrees walked around the character
 */
export const SHOTS = {
  'Hero rise': {
    hint: 'A slow creep up from the ground, a fast whip up to the body, a soft landing on a low hero angle, then a slow drift out',
    duration: HERO_LENGTH, fov: 30,
    at: (t, subject, opt) => {
      // As measured: how much the frame shows and which height of the character is at its centre
      // (both in character heights).
      const shown = 1 / (HERO_FRAMES_TALL * HERO_SCALE(t));
      let aim = HERO_AIM(t) / HERO_FRAMES_TALL, vh = shown;
      // "reveal" is the user's own stretch of the pull-back. At 0 the move is exactly the
      // reference's, which on a standing character ends about waist-up (the reference character
      // floats, so its body starts half way up). At 1 the camera backs away far enough over the
      // same move to end on the whole body. The top edge of the frame keeps its path.
      const reveal = Math.min(Math.max(opt?.reveal ?? 0, 0), 1);
      if (reveal > 0) {
        const first = 1 / HERO_FRAMES_TALL, last = 1 / (HERO_FRAMES_TALL * HERO_SCALE(5.5));
        const bodyBottom = Math.min(Math.max(subject?.bodyBottom ?? 0, 0), 0.6);
        const lastWanted = Math.max(last, HERO_AIM(5.5) / HERO_FRAMES_TALL + last / 2 - (bodyBottom - 0.008));
        vh = first * Math.pow(shown / first, 1 + reveal * (Math.log(lastWanted / first) / Math.log(last / first) - 1));
        aim -= (vh - shown) / 2;
      }
      return { py: aim, sy: 0.5, vh, pitch: HERO_PITCH(t), yaw: 0, lens: vh / shown };
    },
  },
  'Push in': {
    hint: 'A slow move from full body to a waist-up frame',
    duration: 5, fov: 30,
    at: (t) => { const k = inOut(t / 5); return { py: lerp(0.5, 0.74, k), sy: 0.5, vh: lerp(1.25, 0.6, k), pitch: lerp(1, 4, k), yaw: lerp(-4, 4, k) }; },
  },
  'Pull back': {
    hint: 'Opens on the face and reveals the whole character',
    duration: 5, fov: 30,
    at: (t) => { const k = settle(t / 5); return { py: lerp(0.9, 0.5, k), sy: 0.5, vh: lerp(0.3, 1.25, k), pitch: lerp(0, 3, k), yaw: lerp(8, 0, k) }; },
  },
  /*
   * "Orbit", copied from the user's own opening shots (Demon Mina, L Pucket). They were filmed with the
   * side-to-side path saved by Deadlock Shot Studio (01-side-to-side.dolly.json):
   * - the camera walks half a circle in 2.5 s at a constant speed, from the hero's right side, past the
   *   front, to their left side;
   * - it is 150 game units out (3.81 m) and 50 up (1.27 m), aimed level at the hero and tilted 1.9° down;
   * - the lens is the path's fov 60, which in the game is 60° top to bottom (measured against the Storage street signs).
   * It is measured in metres, not in character heights, so a tall hero fills more of the frame, as in the game.
   * League skins get the same move with their height taken as the reference hero's 2 m.
   */
  'Orbit': {
    hint: 'Half a circle around the front, from the right side to the left, at chest height',
    duration: ORBIT.length, fov: ORBIT.fov, world: true,
    at: (t, subject) => {
      const T = subject?.height || 1, metre = subject?.metre || T / ORBIT.refHeight, th = ORBIT.pitch * DEG;
      const f = 0.5 / Math.tan((ORBIT.fov * DEG) / 2), shown = ORBIT.out / Math.cos(th) / f;
      return { py: ((ORBIT.up + ORBIT.out * Math.tan(th)) * metre) / T, sy: 0.5, vh: (shown * metre) / T, pitch: ORBIT.pitch, yaw: lerp(ORBIT.from, ORBIT.to, t / ORBIT.length) };
    },
  },
  'Low sweep': {
    hint: 'A low, heroic arc that rises as it comes around to the front',
    duration: 5.5, fov: 30,
    at: (t) => { const k = settle(t / 5.5); return { py: lerp(0.5, 0.62, k), sy: 0.5, vh: lerp(0.9, 1.05, k), pitch: lerp(16, 7, k), yaw: lerp(-42, 6, k) }; },
  },
  'Crane down': {
    hint: 'Comes down from above the head to eye level',
    duration: 5, fov: 30,
    at: (t) => { const k = settle(t / 5); return { py: lerp(0.92, 0.62, k), sy: 0.5, vh: lerp(0.5, 1.0, k), pitch: lerp(-28, 1, k), yaw: lerp(-10, 0, k) }; },
  },
  /*
   * "Outro", measured from the user's own outro (Pool Party Briar, 1920x1080, 60 fps, 16.25 s): a locked-off
   * camera (the background moves by about 1/255 between the first and last second), the whole body in the
   * frame with the head top 22% and the feet 84% of the way down (so the character fills 62% of the
   * height), the body 70% of the way across, seen from just above the waist, tilted a touch down.
   * A 50 degree lens, matched against the footage's background (the broken pillar and the rock at the
   * Baron pit mouth on the classic Rift) together with the outro's place in the video studio.
   * The character stands in its idle; Send to After Effects sets the length (5 s unless changed).
   */
  'Outro': {
    hint: 'A still, full-body frame with the character standing in idle in the right third',
    duration: 5, fov: 50, outro: true,
    // vh: the frame is 1.5 character heights tall, measured on the idle stance, so the whole figure (hat
    // included) fills about 62% of it; sy puts the feet 82% of the way down after the skin's body is mapped
    at: () => ({ py: 0, sy: 0.82, vh: 1.5, sx: 0.705, pitch: -3, yaw: 0, lens: 1 }),
  },
};

const _m = new THREE.Matrix4(), _up = new THREE.Vector3(0, 1, 0);

/**
 * The camera for one moment of a shot.
 *   subject: { anchor: Vector3 (the ground point under the character), height (ground to top) }
 *   opt: { side (degrees around the character, 0 = front), zoom (1 = as designed), lift (character heights), aspect, blur }
 * Returns { position, quaternion, target, fov (degrees), focus (distance), lens (radius, scene units) }.
 */
export function shotCamera(shot, time, subject, opt = {}) {
  let k = shot.at(Math.min(Math.max(time, 0), shot.duration), subject, opt);
  // Moves are written on the reference body (Briar). subject.map moves the frame's top and bottom edges onto
  // the same body parts of this skin, so "waist up" stays waist up on a big head or a small body.
  if (subject.map && !shot.world) {
    const top = subject.map(k.py + k.sy * k.vh), bottom = subject.map(k.py - (1 - k.sy) * k.vh);
    const vh = Math.max(1e-3, top - bottom);
    k = { ...k, vh, py: bottom + (1 - k.sy) * vh };
  }
  const T = subject.height, zoom = opt.zoom ?? 1, aspect = opt.aspect ?? 16 / 9;
  const f = 0.5 / Math.tan((shot.fov * DEG) / 2);            // focal length in frame heights
  const th = k.pitch * DEG, cos = Math.cos(th), sin = Math.sin(th);
  const shown = k.vh * T;                                    // world height the frame covers at the character
  const dist = f * shown;                                    // camera to the point of the character at the picture's centre
  const L = dist * cos;                                      // the same, measured along the ground
  const g = k.sy - 0.5;                                      // tracked point, in frame heights below the centre
  const py = k.py * T;
  const camY = py + L * (g * cos - f * sin) / (f * cos + g * sin);

  const a = ((opt.side ?? 0) + k.yaw) * DEG;
  const away = new THREE.Vector3(Math.sin(a), 0, Math.cos(a)); // from the character toward the camera
  const right = new THREE.Vector3(Math.cos(a), 0, -Math.sin(a));
  const forward = new THREE.Vector3(-away.x * cos, sin, -away.z * cos);
  const position = new THREE.Vector3().copy(subject.anchor).addScaledVector(away, L);
  position.y = subject.anchor.y + camY;
  position.addScaledVector(right, -((k.sx ?? 0.5) - 0.5) * aspect * shown);
  const target = position.clone().addScaledVector(forward, dist);
  // zoom and lift are the user's own trims: closer / further along the view, and up / down
  position.sub(target).multiplyScalar(zoom).add(target);
  const lift = (opt.lift ?? 0) * T;
  position.y += lift; target.y += lift;

  const quaternion = new THREE.Quaternion().setFromRotationMatrix(_m.lookAt(position, target, _up));
  if (k.roll) quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), k.roll * DEG));
  return { position, quaternion, target, fov: shot.fov, focus: dist * zoom, lens: 0.0092 * T * (k.lens ?? 1) * zoom * (opt.blur ?? 1), yaw: (opt.side ?? 0) + k.yaw };
}
