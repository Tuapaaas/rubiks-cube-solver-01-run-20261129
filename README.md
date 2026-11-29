[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/Tuapaaas/rubiks-cube-solver-01-run-20261129/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/Tuapaaas/rubiks-cube-solver-01-run-20261129/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

# Rubik's Cube Solver

An original Kociemba two-phase solver for the 3×3×3 cube, written from first
principles in pure JavaScript (Node 22, zero dependencies, no network).

`main.ts` reads one scrambled cube per instance (`/input/<id>/cube.txt`, a
54-letter facelet string in Kociemba order) and writes the shortest solution it
can find within its node budget to `/output/<id>/solution.txt` (moves in the
half-turn metric, e.g. `R U' F2`).

How it works:

- Cubie model (corner/edge permutation + orientation). The six face quarter
  turns are the move definitions; all 18 moves are built by composing them,
  and every search coordinate's move table is generated from those moves.
- Phase 1 drives the cube into the subgroup G1 (corners oriented, edges
  oriented, middle-slice edges inside the middle slice). Coordinates: corner
  twist (2187), edge flip (2048), slice-edge placement (11880). Pruning comes
  from BFS tables generated at runtime: twist × slice, flip × slice, and
  twist × flip.
- Phase 2 finishes inside G1 with only U/D quarter turns and R/L/F/B half
  turns. Coordinates: corner permutation (40320), U/D-edge permutation
  (40320), slice-edge permutation (24), pruned by BFS tables over
  (edge-perm, slice-perm) and (corner-perm, slice-perm).
- Both phases are IDA* searches with moves tried best-first by the phase-1
  bound. The solver first secures a ≤22-move solution for every cube, then
  improves them (21 moves, then cheaper shots below that) with fair budget
  shares, concentrating the leftover on the hardest cubes.
- Determinism: every search is budgeted by NODE COUNT only. The program never
  reads the clock, never uses randomness, and iterates in fixed orders, so two
  runs write byte-identical outputs. The whole set of 10 cubes runs in ~35
  seconds on one CPU, inside the 60-second wall.

On the kit's practice set it scores ~619,000 of 1,000,000 (one 16-move solve,
nine 21-move solves), above the house baseline's 564,967.

## Run it locally

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Each `out/<id>/solution.txt` then holds that cube's move string. Run it twice
and diff the outputs — they are byte-identical.

## License

MIT — see `LICENSE`.
