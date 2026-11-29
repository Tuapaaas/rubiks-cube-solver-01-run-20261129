// Rubik's Cube solver — an original Kociemba two-phase solver written from first
// principles in pure JavaScript (Node 22, zero dependencies, no network).
//
// Usage: node main.ts  (reads /input/<id>/cube.txt, writes /output/<id>/solution.txt)
// Local test: MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
//
// Design:
//  * Cubie model (corner/edge permutation + orientation). The six face quarter
//    turns are the standard move definitions; all 18 moves are built by composing
//    them, and every search coordinate's move table is generated from those moves.
//  * Phase 1 drives the cube into the subgroup G1 (corners oriented, edges
//    oriented, middle-slice edges inside the middle slice). Coordinates: corner
//    twist (2187), edge flip (2048), slice-edge placement (11880, plus a
//    position-only view of 495). Pruning comes from BFS tables generated at
//    runtime: flip x slice-position, twist x slice-position, and slice alone.
//  * Phase 2 finishes inside G1 with only U/D quarter turns and R/L/F/B half
//    turns. Coordinates: corner permutation (40320), U/D-edge permutation
//    (40320), slice-edge permutation (24). Pruning comes from BFS tables over
//    (edge-perm, slice-perm) and (corner-perm, slice-perm).
//  * Both phases are IDA* searches. The solver first finds a solution of at most
//    22 moves, then re-solves with a shrinking cap (21, 20, ...) while its node
//    budget lasts, keeping the shortest solution found.
//  * Determinism: every search is budgeted by NODE COUNT only. The program never
//    reads the clock, never uses randomness, and iterates in fixed orders, so two
//    runs write byte-identical outputs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Notation and the six basic quarter turns (the move definitions).
// Faces in Kociemba order; a facelet string is 54 letters, faces U,R,F,D,L,B.
// ---------------------------------------------------------------------------
const FACES = 'URFDLB';
const FACE_IDX = { U: 0, R: 1, F: 2, D: 3, L: 4, B: 5 };
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U,R,F,D,L,B
const MOVE_NAME = [];
for (let f = 0; f < 6; f++) for (const s of ['', '2', "'"]) MOVE_NAME.push(FACES[f] + s);
// Move number m = face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
const INV = [];
for (let f = 0; f < 6; f++) INV.push(f * 3 + 2, f * 3 + 1, f * 3 + 0);

// Corner positions URF UFL ULB UBR DFR DLF DBL DRB; edge positions
// UR UF UL UB DR DF DL DB FR FL BL BR. A quarter turn lists, for each target
// position, which source position's cubie moves there, and the orientation twist.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// Compose transform T followed by basic quarter turn B: applying B after T.
function composeMove(T, B) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = T.cp[B.cp[i]]; co[i] = (T.co[B.cp[i]] + B.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = T.ep[B.ep[i]]; eo[i] = (T.eo[B.ep[i]] + B.eo[i]) % 2; }
  return { cp, co, ep, eo };
}
const IDENT = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
// Per-move permutation tables, for all 18 moves.
const CPPERM = [], COADD = [], EPPERM = [], EOADD = [];
for (let f = 0; f < 6; f++) {
  let T = IDENT;
  for (let p = 0; p < 3; p++) {
    T = composeMove(T, BASIC[f]);
    CPPERM.push(Uint8Array.from(T.cp)); COADD.push(Uint8Array.from(T.co));
    EPPERM.push(Uint8Array.from(T.ep)); EOADD.push(Uint8Array.from(T.eo));
  }
}

// Phase-2 moves: U U2 U' D D2 D' R2 L2 F2 B2 (quarter turns of U/D, half turns else).
const P2MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// ---------------------------------------------------------------------------
// Facelet string <-> cubie conversion (Kociemba order, U,R,F,D,L,B).
// ---------------------------------------------------------------------------
const fIdx = (face, n) => 9 * FACE_IDX[face] + n - 1;
const CORNER_FACELET = [
  [fIdx('U', 9), fIdx('R', 1), fIdx('F', 3)], [fIdx('U', 7), fIdx('F', 1), fIdx('L', 3)],
  [fIdx('U', 1), fIdx('L', 1), fIdx('B', 3)], [fIdx('U', 3), fIdx('B', 1), fIdx('R', 3)],
  [fIdx('D', 3), fIdx('F', 9), fIdx('R', 7)], [fIdx('D', 1), fIdx('L', 9), fIdx('F', 7)],
  [fIdx('D', 7), fIdx('B', 9), fIdx('L', 7)], [fIdx('D', 9), fIdx('R', 9), fIdx('B', 7)],
];
const EDGE_FACELET = [
  [fIdx('U', 6), fIdx('R', 2)], [fIdx('U', 8), fIdx('F', 2)], [fIdx('U', 4), fIdx('L', 2)], [fIdx('U', 2), fIdx('B', 2)],
  [fIdx('D', 6), fIdx('R', 8)], [fIdx('D', 2), fIdx('F', 8)], [fIdx('D', 4), fIdx('L', 8)], [fIdx('D', 8), fIdx('B', 8)],
  [fIdx('F', 6), fIdx('R', 4)], [fIdx('F', 4), fIdx('L', 6)], [fIdx('B', 6), fIdx('L', 4)], [fIdx('B', 4), fIdx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c0 = s[CORNER_FACELET[i][ori]];
    const c1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === c0 && cc[1] === c1 && cc[2] === c2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Combinatorics helpers.
// ---------------------------------------------------------------------------
const C = []; // binomial coefficients C[n][k] for n <= 12
for (let n = 0; n <= 12; n++) {
  C.push(new Array(13).fill(0));
  C[n][0] = 1;
  for (let k = 1; k <= n; k++) C[n][k] = C[n - 1][k - 1] + C[n - 1][k];
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
// Lehmer rank of a permutation of 0..n-1.
function permRank(p) {
  let r = 0;
  for (let i = 0; i < p.length; i++) {
    let c = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) c++;
    r += c * FACT[p.length - 1 - i];
  }
  return r;
}
// Inverse: rank -> permutation of 0..n-1.
function permUnrank(r, n, out) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (r / f) | 0;
    r -= q * f;
    out[i] = avail.splice(q, 1)[0];
  }
  return out;
}
// The solved slice coordinate: slice edges home in positions 8..11, whose
// position rank is C(8,1)+C(9,2)+C(10,3)+C(11,4) = 494, permutation rank 0.
const SOLVED_SLICE = 494 * 24;
const SOLVED_SLICEPOS = 494;
// Slice coordinate: positions of the 4 middle-slice edges (values 8..11) among
// the 12 edge positions, plus their order. slice = posRank * 24 + permRank.
function sliceOf(ep) {
  const pos = [], vals = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { pos.push(i); vals.push(ep[i] - 8); }
  const pr = C[pos[0]][1] + C[pos[1]][2] + C[pos[2]][3] + C[pos[3]][4];
  return pr * 24 + permRank(vals);
}
function slicePosOf(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return C[pos[0]][1] + C[pos[1]][2] + C[pos[2]][3] + C[pos[3]][4];
}
function twistOf(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function flipOf(eo) {
  let t = 0;
  for (let i = 10; i >= 0; i--) t = t * 2 + eo[i];
  return t;
}
// Build an edge permutation from a slice coordinate (other edges in order).
function epFromSlice(slice, out) {
  const pr = (slice / 24) | 0;
  const perm = permUnrank(slice % 24, 4, [0, 0, 0, 0]);
  // Unrank the position set.
  const pos = [0, 0, 0, 0];
  let r = pr;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (C[p + 1][k] <= r) p++;
    pos[k - 1] = p;
    r -= C[p][k];
  }
  let ud = 0, sl = 0;
  for (let i = 0; i < 12; i++) {
    if (i === pos[sl]) { out[i] = 8 + perm[sl]; sl++; }
    else { out[i] = ud; ud++; }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Move tables (generated once at startup).
// ---------------------------------------------------------------------------
const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 11880, N_SLICEPOS = 495;
const N_CP = 40320, N_EP = 40320, N_MP = 24;
let TWIST_MOVE, FLIP_MOVE, SLICE_MOVE, CP_MOVE;
let CP_MOVE2, EP_MOVE2, MP_MOVE2;
// Pruning tables (BFS distances from solved). The two phase-1 tables combine an
// orientation coordinate with the FULL slice coordinate (11880), and the third
// combines the two orientations; their max is the phase-1 lower bound.
let SLICETWIST_PRUN, SLICEFLIP_PRUN, TWISTFLIP_PRUN, EDGESLICE_PRUN, CORNERSLICE_PRUN;

function buildMoveTables() {
  TWIST_MOVE = new Uint16Array(N_TWIST * 18);
  FLIP_MOVE = new Uint16Array(N_FLIP * 18);
  SLICE_MOVE = new Uint16Array(N_SLICE * 18);
  CP_MOVE = new Uint16Array(N_CP * 18);
  CP_MOVE2 = new Uint16Array(N_CP * 10);
  EP_MOVE2 = new Uint16Array(N_EP * 10);
  MP_MOVE2 = new Uint16Array(N_MP * 10);
  const co = new Array(8), eo = new Array(12), ep = new Array(12);
  const cp = new Array(8), tmp = new Array(8), tmp12 = new Array(12);
  for (let v = 0; v < N_TWIST; v++) {
    let t = v, sum = 0;
    for (let i = 0; i < 7; i++) { co[i] = t % 3; t = (t / 3) | 0; sum += co[i]; }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      let nt = 0;
      for (let i = 6; i >= 0; i--) nt = nt * 3 + ((co[CPPERM[m][i]] + COADD[m][i]) % 3);
      TWIST_MOVE[v * 18 + m] = nt;
    }
  }
  for (let v = 0; v < N_FLIP; v++) {
    let t = v, sum = 0;
    for (let i = 0; i < 11; i++) { eo[i] = t % 2; t = (t / 2) | 0; sum += eo[i]; }
    eo[11] = sum % 2;
    for (let m = 0; m < 18; m++) {
      let nf = 0;
      for (let i = 10; i >= 0; i--) nf = nf * 2 + ((eo[EPPERM[m][i]] + EOADD[m][i]) % 2);
      FLIP_MOVE[v * 18 + m] = nf;
    }
  }
  for (let v = 0; v < N_SLICE; v++) {
    epFromSlice(v, ep);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 12; i++) tmp12[i] = ep[EPPERM[m][i]];
      SLICE_MOVE[v * 18 + m] = sliceOf(tmp12);
    }
  }
  for (let v = 0; v < N_CP; v++) {
    permUnrank(v, 8, cp);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 8; i++) tmp[i] = cp[CPPERM[m][i]];
      CP_MOVE[v * 18 + m] = permRank(tmp);
    }
    for (let j = 0; j < 10; j++) {
      const m = P2MOVES[j];
      for (let i = 0; i < 8; i++) tmp[i] = cp[CPPERM[m][i]];
      CP_MOVE2[v * 10 + j] = permRank(tmp);
    }
  }
  for (let v = 0; v < N_EP; v++) {
    permUnrank(v, 8, cp); // reuse cp as the 8 UD-edge permutation
    for (let j = 0; j < 10; j++) {
      const m = P2MOVES[j];
      for (let i = 0; i < 8; i++) tmp[i] = cp[EPPERM[m][i]];
      EP_MOVE2[v * 10 + j] = permRank(tmp);
    }
  }
  const tmp4 = [0, 0, 0, 0];
  for (let v = 0; v < N_MP; v++) {
    permUnrank(v, 4, cp);
    for (let j = 0; j < 10; j++) {
      const m = P2MOVES[j];
      for (let i = 0; i < 4; i++) tmp4[i] = cp[EPPERM[m][8 + i] - 8];
      MP_MOVE2[v * 10 + j] = permRank(tmp4);
    }
  }
}

// BFS over a pair coordinate (a, b): index a * nb + b, moves from two tables,
// starting from (startA, startB). Written for speed: the inner loop is the
// hot path of the large phase-1 tables, so tableA is pre-scaled by nb (one
// multiply per state instead of one per move) and the queue buffer is reused
// across calls instead of allocating ~100 MB per table.
const BFS_QUEUE = new Int32Array(26000000);
function bfsPairPrun(na, nb, width, tableA, tableB, startA, startB) {
  const size = na * nb;
  const dist = new Uint8Array(size);
  dist.fill(255);
  const start = startA * nb + startB;
  dist[start] = 0;
  const queue = BFS_QUEUE;
  let head = 0, tail = 0;
  queue[tail++] = start;
  // Scaled copy of tableA: scaledA[a * width + m] = tableA[a * width + m] * nb.
  const scaledA = new Int32Array(na * width);
  for (let i = 0; i < na * width; i++) scaledA[i] = tableA[i] * nb;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s] + 1;
    const a = (s / nb) | 0, b = s - a * nb;
    const ba = a * width, bb = b * width;
    for (let m = 0; m < width; m++) {
      const ns = scaledA[ba + m] + tableB[bb + m];
      if (dist[ns] === 255) { dist[ns] = d; queue[tail++] = ns; }
    }
  }
  return dist;
}

function buildPrunTables() {
  SLICETWIST_PRUN = bfsPairPrun(N_TWIST, N_SLICE, 18, TWIST_MOVE, SLICE_MOVE, 0, SOLVED_SLICE);
  SLICEFLIP_PRUN = bfsPairPrun(N_FLIP, N_SLICE, 18, FLIP_MOVE, SLICE_MOVE, 0, SOLVED_SLICE);
  TWISTFLIP_PRUN = bfsPairPrun(N_TWIST, N_FLIP, 18, TWIST_MOVE, FLIP_MOVE, 0, 0);
  EDGESLICE_PRUN = bfsPairPrun(N_EP, N_MP, 10, EP_MOVE2, MP_MOVE2, 0, 0);
  CORNERSLICE_PRUN = bfsPairPrun(N_CP, N_MP, 10, CP_MOVE2, MP_MOVE2, 0, 0);
}

// ---------------------------------------------------------------------------
// Search. Node budget is the only cutoff — never the clock.
// ---------------------------------------------------------------------------
const BUDGET_EXCEEDED = Symbol('budget');
let nodes = 0;
let nodeCap = 0;
function countNode() {
  if (++nodes > nodeCap) throw BUDGET_EXCEEDED;
}

const path1 = new Array(24); // phase-1 moves along the current path
const path2 = new Array(24); // phase-2 moves along the current path
let found2 = null;           // phase-2 solution found (array of move numbers)
let maxTotal = 22;

// Phase-2 state, held in module scope while searching one cube.
let s2cp, s2ep, s2mp;
function h2() {
  const a = EDGESLICE_PRUN[s2ep * 24 + s2mp];
  const b = CORNERSLICE_PRUN[s2cp * 24 + s2mp];
  return a > b ? a : b;
}
function search2(depth, prevFace, pos) {
  countNode();
  if (depth === 0) return s2cp === 0 && s2ep === 0 && s2mp === 0;
  if (h2() > depth) return false;
  for (let j = 0; j < 10; j++) {
    const m = P2MOVES[j];
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace >= 0 && face === OPP[prevFace] && prevFace > face) continue;
    const ocp = s2cp, oep = s2ep, omp = s2mp;
    s2cp = CP_MOVE2[ocp * 10 + j];
    s2ep = EP_MOVE2[oep * 10 + j];
    s2mp = MP_MOVE2[omp * 10 + j];
    if (search2(depth - 1, face, pos + 1)) { path2[pos] = m; return true; }
    s2cp = ocp; s2ep = oep; s2mp = omp;
  }
  return false;
}
// Phase-2 iterative deepening for the G1 state reached by phase 1.
function solvePhase2(cpIdx, epIdx, mpIdx, d1, lastFace) {
  const limit = maxTotal - d1;
  // Lower bound first: skip entirely when even the heuristic cannot fit.
  s2cp = cpIdx; s2ep = epIdx; s2mp = mpIdx;
  const lo = h2();
  if (lo > limit) return false;
  for (let d = lo; d <= limit; d++) {
    s2cp = cpIdx; s2ep = epIdx; s2mp = mpIdx;
    if (search2(d, lastFace, 0)) {
      found2 = path2.slice(0, d);
      return true;
    }
  }
  return false;
}

// Phase-1 state, held in module scope while searching one cube.
let s1twist, s1flip, s1slice, s1slicePos, s1cp;
const s1ep = new Uint8Array(12);
const s1tmp = new Uint8Array(12);
function h1() {
  const a = SLICETWIST_PRUN[s1twist * 11880 + s1slice];
  const b = SLICEFLIP_PRUN[s1flip * 11880 + s1slice];
  const c = TWISTFLIP_PRUN[s1twist * 2048 + s1flip];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}
// Phase-1 IDA* to depth `depth`; on reaching G1, tries phase 2. Returns true
// with the full solution in found2 + path1 when a solution within maxTotal
// moves is found.
function search1(depth, prevFace) {
  countNode();
  if (depth === 0) {
    if (s1twist !== 0 || s1flip !== 0 || s1slicePos !== SOLVED_SLICEPOS) return false;
    // G1 reached: U/D-edge permutation and slice permutation from s1ep.
    const ud = [0, 0, 0, 0, 0, 0, 0, 0], mp = [0, 0, 0, 0];
    for (let i = 0; i < 8; i++) ud[i] = s1ep[i];
    for (let i = 0; i < 4; i++) mp[i] = s1ep[8 + i] - 8;
    const d1 = path1Len;
    return solvePhase2(s1cp, permRank(ud), permRank(mp), d1, prevFace);
  }
  if (h1() > depth) return false;
  // Score every legal move by the phase-1 bound it leads to, then try them
  // best-first (ties by move number, so the order is deterministic). Trying
  // the most promising moves first finds short phase-1 prefixes — and the
  // G1 states with small phase-2 completions — far earlier in the enumeration.
  const cbase = depth * CAND_W;
  let nCand = 0;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace >= 0 && face === OPP[prevFace] && prevFace > face) continue;
    const nt = TWIST_MOVE[s1twist * 18 + m];
    const nf = FLIP_MOVE[s1flip * 18 + m];
    const ns = SLICE_MOVE[s1slice * 18 + m];
    const a = SLICETWIST_PRUN[nt * 11880 + ns];
    const b = SLICEFLIP_PRUN[nf * 11880 + ns];
    const c = TWISTFLIP_PRUN[nt * 2048 + nf];
    const h = a > b ? (a > c ? a : c) : (b > c ? b : c);
    if (h > depth - 1) continue;
    candM[cbase + nCand] = m; candT[cbase + nCand] = nt; candF[cbase + nCand] = nf; candS[cbase + nCand] = ns;
    candH[cbase + nCand] = h;
    nCand++;
  }
  // Insertion sort by (h, move): tiny, deterministic, no allocation.
  for (let i = 1; i < nCand; i++) {
    const hm = candH[cbase + i], mm = candM[cbase + i], tm = candT[cbase + i], fm = candF[cbase + i], sm = candS[cbase + i];
    let j = i - 1;
    while (j >= 0 && (candH[cbase + j] > hm || (candH[cbase + j] === hm && candM[cbase + j] > mm))) {
      candH[cbase + j + 1] = candH[cbase + j]; candM[cbase + j + 1] = candM[cbase + j];
      candT[cbase + j + 1] = candT[cbase + j]; candF[cbase + j + 1] = candF[cbase + j]; candS[cbase + j + 1] = candS[cbase + j];
      j--;
    }
    candH[cbase + j + 1] = hm; candM[cbase + j + 1] = mm; candT[cbase + j + 1] = tm; candF[cbase + j + 1] = fm; candS[cbase + j + 1] = sm;
  }
  for (let ci = 0; ci < nCand; ci++) {
    const m = candM[cbase + ci];
    const nt = candT[cbase + ci], nf = candF[cbase + ci], ns = candS[cbase + ci];
    const face = (m / 3) | 0;
    // Save state, apply the move, recurse, restore.
    const ot = s1twist, of = s1flip, os = s1slice, osp = s1slicePos, ocp = s1cp;
    const pm = EPPERM[m];
    for (let i = 0; i < 12; i++) s1tmp[i] = s1ep[i];
    for (let i = 0; i < 12; i++) s1ep[i] = s1tmp[pm[i]];
    s1twist = nt; s1flip = nf; s1slice = ns; s1slicePos = (ns / 24) | 0;
    s1cp = CP_MOVE[ocp * 18 + m];
    path1[path1Len++] = m;
    if (search1(depth - 1, face)) return true;
    path1Len--;
    s1twist = ot; s1flip = of; s1slice = os; s1slicePos = osp; s1cp = ocp;
    const im = INV[m];
    const pim = EPPERM[im];
    for (let i = 0; i < 12; i++) s1tmp[i] = s1ep[i];
    for (let i = 0; i < 12; i++) s1ep[i] = s1tmp[pim[i]];
  }
  return false;
}
let path1Len = 0;
// Scratch arrays for the phase-1 move candidates, indexed by remaining depth
// (one row per recursion level, so a child call never clobbers its parent).
const CAND_ROWS = 27, CAND_W = 18;
const candM = new Uint8Array(CAND_ROWS * CAND_W), candH = new Uint8Array(CAND_ROWS * CAND_W);
const candT = new Uint16Array(CAND_ROWS * CAND_W), candF = new Uint16Array(CAND_ROWS * CAND_W), candS = new Uint16Array(CAND_ROWS * CAND_W);

// One two-phase attempt: first solution of at most `total` moves, or null when
// the search tree is exhausted or the node budget runs out.
function attempt(total, cap, cube) {
  maxTotal = total;
  nodeCap = cap;
  nodes = 0;
  found2 = null;
  s1twist = twistOf(cube.co);
  s1flip = flipOf(cube.eo);
  s1slice = sliceOf(cube.ep);
  s1slicePos = slicePosOf(cube.ep);
  s1cp = permRank(cube.cp);
  for (let i = 0; i < 12; i++) s1ep[i] = cube.ep[i];
  path1Len = 0;
  try {
    const lo = h1();
    for (let d1 = lo; d1 <= total; d1++) {
      path1Len = 0;
      if (search1(d1, -1)) {
        return path1.slice(0, d1).concat(found2);
      }
    }
  } catch (e) {
    if (e !== BUDGET_EXCEEDED) throw e;
  }
  return null;
}

// Pass 1: a first solution of at most 22 moves (almost always found quickly;
// the 26-move fallback is a safety net that should never trigger).
// Returns [solutionMoves | null, nodesSpent].
function firstSolve(cube, cap) {
  nodes = 0;
  let best = attempt(22, cap, cube);
  let spent = nodes;
  if (best === null) {
    nodes = 0;
    best = attempt(26, Math.max(cap, 200000), cube);
    spent += nodes;
  }
  return [best, spent];
}

// Pass 2: keep shortening a known solution while the budget lasts, down to
// `lowest` moves. The first step (to best.length - 1) may use the whole share;
// deeper steps are capped at 300k nodes each, because hard cubes never find
// them and easy cubes find them cheaply — so a futile deep attempt cannot eat
// the budget a later cube needs for its own first step.
function improve(cube, best, cap, lowest) {
  let spent = 0;
  let first = true;
  for (let total = best.length - 1; total >= lowest; total--) {
    const remaining = cap - spent;
    if (remaining <= 0) break;
    const attemptCap = first ? remaining : Math.min(remaining, 300000);
    first = false;
    nodes = 0;
    const sol = attempt(total, attemptCap, cube);
    spent += nodes;
    if (sol === null) break;
    best = sol;
  }
  return [best, spent];
}

// ---------------------------------------------------------------------------
// Driver.
// ---------------------------------------------------------------------------
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Total node budget for the whole set; tuned so 10 cubes finish well inside
// the 60-second wall on one CPU. Table generation is extra, on top of this.
const TOTAL_NODES = 16000000;
// Per-cube cap for the pass-1 solve (22 moves); the sort makes this generous.
const PASS1_CAP = 3000000;

function writeSolution(id, moves) {
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), moves.map((m) => MOVE_NAME[m]).join(' ') + '\n');
}

function main() {
  buildMoveTables();
  buildPrunTables();
  const ids = readdirSync(INPUT).sort();
  const cubes = [];
  const bests = [];
  let nodesLeft = TOTAL_NODES;
  // Pass 1: every cube gets a solution of at most 22 moves first, so no cube
  // is ever left with a long fallback because a sibling ate the budget.
  for (const id of ids) {
    let moves = [];
    let cube = null;
    try {
      const text = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
      cube = fromFacelets(text);
    } catch (e) {
      cube = null;
    }
    if (cube !== null) {
      const reserve = 1000000 * (ids.length - cubes.length - 1);
      const cap = Math.max(20000, Math.min(PASS1_CAP, nodesLeft - reserve));
      const [sol, spent] = firstSolve(cube, cap);
      nodesLeft -= spent;
      if (sol !== null) moves = sol;
    }
    cubes.push(cube);
    bests.push(moves);
    writeSolution(id, moves);
  }
  // Pass 2, round A: every cube gets one cheap shot at 21 moves (600k nodes).
  // Most cubes find 21 well inside that; the ones that do not keep 22 for now.
  for (let k = 0; k < ids.length; k++) {
    const cube = cubes[k];
    if (cube === null || bests[k].length === 0 || bests[k].length <= 21) continue;
    const cap = Math.min(600000, nodesLeft);
    if (cap <= 0) break;
    const [sol, spent] = improve(cube, bests[k], cap, 21);
    nodesLeft -= spent;
    bests[k] = sol;
    writeSolution(ids[k], sol);
  }
  // Pass 2, round B: concentrate what is left on the cubes still at 22, one at
  // a time with a large cap each, so a hard cube is not starved by an equal
  // share that is just short of what its 21-move search needs. Each straggler
  // is capped at 4.5M nodes and 2M nodes are held back for round C, so one
  // hard cube cannot eat the budget the easy cubes need to drop below 21.
  const stragglers = bests.filter((b) => b.length > 21).length;
  let seenStragglers = 0;
  for (let k = 0; k < ids.length; k++) {
    const cube = cubes[k];
    if (cube === null || bests[k].length === 0 || bests[k].length <= 21) continue;
    seenStragglers++;
    const pool = Math.max(0, nodesLeft - 2000000);
    const cap = Math.max(0, Math.min(4500000, (pool / (stragglers - seenStragglers + 1)) | 0));
    if (cap <= 0) break;
    const [sol, spent] = improve(cube, bests[k], cap, 21);
    nodesLeft -= spent;
    bests[k] = sol;
    writeSolution(ids[k], sol);
  }
  // Pass 2, round C: with whatever budget remains, take cheap shots below 21
  // (easy cubes drop further; hard cubes waste at most 300k each).
  for (let k = 0; k < ids.length; k++) {
    const cube = cubes[k];
    if (cube === null || bests[k].length === 0 || bests[k].length <= 16) continue;
    const left = ids.length - k;
    const cap = Math.max(0, (nodesLeft / left) | 0);
    if (cap <= 0) break;
    const [sol, spent] = improve(cube, bests[k], cap, 16);
    nodesLeft -= spent;
    bests[k] = sol;
    writeSolution(ids[k], sol);
  }
}

main();
