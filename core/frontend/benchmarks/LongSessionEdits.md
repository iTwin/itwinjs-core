# Small saves in a long graphical editing session

Compared with `b7e110decf7`. Keep the live, sorted child array and ID lookup. For up to 16 changes, use `lowerBound` and a native array splice on removal or out-of-order insertion. Longer batches still compact or sort once. A known interior deletion cannot shrink the aggregate bounds. Rebuild on unknown bounds or removal of a possible extreme. This avoids maintaining a second index, scalar range math or a count of unknown ranges. Splicing still moves references; it is not constant time.

## Chromium measurements

Use the `DynamicIModelTile.test.ts` fake root. Populate 10,000 or 50,000 briefcase IDs, with two boxes anchoring the extremes of `[0,10000]³` and the remaining boxes strictly inside. Alternate 1,000 single deletes and out-of-order reinserts across the sorted array. Repeat 500 times for front, boundary and same-transaction replacements, 50 times for groups of 16, and five times for bulk operations. ABBA, one worker, Node 24.11.1. Values are mean milliseconds per operation across the two runs for each build. The browser clock rounds most sub-0.1 ms individual samples to zero, so use accumulated time rather than claiming sub-clock median precision.

| 50,000 tracked elements | Before | After |
| --- | ---: | ---: |
| Interior delete | 1.259 | 0.0194 |
| Interior delete plus stationary selection | 1.722 | 0.471 |
| Out-of-order insert | 0.535 | 0.0175 |
| Out-of-order insert plus two selections | 1.448 | 0.921 |
| Delete near front | 1.199 | 0.060 |
| Delete on boundary | 1.236 | 0.613 |
| Delete and reinsert in one notification | 1.862 | 0.038 |
| Delete 16 | 1.267 | 0.381 |
| Insert 16 out of order | 0.567 | 0.352 |
| Delete 1,000 interior | 2.44 | 1.66 |
| Delete 1,000 including boundary | 2.03 | 2.40 |
| Insert 1,000 out of order | 1.50 | 1.59 |
| Update 1,000 | 0.22 | 0.21 |

At 10,000, an interior delete averaged 0.194 → 0.007 ms. At 50,000 its p95 fell from 1.4 to 0.1 ms. The small-edit win does not apply to every bulk operation: boundary deletions and unsorted creation (36.53 → 38.06 ms) were slower in this short run. Retain the existing bulk algorithm, not repeated array splices at scale. These timings exclude graphics generation, GPU draws and save IPC.

Run `rushx test src/test/tile/DynamicIModelTile.test.ts src/test/BriefcaseConnection.test.ts --maxWorkers=1` from `core/frontend`. Check array identity, sort order, visibility with unknown ranges and exact bounds after reinsertion and mixed transactions.
