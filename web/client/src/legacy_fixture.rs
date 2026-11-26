//! Offline matched rendering fixture using the real ClientGameState + App presentation path.
//! No network or guest workload is included in either side of this comparison.
use ambient_app::{world_instance_resources, App, AppResources};
use ambient_core::{
    camera::active_camera,
    transform::{rotation, scale, translation},
    window::window_physical_size,
};
use ambient_ecs::{FnSystem, SystemGroup};
use ambient_element::ElementComponentExt;
use ambient_network::client_game_state::ClientGameState;
use ambient_primitives::Cube;
use ambient_renderer::{color, RenderTarget, Renderer, RendererConfig};
use ambient_ui_native::{height, width, Image};
use glam::Vec3;
use std::sync::{Arc, Mutex};
use wasm_bindgen::prelude::*;
use winit::event::Event;
const CAPACITY: usize = 3600;
#[derive(serde::Serialize)]
struct Capture {
    frames: usize,
    present_calls: u64,
    seconds: f64,
    intervals_ms: Vec<f64>,
    cpu_ms: Vec<f64>,
}
struct Probe {
    active: bool,
    count: usize,
    started: f64,
    previous: f64,
    render_start: f64,
    systems_cpu: f64,
    intervals: [f64; CAPACITY],
    cpu: [f64; CAPACITY],
    overflow: bool,
    presents: u64,
    initial_presents: u64,
}
fn now() -> f64 {
    js_sys::Date::now()
}
// Date is only used for sample duration; high resolution intervals use Ambient's monotonic clock.
fn clock() -> f64 {
    use std::sync::OnceLock;
    static ORIGIN: OnceLock<ambient_sys::time::Instant> = OnceLock::new();
    ORIGIN
        .get_or_init(ambient_sys::time::Instant::now)
        .elapsed()
        .as_secs_f64()
        * 1000.
}
#[wasm_bindgen]
pub struct LegacyFixture {
    probe: Arc<Mutex<Probe>>,
}
#[wasm_bindgen]
impl LegacyFixture {
    pub async fn create(
        parent: web_sys::HtmlElement,
        roots: usize,
    ) -> Result<LegacyFixture, JsValue> {
        if roots == 0 || roots > 256 {
            return Err("roots must be 1..256".into());
        }
        let settings = serde_wasm_bindgen::from_value(js_sys::Object::new().into())?;
        crate::init(&settings).map_err(|e| JsValue::from_str(&format!("{e:#}")))?;
        let mut app = App::builder()
            .ui_renderer(true)
            .parent_element(Some(parent))
            .build()
            .await
            .map_err(|e| JsValue::from_str(&format!("{e:#}")))?;
        app.world
            .add_resource(ambient_app::benchmark_presented_frames(), 0);
        let resources = AppResources::from_world(&app.world);
        let gpu = resources.gpu.clone();
        let assets = resources.assets.clone();
        let size = *app.world.resource(window_physical_size());
        let mut game = ClientGameState::new(
            &gpu,
            assets.clone(),
            "matched-fixture".into(),
            SystemGroup::new(
                "matched-client",
                vec![Box::new(ambient_primitives::systems())],
            ),
            world_instance_resources(AppResources::for_offscreen(
                assets.clone(),
                gpu.clone(),
                size,
            )),
        );
        // Equalize scene features; retain ClientGameState's normal GPU/UI/frame path.
        game.renderer = Renderer::new(
            &gpu,
            &assets,
            RendererConfig {
                scene: ambient_core::main_scene(),
                shadows: false,
                ..Default::default()
            },
        );
        crate::runtime_fixture::scaffold(&mut game.world);
        for slot in 0..roots {
            let (position, orientation) = crate::runtime_fixture::pose(slot, roots, 0.);
            Cube.el()
                .with(color(), crate::runtime_fixture::tint(slot))
                .with(scale(), Vec3::ONE * 0.65)
                .with(translation(), position)
                .with(rotation(), orientation)
                .spawn_static(&mut game.world);
        }
        let target = Arc::new(RenderTarget::new(&gpu, size, None));
        ambient_cameras::UICamera
            .el()
            .with(active_camera(), 0.)
            .spawn_static(&mut app.world);
        let logical = *app
            .world
            .resource(ambient_core::window::window_logical_size());
        Image {
            texture: Some(Arc::new(
                target.color_buffer.create_view(&Default::default()),
            )),
        }
        .el()
        .with(width(), logical.x as f32)
        .with(height(), logical.y as f32)
        .spawn_static(&mut app.world);
        let probe = Arc::new(Mutex::new(Probe {
            active: false,
            count: 0,
            started: 0.,
            previous: 0.,
            render_start: 0.,
            systems_cpu: 0.,
            intervals: [0.; CAPACITY],
            cpu: [0.; CAPACITY],
            overflow: false,
            presents: 0,
            initial_presents: 0,
        }));
        let game_target = target.clone();
        let game_gpu = gpu.clone();
        app.add_system(Box::new(FnSystem::new(move |_, _| {
            game.on_frame(&game_gpu, &game_target);
        })));
        // Wrap the existing groups without replacing their rendering or update logic.
        let old = std::mem::replace(&mut app.systems, SystemGroup::new("empty", vec![]));
        let before = probe.clone();
        let after = probe.clone();
        app.systems = SystemGroup::new(
            "measured-app-systems",
            vec![
                Box::new(FnSystem::new(move |_, _| {
                    before.lock().unwrap().render_start = clock();
                })),
                Box::new(old),
                Box::new(FnSystem::new(move |_, _| {
                    let mut p = after.lock().unwrap();
                    p.systems_cpu = clock() - p.render_start;
                })),
            ],
        );
        let old = std::mem::replace(
            &mut app.window_event_systems,
            SystemGroup::new("empty", vec![]),
        );
        let before = probe.clone();
        let after = probe.clone();
        app.window_event_systems = SystemGroup::new(
            "measured-app-events",
            vec![
                Box::new(FnSystem::new(move |_, event| {
                    if matches!(event, Event::MainEventsCleared) {
                        before.lock().unwrap().render_start = clock();
                    }
                })),
                Box::new(old),
                Box::new(FnSystem::new(move |world, event| {
                    if matches!(event, Event::MainEventsCleared) {
                        let mut p = after.lock().unwrap();
                        p.presents = *world.resource(ambient_app::benchmark_presented_frames());
                        let t = clock();
                        if p.active {
                            let i = p.count;
                            if i < CAPACITY {
                                p.intervals[i] = if p.previous == 0. {
                                    0.
                                } else {
                                    p.render_start - p.previous
                                };
                                p.cpu[i] = t - p.render_start + p.systems_cpu;
                            } else {
                                p.overflow = true;
                            }
                            p.previous = p.render_start;
                            p.count += 1;
                        }
                    }
                })),
            ],
        );
        app.spawn();
        Ok(Self { probe })
    }
    pub fn begin(&self) {
        let mut p = self.probe.lock().unwrap();
        p.active = true;
        p.count = 0;
        p.previous = 0.;
        p.started = now();
        p.initial_presents = p.presents;
        p.overflow = false;
    }
    pub fn finish(&self) -> Result<JsValue, JsValue> {
        let mut p = self.probe.lock().unwrap();
        p.active = false;
        if p.overflow || p.count < 2 {
            return Err("Invalid or overflowing sample".into());
        }
        serde_wasm_bindgen::to_value(&Capture {
            frames: p.count,
            present_calls: p.presents - p.initial_presents,
            seconds: (now() - p.started) / 1000.,
            intervals_ms: p.intervals[1..p.count].to_vec(),
            cpu_ms: p.cpu[..p.count].to_vec(),
        })
        .map_err(Into::into)
    }
}
