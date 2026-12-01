# Ambient browser worker runtime

The normal `www/index.html` entry starts the current independent-worker client. For the Wing Rivals workspace's complete startup procedure, see [Run locally](../../RUN_BROWSER.md). Build the engine and game revisions together.

## Ownership

| Owner | Responsibilities |
| --- | --- |
| Browser host (`www/src/runtime/game-host.ts`) | DOM input, focus, resize, worker lifetime, connection/error UI |
| Simulation worker | Actual WebTransport/replication, ECS, client game guests, prediction/reconciliation, CPU layout/picking and presentation publication |
| Render worker | Sole GPU device, OffscreenCanvas, GPU assets, native UI/fonts and independent animation-frame loop |

The simulation asset cache has no GPU resource; GPU requests are denied in the host and simulation realms. The render worker receives presentation state and resource lifecycle, not backend payloads. Rendering does not wait for network updates or simulation callbacks.

Presentation uses a preallocated SPSC SharedArrayBuffer triple buffer with atomic ownership. Version 2 reserves 256 slots (255 roots plus a camera); each snapshot root has 40 values, and each render input has 38. Numeric pose, scale, visibility, color and UI geometry travel in this buffer. Input has a separate preallocated SAB with held/cursor state and 64 ordered edge records. Focus boundaries can wake the worker; ordinary input frames do not post messages. Reliable MessagePort traffic carries bounded entity/resource lifecycle and changed font-layout metrics.

The handoff has fixed steady-state storage. This does **not** mean the whole ECS, guest execution, networking, loading or rendering stack is allocation-free. Asset installation has a cooperative budget; an individual attachment/upload is still non-preemptible.

## Game and assets

Ambient compiled assets and Rust/wgpu remain in use. The render worker handles model/primitive/sky and rect/line/text resources. Original guest HUD and nameplate hooks run alongside CPU layout; changed font intrinsic dimensions return with slot/generation/source validation.

`rendering::visible` is replicated declarative visibility: absent means true, and false on an ancestor hides the subtree without unloading its assets. Renderer-owned scene membership is not gameplay visibility state. Player nameplates honor the visibility flag as well as their explicit hide setting. `transform::presentation_pose` is a client-only override, applied before transform propagation while authoritative transforms remain intact.

Wing Rivals movement uses fixed 60 Hz prediction, authoritative reconciliation and remote interpolation. Local projectiles have bounded presentation extrapolation on the owner's prediction timeline. First-shot feedback remains server-driven; remote projectile interpolation and a complete predicted weapon system are not implemented. See [networking](NETWORK_PREDICTION.md).

## Build and startup

The parent launcher uses Rust 1.88.0, release `wasm32-unknown-unknown` output, wasm-bindgen CLI 0.2.89 and locked npm installation. Game guests use Rust 1.83.0 / `wasm32-wasi`. Generated `pkg/`, node_modules, dist and local certificates are not source artifacts. See [the startup guide](../../RUN_BROWSER.md) for exact commands and bindgen setup.

## Verification

From the parent workspace root:

```sh
npm --prefix Ambient/web/www run test:runtime
npm --prefix Ambient/web/www run test:worker-probe
npm --prefix Ambient/web/www run build
CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_INCREMENTAL=false CARGO_BUILD_JOBS=3 \
  cargo +1.88.0 test --locked --manifest-path Ambient/Cargo.toml -p ambient_core --lib visibility::tests
CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_INCREMENTAL=false CARGO_BUILD_JOBS=3 \
  cargo +1.88.0 test --locked --manifest-path Ambient/Cargo.toml -p ambient_network --lib simulation_tests
```

The shared helper/protocol tests remain under `worker-probe/`; the supported client imports some of those modules. Diagnostic fixture and comparison code is retained as test infrastructure, without a runtime fallback from normal startup. Do not use fixture results to certify the actual game.

`simulation-review.html` runs the real game through the same host and adds explicit captures and an on-demand loopback editor inspector. Inspection/RPC work is outside normal frames; using it invalidates an active performance capture. Normal gameplay has no inspector UI.

[Acceptance status](AMBIENT_CUTOVER.md) and [retained measurements](benchmarks/README.md) distinguish functional checks, render submissions and displayed-frame evidence. Broad guest GPU/procedural APIs, keyboard/IME parity, window commands and general animation/material/light support remain incomplete.
