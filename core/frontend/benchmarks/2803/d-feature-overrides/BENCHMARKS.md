# Benchmarks: `d-feature-overrides` (iTwin/itwinjs-backlog#2803)

- **Slice:** `d-feature-overrides`
- **Branch:** `perf/2803-b53b798571eb-20261229-143037/d-feature-overrides`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Measurement status:** `pending` (no timed runs performed in writer worktree; awaiting coordinator benchmark operator)

## Planned Workload

- Cold batch `FeatureOverrides` registration and disposal on a dense multi-feature scene (e.g., `layers-64` / multi-feature batches), comparing control (`BASE`) vs candidate.
- Tracked WebGL override texture count and GPU bytes with zero active overrides vs first override activation.
- Correctness & pick/visual parity checks across selection, hilite mode change (`union` / `intersection`), primary + additional flash (#10152), linked-model overrides/pick exclusions (#10140), and excluded picks.
- Startup smoke comparison per extraction plan §4.

## Commit Progress

| Order | Subject | Status | Measurements |
| --- | --- | --- | --- |
| 1 | Skip redundant initial feature-table scan and version hilite changes | unit/build passed | `pending` |
| 2 | Defer WebGL feature override texture upload until first appearance override | unit/build passed | `pending` |
| 3 | Update allHidden when pick exclusions change during flash or hilite updates | unit/build passed | `pending` |

## Limitations

- Single-scan initialization reduces CPU-side table scanning and avoids an initial `texSubImage2D` update on newly created `PerTargetBatchData` overrides; GPU draw cost on already-initialized batches is unchanged.
- Direct callers of `FeatureOverrides.initFromMap` (default `forImmediateUpdate = false`) intentionally retain their first-update rescan so standalone callers that mutate hilites without target invalidation stay fresh.
- Deferring WebGL texture allocation removes GPU texture creation/deletion for unmodified batches (`byteLength === 0`), while shifting texture allocation to the first appearance/hilite/flash override on a batch; subsequent overrides reuse the allocated texture.
- Updating `_allHidden` during `updateFlashedAndHilited` / `updateFlashed` is a correctness fix preventing batches created during excluded picks from staying permanently hidden until the next full symbology rebuild.
- Cross-browser and Windows/Linux verification remain outstanding until CI/operator runs.
