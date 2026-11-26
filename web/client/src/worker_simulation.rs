//! Actual replicated game/guest owner for the simulation worker. No GPU startup.
use ambient_core::{
    window::{window_logical_size, window_physical_size, WindowCtl},
    RuntimeKey,
};
use ambient_ecs::SystemGroup;
use ambient_native_std::asset_cache::{AssetCache, SyncAssetKeyExt};
use ambient_network::client_world::ClientSimulation;
use ambient_sys::task::RuntimeHandle;
use futures::future::{AbortHandle, Abortable};
use std::sync::Arc;
use wasm_bindgen::prelude::*;

struct ConnectionOwner(AbortHandle);
impl Drop for ConnectionOwner {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[wasm_bindgen]
pub struct WorkerSimulation {
    presentation: crate::game_presentation::GamePresentation,
    game: std::sync::Arc<parking_lot::Mutex<ClientSimulation>>,
    _connection: ConnectionOwner,
    connection_error: Arc<parking_lot::Mutex<Option<String>>>,
    _window_commands: flume::Receiver<WindowCtl>,
}

#[wasm_bindgen]
impl WorkerSimulation {
    /// Connect to the real Ambient server and initialize the real client guest host.
    /// The worker host drives tick independently of render requestAnimationFrame.
    pub async fn connect(
        server_url: String,
        user_id: String,
        certificate_hash: Option<Vec<u8>>,
        width: u32,
        height: u32,
        allow_version_mismatch: bool,
    ) -> Result<WorkerSimulation, JsValue> {
        let settings: crate::Settings =
            serde_wasm_bindgen::from_value(js_sys::Object::new().into())?;
        crate::init(&settings)
            .map_err(|error| JsValue::from_str(&format!("Simulation initialization: {error:#}")))?;
        ambient_sys::set_panic_hook();
        ambient_app::init_all_components();
        ambient_network::init_all_components();
        ambient_wasm::shared::init_all_components();
        ambient_primitives::init_components();
        ambient_sky::init_components();
        ambient_water::init_components();
        ambient_decals::init_components();
        ambient_package_semantic_native::init_components();
        let runtime = RuntimeHandle::current();
        let assets = AssetCache::new(runtime.clone());
        RuntimeKey.insert(&assets, runtime.clone());
        let (ctl_tx, ctl_rx) = flume::unbounded();
        let size = glam::uvec2(width.max(1), height.max(1));
        let (ready_tx, ready_rx) = flume::bounded(1);
        let failed_tx = ready_tx.clone();
        let (abort, registration) = AbortHandle::new_pair();
        let connection = ConnectionOwner(abort);
        let connection_error = Arc::new(parking_lot::Mutex::new(None));
        let failed = connection_error.clone();
        runtime.spawn_local(async move {
            let connection = ambient_network::web::client::run_simulation_connection(
                &server_url,
                certificate_hash.as_deref(),
                &assets,
                user_id,
                !allow_version_mismatch,
                move |assets, user, transport| {
                    let resources =
                        ambient_app::simulation_resources(assets.clone(), size, ctl_tx.clone())
                            .with(ambient_core::player::local_user_id(), user.to_owned())
                            .with(ambient_network::client::client_transport(), Some(transport))
                            .with(
                                ambient_network::client::bi_stream_handlers(),
                                Default::default(),
                            )
                            .with(
                                ambient_network::client::uni_stream_handlers(),
                                Default::default(),
                            )
                            .with(
                                ambient_network::client::datagram_handlers(),
                                Default::default(),
                            );
                    let systems = SystemGroup::new(
                        "game_simulation",
                        vec![
                            Box::new(ambient_prefab::systems()),
                            Box::new(crate::wasm::systems()),
                            Box::new(ambient_layout::layout_systems()),
                            Box::new(ambient_input::picking::frame_systems()),
                            Box::new(ambient_app::simulation_world_systems()),
                            Box::new(ambient_client_shared::player::systems_final()),
                        ],
                    );
                    let mut game = ClientSimulation::new(assets.clone(), resources, systems);
                    crate::wasm::initialize(&mut game.world)?;
                    use ambient_element::ElementComponentExt;
                    ambient_cameras::UICamera.el().spawn_static(&mut game.world);
                    let game = Arc::new(parking_lot::Mutex::new(game));
                    ready_tx
                        .try_send(Ok(game.clone()))
                        .map_err(|_| anyhow::anyhow!("Simulation owner canceled"))?;
                    Ok((game, Box::new(|| {})))
                },
            );
            if let Ok(result) = Abortable::new(connection, registration).await {
                let message = match result {
                    Err(error) => format!("Simulation connection: {error:#}"),
                    Ok(()) => "Server disconnected".to_owned(),
                };
                let _ = failed_tx.try_send(Err(message.clone()));
                *failed.lock() = Some(message.clone());
                tracing::error!("{message}");
            }
        });
        let game = ready_rx
            .recv_async()
            .await
            .map_err(|error| JsValue::from_str(&error.to_string()))?
            .map_err(|error| JsValue::from_str(&error))?;
        Ok(Self {
            presentation: crate::game_presentation::GamePresentation::new(),
            game,
            _connection: connection,
            connection_error,
            _window_commands: ctl_rx,
        })
    }

    pub fn tick(&mut self, timestamp_ms: f64) -> Result<(), JsValue> {
        if let Some(error) = self.connection_error.lock().as_ref() {
            return Err(JsValue::from_str(error));
        }
        let mut game = self.game.lock();
        game.tick();
        crate::runtime_stats::observe_prediction(&game.world);
        use ambient_network::client_world::ClientWorld;
        self.presentation
            .capture(&game.world, game.assets(), timestamp_ms)
            .map_err(|error| JsValue::from_str(&format!("Presentation capture: {error:#}")))?;
        Ok(())
    }

    /// On-demand editor inspection only; never called from the frame loop.
    pub fn inspect_entities(&self) -> Result<JsValue, JsValue> {
        let game = self.game.lock();
        let mut entities = Vec::new();
        for arch in game.world.archetypes() {
            for index in 0..arch.entity_count() {
                let id = arch.get_entity_id_from_index(index);
                if let Ok(name) = game.world.get_ref(id, ambient_core::name()) {
                    let data = game.world.clone_entity(id).map_err(|e| JsValue::from_str(&e.to_string()))?;
                    entities.push((id.to_string(), name.to_string(), data));
                }
            }
        }
        serde_wasm_bindgen::to_value(&entities).map_err(Into::into)
    }
    /// Return a Promise after releasing this binding's borrow so simulation ticks
    /// can continue while the existing editor RPC is in flight.
    pub fn apply_world_diff(&self, value: JsValue) -> Result<js_sys::Promise, JsValue> {
        let diff: ambient_ecs::WorldDiff = serde_wasm_bindgen::from_value(value)?;
        let transport = self.game.lock().world
            .resource(ambient_network::client::client_transport()).clone()
            .ok_or_else(|| JsValue::from_str("No simulation transport"))?;
        Ok(wasm_bindgen_futures::future_to_promise(async move {
            transport.apply_world_diff(diff).await
                .map_err(|e| JsValue::from_str(&e.to_string()))?;
            Ok(JsValue::UNDEFINED)
        }))
    }

    pub fn snapshot_ptr(&self) -> usize {
        self.presentation.packet.as_ptr() as usize
    }
    pub fn snapshot_floats(&self) -> usize {
        crate::game_presentation::FLOATS
    }
    pub fn presentation_revision(&self) -> u32 {
        self.presentation.revision()
    }
    pub fn drain_lifecycle(&mut self) -> Result<JsValue, JsValue> {
        self.presentation.drain_lifecycle().map_err(Into::into)
    }

    /// Ordered DOM edges arrive through the SAB consumer, never browser repeat timing.
    pub fn input_edge(&mut self, code: u32, pressed: bool) -> Result<(), JsValue> {
        use ambient_ecs::{generated::messages, world_events, WorldEventsExt};
        let mut game = self.game.lock();
        let world = &mut game.world;
        if code < 6 {
            let name = ["Space", "S", "A", "D", "B", "LShift"][code as usize];
            let key = name
                .parse()
                .map_err(|_| JsValue::from_str("Invalid input key"))?;
            let raw = world.resource_mut(ambient_input::player_raw_input());
            if pressed {
                raw.keys.insert(key);
            } else {
                raw.keys.remove(&key);
            }
            world
                .resource_mut(world_events())
                .add_message(messages::WindowKeyboardInput::new(
                    pressed,
                    0_u32,
                    Some(name.to_owned()),
                ));
        } else if code < 8 {
            let button = code - 6;
            let raw = world.resource_mut(ambient_input::player_raw_input());
            if pressed {
                raw.mouse_buttons.insert(button.into());
            } else {
                raw.mouse_buttons.remove(&button.into());
            }
            world
                .resource_mut(world_events())
                .add_message(messages::WindowMouseInput::new(pressed, button));
        } else {
            return Err(JsValue::from_str("Invalid input code"));
        }
        Ok(())
    }

    pub fn input_focus(&mut self, focused: bool) {
        use ambient_ecs::{generated::messages, world_events, WorldEventsExt};
        let mut game = self.game.lock();
        let world = &mut game.world;
        if !focused {
            world
                .resource_mut(ambient_input::player_raw_input())
                .clear();
            // Durable fire releases must accompany the neutral movement boundary.
            world
                .resource_mut(world_events())
                .add_message(messages::WindowMouseInput::new(false, 0_u32));
            world
                .resource_mut(world_events())
                .add_message(messages::WindowMouseInput::new(false, 1_u32));
        }
        world
            .resource_mut(world_events())
            .add_message(messages::WindowFocusChange::new(focused));
    }

    pub fn input_cursor(&mut self, x: f32, y: f32) -> Result<(), JsValue> {
        if !x.is_finite() || !y.is_finite() {
            return Err(JsValue::from_str("Invalid input cursor"));
        }
        let mut game = self.game.lock();
        let world = &mut game.world;
        let size = *world.resource(window_logical_size());
        let position = glam::vec2(
            x.clamp(0., 1.) * size.x as f32,
            y.clamp(0., 1.) * size.y as f32,
        );
        world
            .set_if_changed(
                world.resource_entity(),
                ambient_core::window::cursor_position(),
                position,
            )
            .unwrap();
        let raw = world.resource_mut(ambient_input::player_raw_input());
        let delta = position - raw.mouse_position;
        raw.mouse_delta += delta;
        raw.mouse_position = position;
        if delta != glam::Vec2::ZERO {
            use ambient_ecs::{generated::messages, world_events, WorldEventsExt};
            world
                .resource_mut(world_events())
                .add_message(messages::WindowMouseMotion::new(delta));
        }
        Ok(())
    }

    pub fn apply_layout(&mut self, slot: usize, generation: u32, width: f32, height: f32) {
        self.presentation.apply_layout(
            &mut self.game.lock().world,
            slot,
            generation,
            width,
            height,
        );
    }

    pub fn content_base_url(&self) -> String {
        use ambient_network::client_world::ClientWorld;
        ambient_native_std::asset_url::ContentBaseUrlKey
            .get(self.game.lock().assets())
            .to_string()
    }

    pub fn entity_count(&self) -> usize {
        self.game.lock().world.len()
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        let size = glam::uvec2(width.max(1), height.max(1));
        let mut game = self.game.lock();
        game.world.add_resource(window_physical_size(), size);
        game.world.add_resource(window_logical_size(), size);
    }

    pub fn prediction_active(&self) -> bool {
        self.game
            .lock()
            .world
            .resource_opt(ambient_ecs::generated::network::components::prediction_status())
            .is_some_and(|status| status.x > 0.5)
    }
}
