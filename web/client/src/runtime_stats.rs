//! Opt-in JS callback after an actual outer App present() call, never a separate RAF loop.
use ambient_app::App;
use ambient_ecs::FnSystem;
use ambient_network::proto::client::SharedClientGameState;
use ambient_renderer::Renderer;
use std::cell::{Cell, RefCell};
use wasm_bindgen::prelude::*;
use winit::event::Event;

thread_local! {
    static GAME: RefCell<Option<SharedClientGameState>> = const { RefCell::new(None) };
    static SHADOW_CASCADES: Cell<i32> = const { Cell::new(-1) };
    static CALLBACK: RefCell<Option<js_sys::Function>> = const { RefCell::new(None) };
}

/// Install before start(). An absent callback leaves the ordinary runtime untouched.
#[wasm_bindgen]
pub fn set_runtime_stats_callback(callback: js_sys::Function) {
    CALLBACK.with(|slot| *slot.borrow_mut() = Some(callback));
}

/// Only retain a review handle when the runtime meter was explicitly installed.
pub fn register_game(game: SharedClientGameState, cascades: i32) {
    if CALLBACK.with(|slot| slot.borrow().is_some()) {
        GAME.with(|slot| *slot.borrow_mut() = Some(game));
        SHADOW_CASCADES.with(|slot| slot.set(cascades));
    }
}

#[wasm_bindgen]
pub fn runtime_review_shadows(enabled: bool) -> Result<i32, JsValue> {
    GAME.with(|slot| {
        let handle = slot.borrow();
        let handle = handle
            .as_ref()
            .ok_or_else(|| JsValue::from_str("Runtime review is not connected"))?;
        let mut game = handle
            .try_lock()
            .ok_or_else(|| JsValue::from_str("Game is busy; retry"))?;
        let gpu = game.world.resource(ambient_core::gpu()).clone();
        let assets = game.world.resource(ambient_core::asset_cache()).clone();
        let mut config = game.renderer.config.clone();
        config.shadows = enabled;
        let mut renderer = Renderer::new(&gpu, &assets, config);
        renderer.shader_debug_params = game.renderer.shader_debug_params;
        renderer.post_forward = game.renderer.post_forward.take();
        renderer.post_transparent = game.renderer.post_transparent.take();
        game.renderer = renderer;
        let cascades = if game.renderer.shadows.is_some() {
            game.renderer.config.shadow_cascades as i32
        } else {
            0
        };
        SHADOW_CASCADES.with(|slot| slot.set(cascades));
        Ok(cascades)
    })
}

/// Capture-only camera fingerprint; not called from the per-frame observer.
#[wasm_bindgen]
pub fn runtime_review_view() -> Result<Vec<f32>, JsValue> {
    GAME.with(|slot| {
        let handle = slot.borrow();
        let handle = handle
            .as_ref()
            .ok_or_else(|| JsValue::from_str("Runtime review is not connected"))?;
        let game = handle
            .try_lock()
            .ok_or_else(|| JsValue::from_str("Game is busy; retry"))?;
        let matrix = game
            .proj_view()
            .ok_or_else(|| JsValue::from_str("No game camera"))?;
        Ok(matrix.to_cols_array().to_vec())
    })
}

#[wasm_bindgen]
pub fn runtime_review_frame_dropping(enabled: bool) -> bool {
    ambient_network::web::runtime_review::set_policy(enabled)
}
#[wasm_bindgen]
pub fn runtime_review_health() -> Vec<f64> {
    ambient_network::web::runtime_review::health()
}

pub fn attach(app: &mut App) {
    if !CALLBACK.with(|slot| slot.borrow().is_some()) {
        return;
    }
    ambient_network::web::runtime_review::enable();
    ambient_network::client_game_state::enable_runtime_render_counter();
    app.world
        .add_resource(ambient_app::benchmark_presented_frames(), 0);
    let mut previous = 0;
    let mut enabled = true;
    app.window_event_systems
        .add(Box::new(FnSystem::new(move |world, event| {
            if !enabled || !matches!(event, Event::MainEventsCleared) {
                return;
            }
            let count = *world.resource(ambient_app::benchmark_presented_frames());
            if count == previous {
                return;
            }
            previous = count;
            let failed = CALLBACK.with(|slot| {
                slot.borrow().as_ref().is_some_and(|callback| {
                    callback
                        .call3(
                            &JsValue::NULL,
                            &JsValue::from_f64(
                                ambient_network::client_game_state::runtime_render_count() as f64,
                            ),
                            &JsValue::from_f64(SHADOW_CASCADES.with(|slot| slot.get()) as f64),
                            &JsValue::from_f64(
                                ambient_network::web::runtime_review::skipped() as f64
                            ),
                        )
                        .is_err()
                })
            });
            if failed {
                enabled = false;
                tracing::warn!("Runtime stats callback failed; observation disabled");
            }
        })));
}

#[derive(Clone, Copy, Default)]
struct PredictionCapture {
    active: bool,
    samples: u32,
    inactive: u32,
    changes: u32,
    first_epoch: Option<u32>,
    last_epoch: u32,
    max_age: f32,
    max_backlog: f32,
    max_pending: f32,
}
thread_local! {
    static PREDICTION: Cell<PredictionCapture> = Cell::new(PredictionCapture::default());
}
/// Observe inside the simulation systems, without a JS call, allocation or extra timer.
/// It is active only during an explicit runtime-stats capture.
pub fn observe_prediction(world: &ambient_ecs::World) {
    PREDICTION.with(|slot| {
        let mut capture = slot.get();
        if !capture.active {
            return;
        }
        use ambient_ecs::generated::network::components::{prediction_epoch, prediction_status};
        let (Some(status), Some(epoch)) = (
            world.resource_opt(prediction_status()),
            world.resource_opt(prediction_epoch()),
        ) else {
            return;
        };
        capture.samples += 1;
        if status.x < 0.5 {
            capture.inactive += 1;
        } else {
            if capture.first_epoch.is_some() && capture.last_epoch != *epoch {
                capture.changes += 1;
            }
            capture.first_epoch.get_or_insert(*epoch);
            capture.last_epoch = *epoch;
            capture.max_age = capture.max_age.max(status.z);
        }
        capture.max_pending = capture.max_pending.max(status.y);
        capture.max_backlog = capture.max_backlog.max(status.w);
        slot.set(capture);
    });
}
/// Start/end-only export. No per-frame Rust-to-JS prediction telemetry is allocated.
#[wasm_bindgen]
pub fn runtime_review_prediction(begin: bool) -> Vec<f64> {
    PREDICTION.with(|slot| {
        if begin {
            slot.set(PredictionCapture {
                active: true,
                ..Default::default()
            });
            return Vec::new();
        }
        let mut capture = slot.get();
        capture.active = false;
        slot.set(capture);
        vec![
            capture.samples as f64,
            capture.inactive as f64,
            capture.changes as f64,
            capture.first_epoch.unwrap_or(0) as f64,
            capture.last_epoch as f64,
            capture.max_age as f64 * 1000.,
            capture.max_backlog as f64 * 1000.,
            capture.max_pending as f64,
        ]
    })
}
