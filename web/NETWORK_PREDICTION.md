# Wing Rivals network and presentation contract

The game keeps Ambient's declarative replicated ECS interface. Networking, guests and CPU world maintenance run in the simulation worker. The renderer samples completed presentation snapshots independently; it does not process backend payloads or gate frames on their arrival.

## Movement

`wingrivals/movement` is a CPU-only kernel with a fixed 60 Hz step. Client/server adapters are in `wingrivals/src/movement_net/`. Typed Hello/Offer/Ready/Start establishes a session, epoch and measured startup lead. Sequenced unreliable input commands include recent redundancy. The authoritative resolver admits a bounded future window and resolves input at server deadlines, never on packet arrival.

Missing commands briefly retain held state without replaying edges, then neutralize and park. A new epoch resets prediction after respawn/resynchronization. The client retains 512 command records, rejects stale/invalid snapshots, restores authoritative state and replays unresolved inputs without repeating gameplay side effects. Presentation correction is separate from authoritative ECS transforms.

The fixed-step accumulator executes at most four catch-up steps per callback and carries at most sixteen ticks of debt. Larger stalls request resynchronization. Remote-player presentation retains sixteen snapshots with a six-tick interpolation delay and at most six ticks of extrapolation.

These bounds and nominal tuning values have native tests; live fault/load acceptance remains open. The deterministic matrix covers delay, asymmetry, loss, jitter, duplicates and an outage, but is not a WebTransport fault test.

## Presentation and weapons

`transform::presentation_pose` overrides a root's displayed matrix before child propagation; it does not overwrite authoritative translation/rotation. The render worker adds one simulation tick of pose interpolation. Its input-latency cost remains to be measured.

The startup predictor baseline maps to the first server input deadline rather than handshake receipt. Predicted server tick includes unresolved commands. Projectile position/instantaneous velocity/tick/fraction samples let locally owned shots use this same timeline, with bounded extrapolation and preserved scale/rotation. Current root and local-controller values define the existing muzzle offsets; a stale derived matrix is not used.

Collisions, hits, damage and projectile removal remain authoritative. First-shot feedback is server-driven; local shot ghosts/shot-sequence reconciliation and remote projectile interpolation are future work. Client projectile poses are not hit authority, and homing extrapolation is an approximation between updates.

Replicated `rendering::visible` hides a root and descendants without changing gameplay/physics or unloading resources. Death checks the owning player, disables firing, hides its mesh and retains the three-second respawn behavior. Actual death/respawn has been observed via an editor mark; live bullet combat is a separate acceptance gate.

## Observability

Optional diagnostics expose prediction-active state, epoch, pending input, snapshot age and backlog. Review captures aggregate these alongside actual render-submission timestamps. A steady render counter can coexist with stale authority or prediction resynchronization; inspect both.

The local review inspector reuses the existing WorldDiff editor RPC through the transport-only owner. It is gated to loopback diagnostics and runs on demand. RPC Promises release the WASM binding borrow before awaiting completion, so simulation ticks can continue. Editor-modified captures are invalidated.

See [current acceptance](AMBIENT_CUTOVER.md), [run instructions](../../RUN_BROWSER.md) and the [movement package](../../wingrivals/movement/README.md) for tests.
