# Browser cutover acceptance

The worker pipeline is the normal entry and has been verified locally with the real Wing Rivals guests. Full performance/gameplay acceptance remains open. This checklist describes the current implementation, not the earlier fixture experiments.

| Area | Verified | Still required |
| --- | --- | --- |
| Ownership | GPU-free simulation/network/guest worker; one OffscreenCanvas GPU owner; independent render loop and SAB handoff | Sustained allocation, memory, churn and resource-retirement audit |
| Input and movement | Held/ordered input, neutral focus loss, prediction/reconciliation, remote-player history; native delay/loss matrix | Live latency/jitter/loss and multiplayer pressure; input latency and correction measurement |
| Rendering/UI | Actual terrain/ship/sky, original HUD/cursor, centered remote nameplate, inherited visibility | Target alignment and required general material/light/animation coverage |
| Combat/lifecycle | Health-owner retirement, server-owned shrinking effects, and controlled NPC/player cleanup/three-second respawn checks; nameplates follow visibility | Live bullet-to-player combat, repeated deaths and weapon/network stress |
| Terrain impacts | Sphere sweep across every fixed step and attached map shape; actual cooked-map normal/overlap tests; controlled Chrome descent deflected away from the hillside with prediction/rendering active | Broader surfaces/corners, live boost impacts, Brave and multiplayer collision/load checks |
| Local projectiles | Current muzzle transform and predicted timeline; primary stream observed forward during flight after boost | Immediate shot feedback, remote projectile interpolation and latency/load validation |
| Recovery | Actual server-close → Retry to fresh workers; stop/reconnect; fullscreen resize | Actual GPU device loss, window commands and deeper cancellation/retirement tests |
| Frame pacing | Short real-game full-window/fullscreen samples near 60 render submissions/sec, no >25 ms interval in retained samples; server pause did not stall rendering | Sustained runs and displayed-frame delivery; a submission counter is not compositor FPS |

The nominal 60 Hz interval is 16.667 ms. A p99 above it is not perfectly uniform pacing. Do not relax thresholds or treat average throughput, editor lifecycle triggers, native transport simulation or synthetic load as proof of smooth multiplayer gameplay.

The [November 19 capture report](benchmarks/wingrivals-independent-2026-11-19.md) records exact builds, dimensions and limits. Later visibility/respawn/projectile changes have functional evidence and regressions, not a new sustained performance certification. The worker milestone has not been deployed by this local validation work.

Start with [Run locally](../../RUN_BROWSER.md); architecture and test commands are in the [engine guide](README.md).
