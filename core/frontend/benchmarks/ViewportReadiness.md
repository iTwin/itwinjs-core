# Small edits while another viewport is loading

Baseline `b7e110decf7`. The shared element graphics channel can still have hundreds of requests when a different viewport's last edited tile completes. Both scene invalidation and the explicit scene-wait shortcut used channel-wide activity. The viewport could wait for the 150 ms coalescing timer even though its own graphics were ready.

Let the normal invalidation through when the completed request still belongs to this viewport and the remaining edit tiles are ready or not found. For an explicit wait, recheck after the request detaches and leave `onRender` responsible for completion. Limit the scan to sets no larger than one dispatch wave (14 by default). Larger selections keep coalescing. Do not allocate a second per-user tile index or change dispatch priority, concurrency, or decode budgets.

## Measurements

- In a Chromium prototype with a second per-user index, a mock 4 ms fetch and 1 ms decode, one edit against 500 background requests took 158.95 → 9.15 ms median from ready to draw. Reversing registration gave 158.70 → 10.05 ms, and sharing a tile gave 157.60 → 7.10 ms. Background drain p95 stayed between 198 and 202 ms. Tracking 2,000 requests added 0.25 ms to a single-view median, so that implementation was not retained.
- For the **integrated bounded check**, exercise `Viewport.onRequestStateChanged` under Node 24.11.1 with the real coalescing timer, one completed tile in the viewport set and the channel reporting 500 pending. Measure until `invalidateScene` is called, not until drawing. ABBA, six callbacks per block, no intervening redraws. All 12 baseline callbacks waited 150.4–151.4 ms; all 12 candidate callbacks invalidated within 0.1 ms. With an idle queue, 100k callbacks took 1.77 / 2.67 ms before and 1.23 / 1.40 ms after (block medians, 11 samples). No idle speedup claimed.

Run `rushx test src/test/Viewport.test.ts src/test/tile/TileRequestChannel.test.ts --maxWorkers=1` from `core/frontend`. The tests cover another unresolved foreground tile, background activity, an outstanding decode, close and render failure. This is not a measured 150 ms saving for everyday edits: another redraw or a draining channel can already end the wait sooner.
