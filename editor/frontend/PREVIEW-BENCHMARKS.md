# Retain partially loaded transform previews

`AgendaGraphicsProvider` used to discard every completed graphic on an agenda change unless all expected owners were present. One invalid placement could keep the entire agenda on that slow path. Retain completed owners of unchanged IDs on the same open briefcase at the same tolerance. For incomplete sets, fence old property reads and decodes before awaiting cancellation. Recheck transaction and tool state after the await. Do not share pending work across generations or change custom providers.

## Controlled comparison with `b7e110decf7`

Exercise the built-in tool with 256 IDs. Hold 192 requests after 64 owners arrive, swap one ID and release the old replies. Separately omit a placement and simulate `onCommit`. Count **new work after the swap**; the first three cases keep 64, 63 and 254 completed owners respectively. Both implementations cancel the 192 outstanding requests in one call when the swap occurs mid-load.

| Selection change | New graphics requests / decodes | First usable preview (ms) | All available previews (ms) |
| --- | ---: | ---: | ---: |
| Replace pending ID | 256 → 192 | 6.45 → 1.25 | 45.12 → 33.58 |
| Replace completed ID | 256 → 193 | 6.41 → 1.42 | 47.17 → 36.01 |
| Missing placement, replace valid ID | 255 → 1 | 6.21 → 0.29 | 46.97 → 6.16 |
| Commit during loading | 256 → 256 | 7.15 → 7.24 | 47.86 → 46.57 |

Node 24.11.1, built client, paired ABBA/BAAB, four runs per version. Times are medians with **simulated** 2 ms property reads, 2 ms graphics requests, 1 ms decodes, 1 ms cancellation and 14 slots. They are not Electron render or real-network latency. Request counts, owner lifetime and stale-reply rejection are the acceptance criteria. A transaction must reload everything.

Run `rushx build && rushx test && rushx lint` from `editor/frontend`. An additional disposable 11-test harness exercised held returns at each stage, missing placements, model and tolerance changes, legacy tools, cancellation failure and exit during cancellation.
