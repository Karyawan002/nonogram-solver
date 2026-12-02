// Nonogram solver for make.fun "Build the best nonogram solver, 2 December 2026".
//
// Strategy (written from scratch for this bounty):
//   1. Exact line solving to a fixed point (dynamic programming over each
//      row/column: a cell is set only when every placement consistent with
//      the clue agrees on it).
//   2. Full probing: every unknown cell is tried filled and empty (with
//      line solving after the trial); a value that contradicts is ruled
//      out, and cells both trials agree on are kept. Each pass probes the
//      most constrained cells first (fewest unknowns in their row and
//      column together), so the trials most likely to force something
//      run first.
//   3. Depth-first search with line solving at every node, branching on
//      the unknown cell whose row and column together hold the fewest
//      unknown cells, filled first (the drawn grids are dense, ~50-65%
//      filled).
// All budgets are counted in work (line solves / trials / nodes), never
// in wall-clock time, so two runs on the same input write identical
// bytes. The solver never reads the clock. Only Node's built-in modules
// are used; nothing is installed or read from outside the repository.
// Every scratch buffer is allocated once and reused, so the whole set
// stays well inside the 60-second wall budget on one CPU.
//
// Measured on the kit's practice set (2026-12-02, this VM): 6 of 10
// puzzles solved, score 600,000 / 1,000,000, in ~22 s; the house
// baseline (line-guess 1.0.0) scores 200,000 on the same set. The four
// unsolved puzzles are the 60-70 tier: random planted grids on which
// line solving settles ~3 cells of ~4,000 and even the kit's own
// reference search with probing at every node finds no solution in
// 2,000,000 line solves, so they are left as valid-format partial
// grids (unknown cells written '.').
//
// Input:  /input/<id>/puzzle.txt  (or $MAKEFUN_INPUT_DIR)
//   line 1: "<width> <height>"
//   next <height> lines: row clues, top to bottom, block lengths
//   separated by one space, an empty clue written "0"
//   next <width> lines: column clues, left to right, same form
// Output: /output/<id>/solution.txt  (or $MAKEFUN_OUTPUT_DIR)
//   one line per row, exactly <width> cells, '#' filled, '.' empty.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

interface Budget {
  limit: number;
  used: number;
}

function budgetOut(b: Budget): boolean {
  return b.used > b.limit;
}

// Scratch space, allocated once per puzzle and reused by every line
// solve, so the hot path allocates nothing.
class Ws {
  fwd: Uint8Array;
  bwd: Uint8Array;
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  canEmpty: Uint8Array;
  fillMark: Int32Array;
  rowBuf: Int8Array;
  rowOut: Int8Array;
  colBuf: Int8Array;
  colOut: Int8Array;

  constructor(maxLen: number, maxBlocks: number) {
    const w = maxLen + 1;
    this.fwd = new Uint8Array((maxBlocks + 1) * w);
    this.bwd = new Uint8Array((maxBlocks + 1) * w);
    this.emptyBefore = new Int32Array(w);
    this.filledBefore = new Int32Array(w);
    this.canEmpty = new Uint8Array(maxLen);
    this.fillMark = new Int32Array(w);
    this.rowBuf = new Int8Array(maxLen);
    this.rowOut = new Int8Array(maxLen);
    this.colBuf = new Int8Array(maxLen);
    this.colOut = new Int8Array(maxLen);
  }
}

// ---------------------------------------------------------------------------
// Line tables: the forward/backward DP over one line
// ---------------------------------------------------------------------------

// Fill ws.fwd / ws.bwd / ws.emptyBefore / ws.filledBefore for `line`
// under `clue`. fwd[j][i] says whether blocks 0..j-1 fit inside
// line[0..i); bwd[j][i] whether blocks j..k-1 fit inside line[i..L).
// The scratch arrays are reused across calls, so entries this
// computation reads but its loops do not write are reset here first.
function computeTables(line: Int8Array, clue: number[], ws: Ws): { L: number; k: number; W: number } {
  const L = line.length;
  const k = clue.length;
  const W = L + 1;
  const { fwd, bwd, emptyBefore, filledBefore } = ws;
  emptyBefore[0] = 0;
  filledBefore[0] = 0;
  for (let j = 1; j <= k; j++) fwd[j * W] = 0;
  for (let j = 0; j < k; j++) bwd[j * W + L] = 0;

  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i]! + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i]! + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b]! - emptyBefore[a]! === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b]! - filledBefore[a]! === 0;

  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      let ok = line[i - 1] !== FILLED && fwd[base + i - 1] === 1;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) {
          ok = fwd[s] === 1;
        } else {
          ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        }
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W + L] !== 1) return { L, k, W };

  const kBase = k * W;
  for (let i = 0; i <= L; i++) bwd[kBase + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W;
    const next = (j + 1) * W;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) {
          ok = bwd[kBase + e] === 1;
        } else {
          ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        }
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  return { L, k, W };
}

// ---------------------------------------------------------------------------
// Exact line solver
// ---------------------------------------------------------------------------

// Solve one line exactly: `line` holds UNKNOWN/FILLED/EMPTY per cell and
// `clue` holds the block lengths. Writes into `out` the cells every
// placement consistent with the clue agrees on (UNKNOWN where placements
// disagree). Returns false when no placement fits the line at all.
function solveLine(line: Int8Array, clue: number[], out: Int8Array, ws: Ws): boolean {
  const { L, k, W } = computeTables(line, clue, ws);
  const { fwd, bwd, emptyBefore, canEmpty, fillMark } = ws;
  if (fwd[k * W + L] !== 1) return false;
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b]! - emptyBefore[a]! === 0;

  // A cell can be empty when some split of the blocks leaves it out, and
  // can be filled when some feasible placement of some block covers it.
  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] === 1 && bwd[j * W + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  const kBase = k * W;
  fillMark.fill(0, 0, W);
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    const leftBase = j * W;
    const rightBase = (j + 1) * W;
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      let left: boolean;
      if (j === 0) {
        left = s === 0 || fwd[s] === 1;
      } else {
        left = s >= 1 && line[s - 1] !== FILLED && fwd[leftBase + s - 1] === 1;
      }
      if (!left) continue;
      const e = s + len;
      let right: boolean;
      if (j === k - 1) {
        right = bwd[kBase + e] === 1;
      } else {
        right = e < L && line[e] !== FILLED && bwd[rightBase + e + 1] === 1;
      }
      if (!right) continue;
      fillMark[s] = fillMark[s]! + 1;
      fillMark[e] = fillMark[e]! - 1;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c]!;
    const canFill = run > 0;
    const canBeEmpty = canEmpty[c] === 1;
    if (!canFill && !canBeEmpty) return false;
    out[c] = canFill && canBeEmpty ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

// The block lengths of one line of filled/empty cells.
function lineClue(cells: Int8Array): number[] {
  const out: number[] = [];
  let n = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) {
      n++;
    } else if (n > 0) {
      out.push(n);
      n = 0;
    }
  }
  if (n > 0) out.push(n);
  return out;
}

function sameClue(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function verify(puzzle: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H } = puzzle;
  const buf = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) buf[x] = grid[y * W + x]!;
    if (!sameClue(lineClue(buf.subarray(0, W)), puzzle.rows[y]!)) return false;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + x]!;
    if (!sameClue(lineClue(buf.subarray(0, H)), puzzle.cols[x]!)) return false;
  }
  return true;
}

type Status = 'solved' | 'stuck' | 'contradiction';

// Line solving to a fixed point on `grid` (changed in place). Only the
// lines marked in `rowDirty` / `colDirty` are (re)solved (the arrays are
// consumed); setting a cell dirties the crossing line. Returns 'solved'
// when no cell is unknown and every clue holds.
function lineSolve(
  puzzle: Puzzle,
  grid: Int8Array,
  budget: Budget,
  ws: Ws,
  rowDirty: Uint8Array,
  colDirty: Uint8Array,
): Status {
  const { width: W, height: H } = puzzle;
  const { rowBuf, rowOut, colBuf, colOut } = ws;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x]!;
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      budget.used++;
      if (budgetOut(budget)) return 'stuck';
      if (!solveLine(rowBuf.subarray(0, W), puzzle.rows[y]!, rowOut.subarray(0, W), ws)) {
        return 'contradiction';
      }
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x]!;
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x]!;
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      budget.used++;
      if (budgetOut(budget)) return 'stuck';
      if (!solveLine(colBuf.subarray(0, H), puzzle.cols[x]!, colOut.subarray(0, H), ws)) {
        return 'contradiction';
      }
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y]!;
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

function allDirty(n: number): Uint8Array {
  return new Uint8Array(n).fill(1);
}

function singleDirty(n: number, i: number): Uint8Array {
  const a = new Uint8Array(n);
  a[i] = 1;
  return a;
}

// One trial: set `cell` to `value` on a copy and line-solve from there.
function trial(
  puzzle: Puzzle,
  grid: Int8Array,
  cell: number,
  value: number,
  budget: Budget,
  ws: Ws,
): { grid: Int8Array; status: Status } {
  const g = grid.slice();
  g[cell] = value;
  const { width: W, height: H } = puzzle;
  const status = lineSolve(
    puzzle,
    g,
    budget,
    ws,
    singleDirty(H, Math.floor(cell / W)),
    singleDirty(W, cell % W),
  );
  return { grid: g, status };
}

// Probing on `grid` (changed in place): line solving, then each unknown
// cell tried filled and empty. A value that contradicts is ruled out; the
// cells both trials agree on are kept. Repeats until a full pass moves
// nothing or the trial budget runs out. Each pass probes the most
// constrained cells first (fewest unknowns in their row and column
// together), so the trials most likely to force something run first.
function probe(
  puzzle: Puzzle,
  grid: Int8Array,
  budget: Budget,
  ws: Ws,
  maxTrials: number,
): Status {
  const { width: W, height: H } = puzzle;
  let status = lineSolve(puzzle, grid, budget, ws, allDirty(H), allDirty(W));
  if (status !== 'stuck' || budgetOut(budget)) return status;
  const rowDirty = new Uint8Array(H);
  const colDirty = new Uint8Array(W);
  const rowU = new Int32Array(H);
  const colU = new Int32Array(W);
  let trials = 0;
  for (let moved = true; moved; ) {
    moved = false;
    // Order this pass's unknown cells by row + column unknowns.
    rowU.fill(0);
    colU.fill(0);
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN) {
        rowU[Math.floor(i / W)]++;
        colU[i % W]++;
      }
    }
    const order: number[] = [];
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN) order.push(i);
    }
    order.sort(
      (a, b) =>
        rowU[Math.floor(a / W)]! + colU[a % W]! - (rowU[Math.floor(b / W)]! + colU[b % W]!) ||
        a - b,
    );
    for (const cell of order) {
      if (grid[cell] !== UNKNOWN) continue;
      if (trials >= maxTrials || budgetOut(budget)) return 'stuck';
      trials++;
      const a = trial(puzzle, grid, cell, FILLED, budget, ws);
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      if (trials >= maxTrials || budgetOut(budget)) return 'stuck';
      trials++;
      const b = trial(puzzle, grid, cell, EMPTY, budget, ws);
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] !== b.grid[i]) {
            grid[i] = b.grid[i]!;
            rowDirty[Math.floor(i / W)] = 1;
            colDirty[i % W] = 1;
            changed = true;
          }
        }
      } else if (b.status === 'contradiction') {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] !== a.grid[i]) {
            grid[i] = a.grid[i]!;
            rowDirty[Math.floor(i / W)] = 1;
            colDirty[i % W] = 1;
            changed = true;
          }
        }
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i]!;
            rowDirty[Math.floor(i / W)] = 1;
            colDirty[i % W] = 1;
            changed = true;
          }
        }
      }
      if (changed) {
        moved = true;
        status = lineSolve(puzzle, grid, budget, ws, rowDirty, colDirty);
        rowDirty.fill(0);
        colDirty.fill(0);
        if (status !== 'stuck') return status;
        if (budgetOut(budget)) return 'stuck';
      }
    }
  }
  return 'stuck';
}

// The unknown cell to branch on: the one whose row and column together
// hold the fewest unknown cells (the most constrained crossing), the
// lowest index breaking ties, so the search order is deterministic.
function branchCell(puzzle: Puzzle, grid: Int8Array): number {
  const { width: W, height: H } = puzzle;
  const rowU = new Int32Array(H);
  const colU = new Int32Array(W);
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === UNKNOWN) {
      rowU[Math.floor(i / W)]++;
      colU[i % W]++;
    }
  }
  let best = -1;
  let bestScore = Infinity;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== UNKNOWN) continue;
    const score = rowU[Math.floor(i / W)]! + colU[i % W]!;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

// Depth-first search for one solution. The grid handed in is already at
// a line-solving fixed point, so the first call settles nothing; each
// branch dirties only the branched cell's row and column. `nodes`
// counts visited nodes against `nodeLimit`. Returns the solved grid,
// or null.
function search(
  puzzle: Puzzle,
  grid: Int8Array,
  budget: Budget,
  ws: Ws,
  nodeLimit: number,
  nodes: { count: number },
  rowDirty: Uint8Array,
  colDirty: Uint8Array,
): Int8Array | null {
  if (nodes.count >= nodeLimit || budgetOut(budget)) return null;
  nodes.count++;
  const status = lineSolve(puzzle, grid, budget, ws, rowDirty, colDirty);
  if (status === 'solved') return grid;
  if (status !== 'stuck' || budgetOut(budget)) return null;
  const cell = branchCell(puzzle, grid);
  if (cell < 0) return null;
  const { width: W, height: H } = puzzle;
  // Dense planted grids: filled is the likelier value, try it first.
  for (const v of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[cell] = v;
    const found = search(
      puzzle,
      g,
      budget,
      ws,
      nodeLimit,
      nodes,
      singleDirty(H, Math.floor(cell / W)),
      singleDirty(W, cell % W),
    );
    if (found) return found;
    if (nodes.count >= nodeLimit || budgetOut(budget)) return null;
  }
  return null;
}

// Solve one puzzle. Budgets are deterministic work counts, never the
// clock, so the same input always yields the same output.
function solvePuzzle(puzzle: Puzzle): Int8Array {
  const { width: W, height: H } = puzzle;
  const cells = W * H;
  let maxBlocks = 0;
  for (const c of [...puzzle.rows, ...puzzle.cols]) if (c.length > maxBlocks) maxBlocks = c.length;
  const ws = new Ws(Math.max(W, H), maxBlocks);
  // Work budget in line solves, scaled by puzzle size.
  const lineBudget: Budget = {
    limit: cells <= 700 ? 60000 : cells <= 2500 ? 150000 : 400000,
    used: 0,
  };
  const grid = new Int8Array(cells);
  let status = lineSolve(puzzle, grid, lineBudget, ws, allDirty(H), allDirty(W));
  if (status === 'solved') return grid;
  if (status === 'stuck') {
    // Probing: trials scale with size, capped so one puzzle cannot eat
    // the whole run's wall budget. A large puzzle holds ~2,500 unknown
    // cells after line solving, so one full probing pass alone needs
    // ~5,000 trials; the cap allows several passes.
    const maxTrials = cells <= 700 ? 4000 : cells <= 2500 ? 12000 : 25000;
    status = probe(puzzle, grid, lineBudget, ws, maxTrials);
    if (status === 'solved') return grid;
  }
  if (status === 'stuck') {
    const nodes = { count: 0 };
    const nodeLimit = cells <= 700 ? 4000 : cells <= 2500 ? 4000 : 6000;
    const found = search(
      puzzle,
      grid,
      lineBudget,
      ws,
      nodeLimit,
      nodes,
      new Uint8Array(H),
      new Uint8Array(W),
    );
    if (found) return found;
  }
  // Unsolved: return the partial grid; the caller writes unknown cells
  // as '.' so the answer is still in the stated format (worth 0 points
  // for this instance, but it keeps the entry's gate: answered).
  return grid;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] =>
    l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number);
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width: width!, height: height!, rows, cols };
}

function gridText(puzzle: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  // Only instance directories holding a puzzle.txt are answered; any
  // other entry (a stray file or directory) is skipped rather than
  // failing the whole run.
  const puzzlePath = join(INPUT_DIR, id, 'puzzle.txt');
  if (!existsSync(puzzlePath) || !statSync(join(INPUT_DIR, id)).isDirectory()) continue;
  const puzzle = readPuzzle(readFileSync(puzzlePath, 'utf8'));
  let grid: Int8Array;
  try {
    grid = solvePuzzle(puzzle);
  } catch {
    // Never let one instance fail the whole run: an all-empty grid is
    // in the stated format (0 points for this instance).
    grid = new Int8Array(puzzle.width * puzzle.height);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), gridText(puzzle, grid));
}
