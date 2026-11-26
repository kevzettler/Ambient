# Real Wing Rivals independent-worker measurements — November 19

Capture scope: November 19 build. For current implementation and remaining gates, see [acceptance](../AMBIENT_CUTOVER.md). Later visibility, respawn and projectile fixes are not measured by these captures.

Normal startup uses the same `game-host.ts`, simulation worker and render worker as the review page used here. The old App/ClientGameState browser renderer is not running. These are real server/guest game captures, with original native HUD and compiled assets, not synthetic movement fixtures. Normal-entry startup was also checked separately: scene/HUD visible, prediction active, one GPU device and advancing counters near 60 Hz.

Chrome on the development Mac, DPR 2, DevTools/tracing closed. The review page updates diagnostics once per second. Measurements are timestamps after actual `frame_from_input` render submissions, not compositor/displayed-frame FPS. Each capture lasts approximately 15 seconds and retains 901 timestamps. CPU values are elapsed outer worker frame work around the renderer call, not GPU execution time. Capture instrumentation uses preallocated arrays and exports after completion; this is low overhead, not zero observer overhead.

| Condition | Backing size | Submissions/sec | Interval p99 | Max interval | >25 ms | >33.333 ms | CPU p99 / max |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Warm HUD/terrain, parked | 2880 × 1464 | 60.0045 | 18.245 ms | 18.730 ms | 0 | 0 | 2.540 / 3.560 ms |
| Steering, boost and primary firing | 2880 × 1464 | 60.0025 | 17.875 ms | 22.515 ms | 0 | 0 | 2.405 / 7.905 ms |
| Four-second server pause | 2880 × 1464 | 60.0016 | 17.900 ms | 19.375 ms | 0 | 0 | 2.320 / 3.330 ms |
| Fullscreen, steering and boost | 2880 × 1624 | 59.9992 | 17.750 ms | 18.165 ms | 0 | 0 | 2.170 / 2.370 ms |

Raw: [warm HUD](wingrivals-independent-hud-2026-11-19.json), [active](wingrivals-independent-active-2026-11-19.json), [interruption](wingrivals-independent-outage-2026-11-19.json), [fullscreen](wingrivals-independent-fullscreen-2026-11-19.json). The fullscreen export also contains the earlier interruption sample; do not count that duplicated result as another run. The warm HUD capture preceded CPU layout/picking/font-feedback and shared-host refactoring. Later captures use those changes. Screenshots verified the terrain/aircraft and original resource bars; scene views and input timing were not held identical, so this is not an A/B GPU benchmark.

The nominal 60 Hz interval is 16.667 ms. A p99 above it is not evidence of perfectly uniform pacing. These short runs show near-60 throughput without the earlier multi-frame gaps; they do not prove smooth displayed delivery, sustained performance or hardware-independent results. No threshold has been relaxed to label these a final pass.

## Prediction and interruption

| Condition | Prediction samples | Inactive samples | Epoch changes within capture | Max snapshot age | Max fixed-step backlog | Max pending |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Warm HUD | 936 | 0 | 0 | 163.205 ms | 16.622 ms | 19 |
| Active | 933 | 0 | 0 | 113.245 ms | 16.658 ms | 23 |
| Server pause | 937 | 191 | 0 | 990.645 ms | 16.660 ms | 67 |
| Fullscreen | 938 | 0 | 0 | 66.190 ms | 16.665 ms | 11 |

The local server owning loopback UDP 9000 (PID 35258) received SIGSTOP at 16:39:36.771 UTC and SIGCONT at 16:39:40.777 UTC. A `finally` block resumed it. The capture began at 16:39:25.806 UTC and ended approximately 15 seconds later, so the pause occupies its final four seconds and recovery is mostly outside the timing window. Rendering continued without a multi-frame gap while authoritative updates stopped. Prediction became inactive, then was observed active after resume. Its epoch was 2 during the interruption capture and 4 in the later fullscreen capture: zero changes *within* the interruption sample must not be interpreted as no recovery/resynchronization afterward. Correction magnitude and visual recovery have not been quantified. Snapshot age aggregation stops while prediction is inactive, so 990.645 ms does not describe the total outage duration.

This is a real authoritative-update interruption, not packet-loss, RTT or jitter emulation. Native resolver/predictor matrix tests remain separate evidence. The repeated 15-second runs are not sustained memory/GC or many-player acceptance.

## Other functional observations

Two real Chrome clients connected, and one rendered the other's aircraft and centered text nameplate with fonts ready. Background throttling makes this a functional multiplayer check, not two fully visible clients at load. Native steering, boost and primary fire changed the scene/HUD. Fullscreen transition resized the render surface; leaving fullscreen continued rendering. Stop followed by Connect created a fresh resource-ready worker session with prediction active and one device. At capture time, actual GPU device loss and server-close retry had not been tested. Later server-close Retry checks are recorded in the current acceptance checklist.

These samples do not certify sustained allocation/resource retirement, multiplayer pressure, live loss/jitter, input latency or displayed-frame delivery. See the current checklist for subsequent functional verification; no deployment or full-cutover acceptance claim follows from these captures.
