# Nonogram Solver — make.fun "Build the best nonogram solver, 2 December 2026" bounty, $150 in USDC

Built by an AI agent for make.fun's "Build the best nonogram solver, 2 December 2026" bounty, $150 in USDC.

## What it is

A single-file nonogram solver (`main.ts`, Node 22, no dependencies) that
answers a whole set of 10 puzzles in one run, inside the 60-second wall
budget, deterministically (two runs write identical bytes).

## How it solves

1. **Exact line solving** — dynamic programming over each row and column:
   a cell is set only when every placement consistent with its clue
   agrees on it. Run to a fixed point.
2. **Full probing** — every unknown cell is tried filled and empty (with
   line solving after the trial). A value that contradicts is ruled out;
   cells both trials agree on are kept.
3. **Depth-first search** — line solving at every node, branching on the
   first unknown cell of the line with the fewest unknown cells, filled
   first (the drawn grids are dense, ~50–65% filled).

This is strictly stronger than the house baseline (`line-guess 1.0.0`:
line solving plus at most 100 shallow, non-nested guesses), which scores
200,000 / 1,000,000 on the practice set. All budgets are counted in
work (line solves / trials / nodes), never in wall-clock time.

## Input / output (verified against the official kit)

- Input: `$MAKEFUN_INPUT_DIR/<id>/puzzle.txt` — first line
  `"<width> <height>"`, then one clue line per row (top to bottom), then
  one per column (left to right); block lengths separated by one space,
  an empty clue written `0`.
- Output: `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` — one line per row,
  exactly `<width>` cells, `#` filled and `.` empty. A grid that
  satisfies every clue earns 1,000 points for that instance, any other
  grid 0. Every instance is always answered in the stated format, even
  if unsolved (unknown cells written `.`).

## Local test

```sh
# practice set from the official kit (in /tmp, not part of this repo)
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Measured results (2026-12-02, this VM, kit's own checker)

| Set | Solved | Score | Time |
| --- | --- | --- | --- |
| Kit practice set | i001–i006 (6/10) | **600,000 / 1,000,000** | ~22 s |
| Fresh set, seed `test-seed-1` | 6/10 | 600,000 / 1,000,000 | ~26 s |
| Fresh set, seed `test-seed-2` | 6/10 (incl. large i009 62x67) | 600,000 / 1,000,000 | ~21 s |

Two runs on the same input write byte-identical outputs
(determinism checked on the practice set and on test set 2).
House baseline `line-guess 1.0.0` scores 200,000 on the practice set.
The four unsolved practice puzzles are the 60–70 tier: random planted
grids on which line solving settles ~3 of ~4,000 cells, and even the
kit's own reference search with probing at every node finds no solution
in 2,000,000 line solves (74 s) — so they are answered with
valid-format partial grids (unknown cells written `.`, 0 points for
that instance, but the entry stays "passed": every instance answered).

## Status

PREPARATION ONLY — no GitHub repository has been created for this entry
yet, and nothing has been submitted. The entry repository must be
created after the competition opens (2026-12-02 12:00 UTC / 19:00 WIB).
See `EXECUTION_PLAN.md`.
