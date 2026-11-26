//! Independent worker runtime render owner: scene + native Ambient HUD, one GPU/device/world.
//! Forked deliberately from worker_scene; the old client/probe are comparison paths.
//! Bounded batched state and reliable root lifecycle; each worker owns its GPU resources.
use crate::worker_layout::MAX_ENTITIES;
use std::{collections::HashMap, sync::Arc};

use ambient_app::{
    gpu_world_sync_systems, world_instance_resources, world_instance_systems, AppResources,
    MeshBufferUpdate,
};
use ambient_core::{
    main_scene,
    transform::{rotation, scale, translation},
    window::{window_logical_size, window_physical_size},
    RuntimeKey,
};
use ambient_ecs::{
    components, Component, ComponentValue, Entity, EntityId, FrameEvent, System, SystemGroup,
    World, WorldContext,
};
use ambient_element::ElementComponentExt;
use ambient_gpu::{
    blit::{Blitter, BlitterKey},
    gpu::{Gpu, GpuKey},
};
use ambient_gpu_ecs::GpuWorldSyncEvent;
use ambient_model::{ModelFromUrl, ModelSpawnOpts, ModelSpawnRoot};
use ambient_native_std::{
    asset_cache::{AssetCache, AsyncAssetKeyExt, SyncAssetKeyExt},
    color::Color,
};
use ambient_primitives::Cube;
components!("worker-runtime-render", { model_status: String, model_load_ms: f64, model_attach_ms: f64, });
struct RenderEntity {
    id: EntityId,
    is_model: bool,
    load_abort: Option<AbortHandle>,
}
#[derive(serde::Serialize)]
struct ResourceStatus {
    slot: usize,
    status: String,
    load_wall_ms: f64,
    attach_cpu_ms: f64,
}
use ambient_renderer::{color, RenderTarget, Renderer, RendererConfig, RendererTarget};
use ambient_sys::task::RuntimeHandle;
use futures::future::{AbortHandle, Abortable};
use glam::{uvec2, vec3, Quat, Vec3};
use wasm_bindgen::prelude::*;

#[derive(Default)]
struct ResourceStamp {
    id: Option<EntityId>,
    status: Option<String>,
    load_ms: f64,
    attach_ms: f64,
}

// Existing camera components are value updates, not allocating archetype/entity additions.
fn set_camera_value<T: ComponentValue + PartialEq>(
    world: &mut World,
    id: EntityId,
    component: Component<T>,
    value: T,
) {
    if world.has_component(id, component) {
        world.set_if_changed(id, component, value).unwrap();
    } else {
        world.add_component(id, component, value).unwrap();
    }
}

#[wasm_bindgen]
pub struct WorkerRuntime {
    gpu: Arc<Gpu>,
    canvas: web_sys::OffscreenCanvas,
    world: World,
    systems: SystemGroup,
    gpu_systems: SystemGroup<GpuWorldSyncEvent>,
    renderer: Renderer,
    ui_renderer: Renderer,
    health_bar: EntityId,
    energy_bar: EntityId,
    target: RenderTarget,
    blitter: Arc<Blitter>,
    entities: HashMap<usize, RenderEntity>,
    marker: EntityId,
    camera: EntityId,
    profile_max_ms: [f64; 6],
    profiled_frames: u32,
    input: [f32; MAX_ENTITIES * 8 + 2],
    visibility_pending: Vec<EntityId>,
    resource_stamps: [ResourceStamp; MAX_ENTITIES],
    resource_report_revision: u32,
}

#[wasm_bindgen]
impl WorkerRuntime {
    #[wasm_bindgen(js_name = create)]
    pub async fn create(
        canvas: web_sys::OffscreenCanvas,
        progress: js_sys::Function,
        content_base_url: String,
    ) -> Result<WorkerRuntime, JsValue> {
        let report = |stage: &str| {
            let _ = progress.call1(&JsValue::NULL, &JsValue::from_str(stage));
        };
        report("Registering Ambient components");
        ambient_sys::set_panic_hook();
        ambient_app::init_all_components();
        ambient_primitives::init_components();
        init_components();
        report("Initializing worker GPU");
        let gpu = Arc::new(
            Gpu::from_offscreen_canvas(canvas.clone())
                .await
                .map_err(|error| {
                    JsValue::from_str(&format!("Scene worker GPU initialization: {error:#}"))
                })?,
        );
        report("Creating renderer-owned ECS resources");
        let runtime = RuntimeHandle::current();
        let assets = AssetCache::new(runtime.clone());
        RuntimeKey.insert(&assets, runtime);
        GpuKey.insert(&assets, gpu.clone());
        ambient_native_std::asset_url::ContentBaseUrlKey.insert(
            &assets,
            content_base_url
                .parse()
                .map_err(|error| JsValue::from_str(&format!("Content base URL: {error}")))?,
        );
        let size = uvec2(canvas.width().max(1), canvas.height().max(1));
        let mut world = World::new("worker_render_world", WorldContext::Client);
        world
            .add_components(
                world.resource_entity(),
                world_instance_resources(AppResources::for_offscreen(
                    assets.clone(),
                    gpu.clone(),
                    size,
                )),
            )
            .map_err(|error| JsValue::from_str(&error.to_string()))?;

        report("Creating Ambient primitives and camera");
        let (marker, camera, health_bar, energy_bar) = crate::runtime_fixture::scaffold(&mut world);
        // Never drain the legacy 50 ms async queue budget in a 16.67 ms render frame.
        // A single attach/upload is still non-preemptible and must be split separately.
        world
            .resource_mut(ambient_core::async_ecs::async_run())
            .set_frame_budget(std::time::Duration::from_millis(2), 1);
        report("Creating Ambient scene renderer");
        let renderer = Renderer::new(
            &gpu,
            &assets,
            RendererConfig {
                scene: main_scene(),
                shadows: false,
                ..Default::default()
            },
        );
        // These are the same declarative Ambient UI primitives used by existing apps.
        // Their layout, GPU resources and rendering all stay in this worker/world.
        let ui_renderer = Renderer::new(
            &gpu,
            &assets,
            RendererConfig {
                scene: ambient_core::ui_scene(),
                shadows: false,
                forward: false,
                ..Default::default()
            },
        );
        let target = RenderTarget::new(&gpu, size, None);
        let blitter = BlitterKey {
            format: gpu.swapchain_format().into(),
            min_filter: wgpu::FilterMode::Nearest,
            gamma_correction: if gpu.swapchain_format().is_srgb() {
                None
            } else {
                Some(2.2)
            },
        }
        .get(&assets);
        report("Starting Ambient scene frames");
        Ok(Self {
            gpu_systems: gpu_world_sync_systems(gpu.clone()),
            systems: SystemGroup::new(
                "worker_render",
                vec![
                    Box::new(MeshBufferUpdate),
                    Box::new(ambient_ui_native::systems()),
                    Box::new(world_instance_systems(false)),
                ],
            ),
            gpu,
            canvas,
            world,
            renderer,
            ui_renderer,
            health_bar,
            energy_bar,
            target,
            blitter,
            entities: HashMap::new(),
            marker,
            camera,
            profile_max_ms: [0.0; 6],
            profiled_frames: 0,
            input: [0.; MAX_ENTITIES * 8 + 2],
            visibility_pending: Vec::with_capacity(64),
            resource_stamps: std::array::from_fn(|_| ResourceStamp::default()),
            resource_report_revision: 0,
        })
    }

    /// Creates local resources without sharing GPU handles across worker instances.
    pub fn spawn_entity(
        &mut self,
        slot: usize,
        size: &[f32],
        tint: &[f32],
        model_url: Option<String>,
    ) -> Result<(), JsValue> {
        if slot >= MAX_ENTITIES || self.entities.contains_key(&slot) {
            return Err(JsValue::from_str("Render slot unavailable"));
        }
        if size.len() != 3 || tint.len() != 4 || size.iter().chain(tint).any(|v| !v.is_finite()) {
            return Err(JsValue::from_str("Invalid render descriptor"));
        }
        let id = if model_url.is_some() {
            Entity::new()
                .with(translation(), Vec3::ZERO)
                .with(rotation(), Quat::IDENTITY)
                .with(scale(), Vec3::from_slice(size))
                .with(color(), glam::Vec4::from_slice(tint))
                .with(
                    ambient_core::transform::local_to_world(),
                    glam::Mat4::IDENTITY,
                )
                .with(model_status(), "loading".to_string())
                .spawn(&mut self.world)
        } else {
            let id = Cube
                .el()
                .with(color(), glam::Vec4::from_slice(tint))
                .with(scale(), Vec3::from_slice(size))
                .with(rotation(), Quat::IDENTITY)
                .spawn_static(&mut self.world);
            self.world.remove_component(id, main_scene()).unwrap();
            id
        };
        let (load_abort, load_registration) = if model_url.is_some() {
            let (handle, registration) = AbortHandle::new_pair();
            (Some(handle), Some(registration))
        } else {
            (None, None)
        };
        self.entities.insert(
            slot,
            RenderEntity {
                id,
                is_model: model_url.is_some(),
                load_abort,
            },
        );
        if let Some(url) = model_url {
            let assets = self.world.resource(ambient_core::asset_cache()).clone();
            let async_run = self
                .world
                .resource(ambient_core::async_ecs::async_run())
                .clone();
            let load_started = ambient_sys::time::Instant::now();
            RuntimeHandle::current().spawn(async move {
                let load = async move {
                    let result = match ModelFromUrl::new(&url) {
                        Ok(key) => key.get(&assets).await.map_err(|error| format!("{error:#}")),
                        Err(error) => Err(error.to_string()),
                    };
                    let load_ms = load_started.elapsed().as_secs_f64() * 1000.0;
                    async_run.run(move |world| {
                        // A late completion may retain cached resources, but must never recreate a removed entity.
                        if !world.exists(id) {
                            return;
                        }
                        match result {
                            Ok(model) => {
                                let attach_started = ambient_sys::time::Instant::now();
                                let gpu = world.resource(ambient_core::gpu()).clone();
                                model.batch_spawn(
                                    &gpu,
                                    world,
                                    &ModelSpawnOpts {
                                        root: ModelSpawnRoot::AttachTo(vec![id]),
                                        root_components: Entity::new()
                                            .with(ambient_model::model(), model.clone()),
                                        ..Default::default()
                                    },
                                    1,
                                );
                                world.set(id, model_status(), "ready".to_string()).unwrap();
                                world.add_component(id, model_load_ms(), load_ms).unwrap();
                                world
                                    .add_component(
                                        id,
                                        model_attach_ms(),
                                        attach_started.elapsed().as_secs_f64() * 1000.0,
                                    )
                                    .unwrap();
                            }
                            Err(error) => {
                                world
                                    .set(id, model_status(), format!("failed: {error}"))
                                    .unwrap();
                            }
                        }
                    });
                };
                // Drop this consumer's future immediately on despawn. ModelFromUrl's
                // shared cache keeps an in-flight load alive only for other consumers.
                // Already executing synchronous decode/upload cannot be preempted.
                let _ = Abortable::new(load, load_registration.unwrap()).await;
            });
        }
        Ok(())
    }
    pub fn despawn_entity(&mut self, slot: usize) {
        if let Some(entity) = self.entities.remove(&slot) {
            if let Some(handle) = entity.load_abort {
                handle.abort();
            }
            ambient_core::hierarchy::despawn_recursive(&mut self.world, entity.id);
        }
    }
    /// Exact change detection: serialize detailed status only on lifecycle/load changes.
    pub fn resource_revision(&mut self) -> u32 {
        let mut changed = false;
        for slot in 0..MAX_ENTITIES {
            let entity = self.entities.get(&slot).filter(|entity| entity.is_model);
            let id = entity.map(|entity| entity.id);
            let status = id.map(|id| self.world.get_ref(id, model_status()).unwrap().as_str());
            let load_ms = id
                .filter(|id| self.world.has_component(*id, model_load_ms()))
                .map_or(0., |id| self.world.get(id, model_load_ms()).unwrap());
            let attach_ms = id
                .filter(|id| self.world.has_component(*id, model_attach_ms()))
                .map_or(0., |id| self.world.get(id, model_attach_ms()).unwrap());
            let stamp = &mut self.resource_stamps[slot];
            if stamp.id != id
                || stamp.status.as_deref() != status
                || stamp.load_ms != load_ms
                || stamp.attach_ms != attach_ms
            {
                stamp.id = id;
                stamp.status = status.map(str::to_owned);
                stamp.load_ms = load_ms;
                stamp.attach_ms = attach_ms;
                changed = true;
            }
        }
        if changed {
            self.resource_report_revision = self
                .resource_report_revision
                .checked_add(1)
                .expect("Resource report revision exhausted");
        }
        self.resource_report_revision
    }
    pub fn hud_health(&self) -> f32 {
        self.world
            .get(self.health_bar, ambient_ui_native::width())
            .unwrap()
            / 480.
    }
    pub fn hud_energy(&self) -> f32 {
        self.world
            .get(self.energy_bar, ambient_ui_native::width())
            .unwrap()
            / 480.
    }
    pub fn resources_ready(&self) -> bool {
        for id in [self.health_bar, self.energy_bar] {
            if !self.world.has_component(id, ambient_renderer::primitives())
                || self
                    .world
                    .get_ref(id, ambient_renderer::primitives())
                    .unwrap()
                    .is_empty()
            {
                return false;
            }
        }
        self.entities.values().all(|entity| {
            if entity.is_model {
                self.world.get_ref(entity.id, model_status()).unwrap() == "ready"
            } else {
                self.world
                    .has_component(entity.id, ambient_renderer::primitives())
                    && !self
                        .world
                        .get_ref(entity.id, ambient_renderer::primitives())
                        .unwrap()
                        .is_empty()
            }
        })
    }
    pub fn profile_ptr(&self) -> usize {
        self.profile_max_ms.as_ptr() as usize
    }
    pub fn profile_frames(&self) -> u32 {
        self.profiled_frames
    }

    pub fn resource_status(&self) -> JsValue {
        let states: Vec<_> = self
            .entities
            .iter()
            .filter(|(_, entity)| entity.is_model)
            .map(|(slot, entity)| ResourceStatus {
                slot: *slot,
                load_wall_ms: self.world.get(entity.id, model_load_ms()).unwrap_or(0.0),
                attach_cpu_ms: self.world.get(entity.id, model_attach_ms()).unwrap_or(0.0),
                status: self
                    .world
                    .get_cloned(entity.id, model_status())
                    .unwrap_or_else(|_| "unknown".to_string()),
            })
            .collect();
        serde_wasm_bindgen::to_value(&states).unwrap()
    }
    pub fn world_entity_count(&self) -> usize {
        self.world.len()
    }

    /// Camera uses the same delayed pose sampling as entities in replicated-mirror mode.
    pub fn set_camera_pose(&mut self, pose: &[f32], fovy: f32, near: f32) -> Result<(), JsValue> {
        if pose.len() != 8
            || pose.iter().any(|v| !v.is_finite())
            || !fovy.is_finite()
            || !near.is_finite()
            || fovy <= 0.0
            || fovy >= std::f32::consts::PI
            || near <= 0.0
        {
            return Err(JsValue::from_str("Invalid camera snapshot"));
        }
        if self
            .world
            .has_component(self.camera, ambient_core::transform::lookat_target())
        {
            self.world
                .remove_component(self.camera, ambient_core::transform::lookat_target())
                .unwrap();
        }
        set_camera_value(
            &mut self.world,
            self.camera,
            translation(),
            Vec3::from_slice(&pose[..3]),
        );
        set_camera_value(
            &mut self.world,
            self.camera,
            rotation(),
            Quat::from_xyzw(pose[3], pose[4], pose[5], pose[6]),
        );
        set_camera_value(
            &mut self.world,
            self.camera,
            ambient_core::camera::fovy(),
            fovy,
        );
        set_camera_value(
            &mut self.world,
            self.camera,
            ambient_core::camera::near(),
            near,
        );
        Ok(())
    }
    /// [surface acquisition, ECS systems, GPU sync, encode, submit/present, total] wall CPU timings.
    pub fn profile_status(&self) -> JsValue {
        serde_wasm_bindgen::to_value(&(self.profiled_frames, self.profile_max_ms)).unwrap()
    }
    pub fn reset_profile(&mut self) {
        self.profile_max_ms = [0.0; 6];
        self.profiled_frames = 0;
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        let size = uvec2(width.max(1), height.max(1));
        if size == uvec2(self.canvas.width(), self.canvas.height()) {
            return;
        }
        self.canvas.set_width(size.x);
        self.canvas.set_height(size.y);
        self.gpu
            .surface
            .as_ref()
            .unwrap()
            .configure(&self.gpu.device, &self.gpu.sc_desc(size));
        self.target = RenderTarget::new(&self.gpu, size, None);
        self.world.add_resource(window_physical_size(), size);
        self.world.add_resource(window_logical_size(), size);
    }

    /// Stable input storage for the owning render worker. Refresh the JS view on memory growth.
    pub fn input_ptr(&mut self) -> usize {
        self.input.as_mut_ptr() as usize
    }
    /// Scalar-only binding; avoids wasm-bindgen allocating/copying borrowed slice arguments.
    pub fn frame_from_input(
        &mut self,
        time: f32,
        camera_slot: i32,
        fovy: f32,
        near: f32,
    ) -> Result<bool, JsValue> {
        // Stack copy releases the field borrow before mutating ECS state. No heap allocation.
        let state = self.input;
        if camera_slot >= 0 {
            if camera_slot as usize >= MAX_ENTITIES {
                return Err(JsValue::from_str("Invalid camera slot"));
            }
            let offset = camera_slot as usize * 8;
            if state[offset + 7] > 0.5 {
                self.set_camera_pose(&state[offset..offset + 8], fovy, near)?;
            }
        }
        self.frame_batch(&state, time)
    }

    pub fn frame_batch(&mut self, state: &[f32], time: f32) -> Result<bool, JsValue> {
        let cpu_start = ambient_sys::time::Instant::now();
        let surface = self.gpu.surface.as_ref().unwrap();
        let frame = match surface.get_current_texture() {
            Ok(frame) => frame,
            Err(wgpu::SurfaceError::Lost | wgpu::SurfaceError::Outdated) => {
                surface.configure(
                    &self.gpu.device,
                    &self
                        .gpu
                        .sc_desc(uvec2(self.canvas.width(), self.canvas.height())),
                );
                return Ok(false);
            }
            Err(wgpu::SurfaceError::Timeout) => return Ok(false),
            Err(error) => return Err(JsValue::from_str(&format!("Scene worker surface: {error}"))),
        };
        let acquired_at = ambient_sys::time::Instant::now();
        if state.len() != MAX_ENTITIES * 8 + 2 {
            return Err(JsValue::from_str("Invalid batch size"));
        }
        self.world.next_frame();
        for (slot, entity) in &self.entities {
            let value = &state[slot * 8..slot * 8 + 8];
            self.world
                .set_if_changed(entity.id, translation(), Vec3::from_slice(&value[..3]))
                .unwrap();
            self.world
                .set_if_changed(
                    entity.id,
                    rotation(),
                    Quat::from_xyzw(value[3], value[4], value[5], value[6]),
                )
                .unwrap();
        }
        self.world
            .set(self.marker, rotation(), Quat::from_rotation_z(time * 2.0))
            .unwrap();
        self.world
            .set(
                self.marker,
                translation(),
                vec3(-4.0 + 0.15 * (time * 3.0).sin(), 0.0, 2.0),
            )
            .unwrap();
        self.world
            .set_if_changed(
                self.health_bar,
                ambient_ui_native::width(),
                480. * state[MAX_ENTITIES * 8].clamp(0., 1.),
            )
            .unwrap();
        self.world
            .set_if_changed(
                self.energy_bar,
                ambient_ui_native::width(),
                480. * state[MAX_ENTITIES * 8 + 1].clamp(0., 1.),
            )
            .unwrap();
        self.systems.run(&mut self.world, &FrameEvent);
        // Loading may have attached new model descendants during async ECS processing.
        // Apply visibility to the whole owned subtree before GPU synchronization.
        for (slot, entity) in &self.entities {
            let visible = state[slot * 8 + 7] > 0.5;
            self.visibility_pending.clear();
            self.visibility_pending.push(entity.id);
            while let Some(id) = self.visibility_pending.pop() {
                if self
                    .world
                    .has_component(id, ambient_core::hierarchy::children())
                {
                    let children = self
                        .world
                        .get_ref(id, ambient_core::hierarchy::children())
                        .unwrap();
                    self.visibility_pending.extend(children.iter().copied());
                }
                if visible && !self.world.has_component(id, main_scene()) {
                    self.world.add_component(id, main_scene(), ()).unwrap();
                } else if !visible && self.world.has_component(id, main_scene()) {
                    self.world.remove_component(id, main_scene()).unwrap();
                }
            }
        }
        let systems_at = ambient_sys::time::Instant::now();
        self.gpu_systems.run(&mut self.world, &GpuWorldSyncEvent);
        let synced_at = ambient_sys::time::Instant::now();
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        let mut post_submit = Vec::new();
        self.renderer.render(
            &self.gpu,
            &mut self.world,
            &mut encoder,
            &mut post_submit,
            RendererTarget::Target(&self.target),
            Some(Color::rgba(0.0, 0.0, 0.0, 1.0)),
        );
        self.ui_renderer.render(
            &self.gpu,
            &mut self.world,
            &mut encoder,
            &mut post_submit,
            RendererTarget::Target(&self.target),
            None,
        );
        let view = frame.texture.create_view(&Default::default());
        self.blitter.run(
            &self.gpu,
            &mut encoder,
            &self.target.color_buffer_view,
            &view,
        );
        let encoded_at = ambient_sys::time::Instant::now();
        self.gpu.queue.submit(Some(encoder.finish()));
        frame.present();
        for action in post_submit {
            action();
        }
        let finished_at = ambient_sys::time::Instant::now();
        let phases = [
            acquired_at - cpu_start,
            systems_at - acquired_at,
            synced_at - systems_at,
            encoded_at - synced_at,
            finished_at - encoded_at,
            finished_at - cpu_start,
        ];
        for (max, duration) in self.profile_max_ms.iter_mut().zip(phases) {
            *max = max.max(duration.as_secs_f64() * 1000.0);
        }
        self.profiled_frames += 1;
        Ok(true)
    }
}
