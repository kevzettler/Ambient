import wasm from "vite-plugin-wasm";
import { defineConfig } from "vite";

// import topLevelAwait from "vite-plugin-top-level-await";

export default defineConfig({
    plugins: [wasm()],
    // The generated WebAssembly loader uses top-level await.
    build: {
        target: "es2022",
        rollupOptions: { input: { main: "index.html", workerProbe: "worker-probe.html", runtime: "runtime.html", legacyFixture: "legacy-fixture.html", gameReview: "simulation-review.html", legacyGame: "legacy-game.html" } },
    },
    worker: { format: "es", plugins: [wasm()] },
    server: {
        headers: {
            // Enables shared array buffers
            "Access-Control-Allow-Origin": "*",
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
        },
    },
});
