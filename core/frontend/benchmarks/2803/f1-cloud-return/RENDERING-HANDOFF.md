# Slice `f1-cloud-return` — Rendering Handoff & Decisions

- **Status**: `pending` (implementation and unit/lint gates prepared; matched timings pending operator queue)
- **Base SHA**: `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Branch**: `perf/2803-b53b798571eb-20261229-143037/f1-cloud-return`
- **Public API impact**: None

## Decision

Keep dispatched, non-abortable cloud-cache downloads attached to their `Tile` when the last `TileUser` pans away, while still canceling queued cloud-cache requests.

- `CloudStorageCacheChannel.cancel` skips cancellation unless `request.isQueued`, leaving the active HTTP slot and `tile.request` intact so `TileAdmin.processRequests` can reattach a returning viewport via `req.addUser(user)`.
- `TileRequest.dispatch` snapshots `{ changeset, contentId }` in `_cloudRead` when dispatching on `cloudStorage` and releases the channel's active slot in `finally { onHttpResponse(); }`.
- `TileRequest._isObsolete` and `discardObsolete` reject stale cloud responses before decoding and before applying decoded content (disposing any decoded `RenderGraphic`) whenever the request was replaced or explicitly canceled (`tile.request !== this`), the tree or iModel tiles were disposed, the tile was abandoned, or the iModel changeset ID or tile `contentId` changed.

## Rejected Alternatives

- **Wrapper promise / second request**: Scheduling a second `TileRequest` around the same in-flight promise can double-count active slots, bypass channel concurrency limits, and reorder queued requests.
- **Dropping unselected responses immediately on arrival**: Forces a second full download when a viewport returns shortly after response arrival (during decode).

## Scope & Limitations

- Scoped exclusively to `CloudStorageCacheChannel` and cloud-read obsolescence handling in `TileRequest`.
- RPC, IPC, and dynamic tile request channels and scheduling remain unchanged.
- As before, a started cloud download may finish decoding even if no user returns; no extra copy of raw bytes is retained.
- If a tile's changeset or content ID changes while a cloud download is in flight, the stale download is discarded upon settling and never applied.
