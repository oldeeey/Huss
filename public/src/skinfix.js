// Clean skin deformation ("delta mush").
// Game skinning blends each vertex between joints with straight lines, which creases armpits,
// collapses hips and skews chests and clothes as soon as joints bend far. This pass:
//   1. skins the mesh the normal way,
//   2. smooths the result, which removes creases and bulges but also all surface detail,
//   3. puts the detail back: every vertex remembers where it sat relative to the smoothed
//      REST surface, and that offset is re-applied on the smoothed POSED surface.
// Parts that move rigidly come out exactly unchanged; only badly bent areas are repaired.
//
// Smoothing only works on real surfaces. Ribbons, strings, open edges and tiny loose bits
// (bikini ties, straps, beads) collapse or flip when smoothed, so they are left out: each of
// those vertices rides along with the nearest spot of solid surface instead, which also keeps
// clothing sitting on the skin.

const ITERATIONS = 10;
export const tuning = { iterations: ITERATIONS }; // smoothing passes: more reshapes a wider area around each bend
const STEP = 0.5;
const SOLID_MIN_VERTS = 300;   // smaller pieces follow the surface under them
const SOLID_MAX_BORDER = 0.5;  // pieces that are mostly edge (ribbons) follow too
const MAX_SHIFT = 0.06;        // a correction larger than this share of the height is discarded as a glitch

export class SkinFix {
  /**
   * @param positions rest positions, 3 per vertex   @param normals rest normals, 3 per vertex
   * @param indices triangle list                    @param skinIndex / skinWeight 4 per vertex
   */
  constructor({ positions, normals, indices, skinIndex, skinWeight }) {
    Object.assign(this, { positions, normals, indices, skinIndex, skinWeight });
    this.count = 0;
  }

  /** (Re)build for the triangles that are visible: ranges = [[start, count], ...] in the index buffer. */
  build(ranges) {
    const P = this.positions, A = this.normals, idx = this.indices, n = P.length / 3;

    // Vertices are duplicated along texture seams: weld them by position so seams cannot open.
    const weld = this.weld = new Int32Array(n).fill(-1);
    const seen = new Map(), repList = [], allTris = [];
    for (const [start, count] of ranges) {
      for (let i = start; i < start + count; i++) {
        const v = idx[i];
        if (weld[v] < 0) {
          const key = Math.round(P[v * 3] * 1e3) + ',' + Math.round(P[v * 3 + 1] * 1e3) + ',' + Math.round(P[v * 3 + 2] * 1e3);
          let w = seen.get(key);
          if (w === undefined) { w = repList.length; seen.set(key, w); repList.push(v); }
          weld[v] = w;
        }
        allTris.push(weld[v]);
      }
    }
    const W = this.count = repList.length;
    const rep = this.rep = Int32Array.from(repList);

    // neighbours and edge use over the whole mesh
    const lists = Array.from({ length: W }, () => []);
    const edges = new Map();
    for (let i = 0; i + 2 < allTris.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const a = allTris[i + k], b = allTris[i + (k + 1) % 3];
        if (a === b) continue;
        if (!lists[a].includes(b)) lists[a].push(b);
        if (!lists[b].includes(a)) lists[b].push(a);
        const key = a < b ? a * W + b : b * W + a;
        edges.set(key, (edges.get(key) || 0) + 1);
      }
    }
    // an edge with one triangle is an open border; with more than two it is a fin stuck onto a surface
    const border = new Uint8Array(W), ragged = new Uint8Array(W);
    for (const [key, c] of edges) {
      if (c === 2) continue;
      const a = Math.floor(key / W), b = key % W;
      ragged[a] = 1; ragged[b] = 1;
      if (c === 1) { border[a] = 1; border[b] = 1; }
    }
    // one ring around those is unreliable too (the middle of a narrow ribbon, the rim of a hole)
    const loose = Uint8Array.from(ragged);
    for (let w = 0; w < W; w++) if (ragged[w]) for (const o of lists[w]) loose[o] = 1;

    // connected pieces: only sizeable ones that are real surfaces get smoothed
    const solid = this.solid = new Uint8Array(W);
    const visited = new Uint8Array(W);
    for (let start = 0; start < W; start++) {
      if (visited[start]) continue;
      const members = [start];
      visited[start] = 1;
      let borders = 0;
      for (let h = 0; h < members.length; h++) {
        const w = members[h];
        borders += border[w];
        for (const o of lists[w]) if (!visited[o]) { visited[o] = 1; members.push(o); }
      }
      if (members.length >= SOLID_MIN_VERTS && borders / members.length < SOLID_MAX_BORDER) for (const w of members) solid[w] = loose[w] ? 0 : 1;
    }

    // smoothing graph and triangles: solid surface only
    const off = this.off = new Int32Array(W + 1);
    for (let w = 0; w < W; w++) {
      if (solid[w]) lists[w] = lists[w].filter((o) => solid[o]); else lists[w] = [];
      off[w + 1] = off[w] + lists[w].length;
    }
    const nbr = this.nbr = new Int32Array(off[W]);
    for (let w = 0; w < W; w++) nbr.set(lists[w], off[w]);
    const tris = [];
    for (let i = 0; i + 2 < allTris.length; i += 3) {
      const a = allTris[i], b = allTris[i + 1], c = allTris[i + 2];
      if (solid[a] && solid[b] && solid[c] && a !== b && b !== c && a !== c) tris.push(a, b, c);
    }
    this.tris = Int32Array.from(tris);

    // work buffers
    this.L = new Float32Array(W * 3);   // plainly skinned
    this.S = new Float32Array(W * 3);   // smoothed, then final
    this.tmp = new Float32Array(W * 3);
    this.N = new Float32Array(W * 3);
    this.T = new Float32Array(W * 3);
    this.ok = new Uint8Array(W);

    // rest surface: smooth it and remember each vertex's offset in the local surface frame
    const R = this.L, S = this.S;
    let minY = Infinity, maxY = -Infinity;
    for (let w = 0; w < W; w++) {
      const v = rep[w] * 3;
      R[w * 3] = P[v]; R[w * 3 + 1] = P[v + 1]; R[w * 3 + 2] = P[v + 2];
      if (P[v + 1] < minY) minY = P[v + 1];
      if (P[v + 1] > maxY) maxY = P[v + 1];
    }
    const height = Math.max(1e-6, maxY - minY);
    this.maxShift = height * MAX_SHIFT;
    this.smooth(R, S);
    // tangent reference: the neighbour that is farthest away gives the most stable direction
    const ref = this.ref = new Int32Array(W).fill(-1);
    for (let w = 0; w < W; w++) {
      let best = -1, bestD = 0;
      for (let k = off[w]; k < off[w + 1]; k++) {
        const o = nbr[k], dx = S[o * 3] - S[w * 3], dy = S[o * 3 + 1] - S[w * 3 + 1], dz = S[o * 3 + 2] - S[w * 3 + 2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d > bestD) { bestD = d; best = o; }
      }
      ref[w] = best;
    }
    this.frames(S);
    const N = this.N, T = this.T, ok = this.ok;
    // a surface whose smoothed normal no longer matches the modelled one cannot be trusted either
    for (let w = 0; w < W; w++) {
      if (!solid[w]) continue;
      const o = w * 3, v = rep[w] * 3;
      if (!ok[w] || N[o] * A[v] + N[o + 1] * A[v + 1] + N[o + 2] * A[v + 2] < 0.3) solid[w] = 0;
    }
    const delta = this.delta = new Float32Array(W * 3);
    for (let w = 0; w < W; w++) {
      if (!solid[w]) continue;
      const o = w * 3;
      const dx = R[o] - S[o], dy = R[o + 1] - S[o + 1], dz = R[o + 2] - S[o + 2];
      const bx = N[o + 1] * T[o + 2] - N[o + 2] * T[o + 1], by = N[o + 2] * T[o] - N[o] * T[o + 2], bz = N[o] * T[o + 1] - N[o + 1] * T[o];
      delta[o] = dx * T[o] + dy * T[o + 1] + dz * T[o + 2];
      delta[o + 1] = dx * bx + dy * by + dz * bz;
      delta[o + 2] = dx * N[o] + dy * N[o + 1] + dz * N[o + 2];
    }
    // the authored shading normal of every vertex, stored in the same local frame
    const local = this.localNormal = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) {
      const w = weld[v];
      if (w < 0 || !solid[w]) continue;
      const o = w * 3, x = A[v * 3], y = A[v * 3 + 1], z = A[v * 3 + 2];
      const bx = N[o + 1] * T[o + 2] - N[o + 2] * T[o + 1], by = N[o + 2] * T[o] - N[o] * T[o + 2], bz = N[o] * T[o + 1] - N[o + 1] * T[o];
      local[v * 3] = x * T[o] + y * T[o + 1] + z * T[o + 2];
      local[v * 3 + 1] = x * bx + y * by + z * bz;
      local[v * 3 + 2] = x * N[o] + y * N[o + 1] + z * N[o + 2];
    }
    this.linkFollowers(height * 0.05);
  }

  /** Every vertex that is not smoothed follows the nearest solid vertex, fading out with distance. */
  linkFollowers(reach) {
    const W = this.count, P = this.positions, rep = this.rep, solid = this.solid;
    const cell = reach, grid = new Map();
    const cellKey = (x, y, z) => (x * 73856093) ^ (y * 19349663) ^ (z * 83492791);
    for (let w = 0; w < W; w++) {
      if (!solid[w]) continue;
      const v = rep[w] * 3, key = cellKey(Math.floor(P[v] / cell), Math.floor(P[v + 1] / cell), Math.floor(P[v + 2] / cell));
      const list = grid.get(key);
      if (list) list.push(w); else grid.set(key, [w]);
    }
    const follow = this.follow = new Int32Array(W).fill(-1);
    const followWeight = this.followWeight = new Float32Array(W);
    for (let w = 0; w < W; w++) {
      if (solid[w]) continue;
      const v = rep[w] * 3, x = P[v], y = P[v + 1], z = P[v + 2];
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
      let best = -1, bestD = reach * reach;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const list = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
        if (!list) continue;
        for (const o of list) {
          const q = rep[o] * 3, ex = P[q] - x, ey = P[q + 1] - y, ez = P[q + 2] - z, d = ex * ex + ey * ey + ez * ez;
          if (d < bestD) { bestD = d; best = o; }
        }
      }
      if (best < 0) continue;
      follow[w] = best;
      const t = Math.min(1, Math.max(0, (Math.sqrt(bestD) / reach - 0.5) * 2)); // full strength up to half the reach
      followWeight[w] = 1 - t * t * (3 - 2 * t);
    }
  }

  /** Laplacian smoothing of the solid surface: src -> dst (src is left untouched). */
  smooth(src, dst) {
    const W = this.count, off = this.off, nbr = this.nbr;
    let a = src, b = dst;
    for (let it = 0; it < tuning.iterations; it++) {
      for (let w = 0; w < W; w++) {
        const s = off[w], e = off[w + 1], o = w * 3;
        if (e === s) { b[o] = a[o]; b[o + 1] = a[o + 1]; b[o + 2] = a[o + 2]; continue; }
        let x = 0, y = 0, z = 0;
        for (let k = s; k < e; k++) { const q = nbr[k] * 3; x += a[q]; y += a[q + 1]; z += a[q + 2]; }
        const inv = STEP / (e - s);
        b[o] = a[o] * (1 - STEP) + x * inv; b[o + 1] = a[o + 1] * (1 - STEP) + y * inv; b[o + 2] = a[o + 2] * (1 - STEP) + z * inv;
      }
      // ping-pong between dst and tmp, never writing into src
      a = b; b = a === dst ? this.tmp : dst;
    }
    if (a !== dst) dst.set(a);
  }

  /** Surface normal + tangent at every solid vertex of S (into this.N / this.T / this.ok). */
  frames(S) {
    const W = this.count, N = this.N, T = this.T, ok = this.ok, tris = this.tris, ref = this.ref;
    N.fill(0);
    for (let i = 0; i + 2 < tris.length; i += 3) {
      const a = tris[i] * 3, b = tris[i + 1] * 3, c = tris[i + 2] * 3;
      const ux = S[b] - S[a], uy = S[b + 1] - S[a + 1], uz = S[b + 2] - S[a + 2];
      const vx = S[c] - S[a], vy = S[c + 1] - S[a + 1], vz = S[c + 2] - S[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      N[a] += nx; N[a + 1] += ny; N[a + 2] += nz;
      N[b] += nx; N[b + 1] += ny; N[b + 2] += nz;
      N[c] += nx; N[c + 1] += ny; N[c + 2] += nz;
    }
    for (let w = 0; w < W; w++) {
      const o = w * 3, r = ref[w] * 3;
      const nl = Math.hypot(N[o], N[o + 1], N[o + 2]);
      if (nl < 1e-12 || r < 0) { ok[w] = 0; continue; }
      const nx = N[o] / nl, ny = N[o + 1] / nl, nz = N[o + 2] / nl;
      N[o] = nx; N[o + 1] = ny; N[o + 2] = nz;
      let tx = S[r] - S[o], ty = S[r + 1] - S[o + 1], tz = S[r + 2] - S[o + 2];
      const d = tx * nx + ty * ny + tz * nz;
      tx -= nx * d; ty -= ny * d; tz -= nz * d;
      const tl = Math.hypot(tx, ty, tz);
      if (tl < 1e-9) { ok[w] = 0; continue; }
      T[o] = tx / tl; T[o + 1] = ty / tl; T[o + 2] = tz / tl;
      ok[w] = 1;
    }
  }

  /**
   * @param mats joint skinning matrices (joint world matrix x inverse bind), 16 floats each, column-major
   * @param outPos / outNor per-vertex output buffers   @param strength 0 = plain skinning, 1 = fully cleaned
   */
  compute(mats, outPos, outNor, strength = 1) {
    const W = this.count, P = this.positions, rep = this.rep, SI = this.skinIndex, SW = this.skinWeight;
    const L = this.L, S = this.S, N = this.N, T = this.T, ok = this.ok, delta = this.delta;
    const solid = this.solid, follow = this.follow, followWeight = this.followWeight;
    for (let w = 0; w < W; w++) {
      const v = rep[w], x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
      let px = 0, py = 0, pz = 0, total = 0;
      for (let k = 0; k < 4; k++) {
        const wt = SW[v * 4 + k];
        if (wt <= 0) continue;
        const m = SI[v * 4 + k] * 16;
        px += wt * (mats[m] * x + mats[m + 4] * y + mats[m + 8] * z + mats[m + 12]);
        py += wt * (mats[m + 1] * x + mats[m + 5] * y + mats[m + 9] * z + mats[m + 13]);
        pz += wt * (mats[m + 2] * x + mats[m + 6] * y + mats[m + 10] * z + mats[m + 14]);
        total += wt;
      }
      if (total > 0) { px /= total; py /= total; pz /= total; } else { px = x; py = y; pz = z; }
      L[w * 3] = px; L[w * 3 + 1] = py; L[w * 3 + 2] = pz;
    }
    this.smooth(L, S);
    this.frames(S);
    // solid surface: smoothed position + remembered detail (written back into S)
    const cap = this.maxShift * this.maxShift;
    for (let w = 0; w < W; w++) {
      if (!solid[w]) continue;
      const o = w * 3;
      if (ok[w]) {
        const nx = N[o], ny = N[o + 1], nz = N[o + 2], tx = T[o], ty = T[o + 1], tz = T[o + 2];
        const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
        const d0 = delta[o], d1 = delta[o + 1], d2 = delta[o + 2];
        const sx = S[o] + tx * d0 + bx * d1 + nx * d2 - L[o], sy = S[o + 1] + ty * d0 + by * d1 + ny * d2 - L[o + 1], sz = S[o + 2] + tz * d0 + bz * d1 + nz * d2 - L[o + 2];
        if (sx * sx + sy * sy + sz * sz <= cap) {
          S[o] = L[o] + sx * strength; S[o + 1] = L[o + 1] + sy * strength; S[o + 2] = L[o + 2] + sz * strength;
          continue;
        }
      }
      S[o] = L[o]; S[o + 1] = L[o + 1]; S[o + 2] = L[o + 2]; ok[w] = 0;
    }
    // everything else: plain skinning plus the correction of the surface it sits on
    for (let w = 0; w < W; w++) {
      if (solid[w]) continue;
      const o = w * 3, f = follow[w] * 3, k = followWeight[w];
      ok[w] = 0;
      if (f < 0) { S[o] = L[o]; S[o + 1] = L[o + 1]; S[o + 2] = L[o + 2]; continue; }
      S[o] = L[o] + (S[f] - L[f]) * k; S[o + 1] = L[o + 1] + (S[f + 1] - L[f + 1]) * k; S[o + 2] = L[o + 2] + (S[f + 2] - L[f + 2]) * k;
    }
    const weld = this.weld, local = this.localNormal, A = this.normals, n = weld.length;
    for (let v = 0; v < n; v++) {
      const w = weld[v];
      if (w < 0) continue;
      const o = w * 3, p = v * 3;
      outPos[p] = S[o]; outPos[p + 1] = S[o + 1]; outPos[p + 2] = S[o + 2];
      let x, y, z;
      if (ok[w]) {
        const nx = N[o], ny = N[o + 1], nz = N[o + 2], tx = T[o], ty = T[o + 1], tz = T[o + 2];
        const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
        x = tx * local[p] + bx * local[p + 1] + nx * local[p + 2];
        y = ty * local[p] + by * local[p + 1] + ny * local[p + 2];
        z = tz * local[p] + bz * local[p + 1] + nz * local[p + 2];
      } else {
        // no surface frame here: turn the authored normal with the joints, as plain skinning does
        const ax = A[p], ay = A[p + 1], az = A[p + 2];
        x = 0; y = 0; z = 0;
        for (let k = 0; k < 4; k++) {
          const wt = SW[v * 4 + k];
          if (wt <= 0) continue;
          const m = SI[v * 4 + k] * 16;
          x += wt * (mats[m] * ax + mats[m + 4] * ay + mats[m + 8] * az);
          y += wt * (mats[m + 1] * ax + mats[m + 5] * ay + mats[m + 9] * az);
          z += wt * (mats[m + 2] * ax + mats[m + 6] * ay + mats[m + 10] * az);
        }
      }
      const len = Math.hypot(x, y, z) || 1;
      outNor[p] = x / len; outNor[p + 1] = y / len; outNor[p + 2] = z / len;
    }
  }
}
