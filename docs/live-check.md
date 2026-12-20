# Live check — 2026-12-20

Deployed Worker (free plan, D1 in WEUR) against a real Hevy account, on a copy of one routine only.

## Run 1
- Workout saved in Hevy → `workout.created` webhook → event `done`, routine PUT about 1.2 s after receipt. Only the managed copy changed.
- Each exercise kept the user's own pinned note and gained exactly one `Rack · …` note.
- **Bug found:** the gym was guessed from history, so a machine stack topped out at a lower rung. A heavier weight the user had really lifted was snapped *down*, with a false "you lifted it last time" note.
- Undo from the feed restored weights, ranges and notes exactly, and rolled back the progression state.

## Fix (commits c55b477, 42a7bd8, 834a521)
- A weight logged on working sets is learned into list-type equipment (machine stacks, dumbbells, fixed, bodyweight add-ons). The change card stores `{equipmentId, grams}` and that weight is merged into the current spec at write time.
- Rack never snaps below a weight that was actually lifted.
- Likely typos are not learned and the exercise is left unchanged. A typo means the weight is over 2× the plan and over 1.5× the top rung, or the grown spec fails the API limits.
- Learning tolerance is 10 g, so pound users don't get near-duplicate rungs.
- Undo never touches equipment.

## Run 2 (after deploy)
- Same workout logged again → processed in about 1.1 s.
- The heavier weights stayed in the routine, with targets raised at those weights.
- Both weights were added to the gym's stacks.
- Notes behaved as in run 1.

## Known, deferred
- A gym edit made during the 1–2 s while a workout is processing can be overwritten for that one equipment. Planned fix: compare-and-set.
- A genuine jump over 2× the plan is skipped silently. The UI should surface it.
