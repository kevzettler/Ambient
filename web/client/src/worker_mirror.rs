//! Opt-in render-state observation of the running client World. Does not change networking.
use ambient_core::{
    asset_cache, camera, main_scene,
    transform::{local_to_world, rotation, scale, translation},
};
use ambient_ecs::{Component, ComponentValue, EntityId, World};
use ambient_native_std::{
    asset_cache::{AssetCache, SyncAssetKeyExt},
    asset_url::{AbsAssetUrl, AssetUrl, ContentBaseUrlKey},
};
use std::{
    str::FromStr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use wasm_bindgen::prelude::*;

static SOURCE_WORK_MODE: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
static SOURCE_RENDERING: AtomicBool = AtomicBool::new(true);
// Keep in sync with shared-mirror.ts. Only copied SAB slots cross worker boundaries.
const SOURCE_HEADER: usize = 10;
const SOURCE_FLOATS: usize = SOURCE_HEADER + crate::worker_layout::MAX_ENTITIES * 10;
const ROOTS: usize = crate::worker_layout::MAX_ENTITIES - 1;
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    #[serde(skip)]
    source_entity: EntityId,
    entity_id: String,
    primitive: &'static str,
    model_url: Option<String>,
    scale: [f32; 3],
    color: [f32; 4],
}
#[derive(serde::Serialize)]
struct DescriptorSet {
    revision: u32,
    entities: Vec<Descriptor>,
}
struct CaptureMailbox {
    packet: [f64; SOURCE_FLOATS],
    descriptors: DescriptorSet,
    work_stats: [f64; 3 + ambient_network::ui_cpu_profile::FLOATS],
}
impl CaptureMailbox {
    fn new() -> Self {
        Self {
            packet: [0.; SOURCE_FLOATS],
            work_stats: [0.; 3 + ambient_network::ui_cpu_profile::FLOATS],
            descriptors: DescriptorSet {
                revision: 0,
                entities: Vec::with_capacity(ROOTS),
            },
        }
    }
    fn write_pose(&mut self, slot: usize, position: [f32; 3], rotation: [f32; 4], visible: bool) {
        let offset = SOURCE_HEADER + slot * 10;
        self.packet[offset] = 1.;
        for (i, value) in position.iter().chain(rotation.iter()).enumerate() {
            self.packet[offset + 1 + i] = *value as f64;
        }
        self.packet[offset + 8] = if visible { 1. } else { 0. };
        self.packet[offset + 9] = 1.;
    }
}
#[derive(Default)]
struct ResourceCache {
    id: Option<EntityId>,
    raw_url: Option<String>,
    resolved_url: Option<String>,
}
impl ResourceCache {
    fn refresh(
        &mut self,
        id: EntityId,
        raw_url: Option<&str>,
        base: &AbsAssetUrl,
        assets: &AssetCache,
    ) {
        if self.id == Some(id) && self.raw_url.as_deref() == raw_url {
            return;
        }
        self.id = Some(id);
        self.raw_url = raw_url.map(str::to_owned);
        self.resolved_url = raw_url.and_then(|value| {
            let url = AssetUrl::from_str(value)
                .ok()?
                .resolve(base)
                .ok()?
                .to_download_url(assets)
                .ok()?;
            if url.0.path().contains("/models/") {
                Some(url.to_string())
            } else {
                Some(
                    url.as_directory()
                        .join("models/main.json")
                        .ok()?
                        .to_string(),
                )
            }
        });
    }
}
// Avoid constructing ECSError strings for expected absent optional components.
fn optional<T: ComponentValue + Copy>(
    world: &World,
    id: EntityId,
    component: Component<T>,
    default: T,
) -> T {
    if world.has_component(id, component) {
        world.get(id, component).unwrap()
    } else {
        default
    }
}
static LATEST: OnceLock<Arc<Mutex<CaptureMailbox>>> = OnceLock::new();
pub fn install(game: &mut ambient_network::client_game_state::ClientGameState, user_id: String) {
    let latest = LATEST
        .get_or_init(|| Arc::new(Mutex::new(CaptureMailbox::new())))
        .clone();
    {
        let mut mailbox = latest.lock().unwrap();
        let revision = mailbox
            .descriptors
            .revision
            .checked_add(1)
            .expect("Mirror descriptor revision exhausted");
        let sequence = mailbox.packet[1] + 1.;
        *mailbox = CaptureMailbox::new();
        mailbox.descriptors.revision = revision;
        mailbox.packet[1] = sequence;
        mailbox.packet[2] = revision as f64;
        mailbox.packet[5] = 1.;
    }
    let mut selected = crate::worker_capture_selection::RootSelection::<EntityId, ROOTS>::new();
    let mut resources: [ResourceCache; ROOTS] = std::array::from_fn(|_| ResourceCache::default());
    // Content base is connection-scoped. on_loaded installs a new observer/cache on reconnect.
    let mut base = None;
    let mut previous = f64::NEG_INFINITY;
    let mut source_frames = 0_u64;
    SOURCE_RENDERING.store(true, Ordering::Relaxed);
    SOURCE_WORK_MODE.store(0, Ordering::Relaxed);
    game.add_temporary_system(move |world| {
        source_frames = source_frames.wrapping_add(1);
        let source_rendering = SOURCE_RENDERING.load(Ordering::Relaxed);
        // Update an existing resource in place instead of constructing an entity each frame.
        let control = ambient_network::client_game_state::world_rendering_enabled();
        if world.has_component(world.resource_entity(), control) {
            world
                .set_if_changed(world.resource_entity(), control, source_rendering)
                .unwrap();
        } else {
            world.add_resource(control, source_rendering);
        }
        let mode = if source_rendering {
            0
        } else {
            SOURCE_WORK_MODE.load(Ordering::Relaxed).min(2)
        };
        let mode_control = ambient_network::client_game_state::mirror_source_work_mode();
        if world.has_component(world.resource_entity(), mode_control) {
            world
                .set_if_changed(world.resource_entity(), mode_control, mode)
                .unwrap();
        } else {
            world.add_resource(mode_control, mode);
        }
        let now = js_sys::Date::now();
        if now - previous < 1000. / 30. {
            return false;
        }
        previous = now;
        let assets = world.resource(asset_cache());
        if base.is_none() {
            if !ContentBaseUrlKey.exists(assets) {
                return false;
            }
            base = Some(ContentBaseUrlKey.get(assets));
        }
        selected.retain(|id| {
            world.exists(id)
                && (world.has_component(id, ambient_model::model_from_url())
                    || world.has_component(id, ambient_primitives::cube()))
        });
        let mut candidates = 0;
        // Model roots first; count every candidate without collecting an unbounded list.
        // Public archetype access avoids query()'s boxed iterator and cloned filter sets.
        for models in [true, false] {
            for arch in world.archetypes() {
                let has_model = arch
                    .get_component_buffer(ambient_model::model_from_url())
                    .is_some();
                let matches = if models {
                    has_model
                } else {
                    !has_model
                        && arch
                            .get_component_buffer(ambient_primitives::cube())
                            .is_some()
                };
                if !matches {
                    continue;
                }
                candidates += arch.entity_count();
                if selected.len() == ROOTS {
                    continue;
                }
                for index in 0..arch.entity_count() {
                    let id = arch.get_entity_id_from_index(index);
                    selected.consider(id);
                    if selected.len() == ROOTS {
                        break;
                    }
                }
            }
        }
        let mut mailbox = latest.lock().unwrap();
        let sequence = mailbox.packet[1] + 1.;
        mailbox.packet.fill(0.);
        let mut count = 0;
        let mut changed = false;
        for (selection, id) in selected.iter().enumerate() {
            let matrix = if world.has_component(id, local_to_world()) {
                world.get(id, local_to_world()).unwrap()
            } else {
                glam::Mat4::from_scale_rotation_translation(
                    optional(world, id, scale(), glam::Vec3::ONE),
                    optional(world, id, rotation(), glam::Quat::IDENTITY),
                    optional(world, id, translation(), glam::Vec3::ZERO),
                )
            };
            if !matrix.is_finite() {
                continue;
            }
            let (scale, rotation, position) = matrix.to_scale_rotation_translation();
            if !rotation.is_finite() || scale.abs().min_element() < 1e-8 {
                continue;
            }
            let raw_url = if world.has_component(id, ambient_model::model_from_url()) {
                Some(
                    world
                        .get_ref(id, ambient_model::model_from_url())
                        .unwrap()
                        .as_str(),
                )
            } else {
                None
            };
            let resource = &mut resources[selection];
            resource.refresh(id, raw_url, base.as_ref().unwrap(), assets);
            if raw_url.is_some() && resource.resolved_url.is_none() {
                continue;
            }
            let scale = scale.to_array().map(|v| (v * 10000.).round() / 10000.);
            let color = optional(world, id, ambient_renderer::color(), glam::Vec4::ONE)
                .to_array()
                .map(|v| (v * 10000.).round() / 10000.);
            let primitive = if raw_url.is_some() { "model" } else { "cube" };
            let needs_descriptor = mailbox.descriptors.entities.get(count).map_or(true, |old| {
                old.source_entity != id
                    || old.primitive != primitive
                    || old.model_url.as_deref() != resource.resolved_url.as_deref()
                    || old.scale != scale
                    || old.color != color
            });
            if needs_descriptor {
                let descriptor = Descriptor {
                    source_entity: id,
                    entity_id: id.to_string(),
                    primitive,
                    model_url: resource.resolved_url.clone(),
                    scale,
                    color,
                };
                if count < mailbox.descriptors.entities.len() {
                    mailbox.descriptors.entities[count] = descriptor;
                } else {
                    mailbox.descriptors.entities.push(descriptor);
                }
                changed = true;
            }
            mailbox.write_pose(
                count,
                position.to_array(),
                rotation.to_array(),
                world.has_component(id, main_scene()),
            );
            count += 1;
        }
        changed |= count != mailbox.descriptors.entities.len();
        mailbox.descriptors.entities.truncate(count);
        if changed {
            mailbox.descriptors.revision = mailbox
                .descriptors
                .revision
                .checked_add(1)
                .expect("Mirror descriptor revision exhausted");
        }
        // Same active-camera selection semantics, without allocating a query/filter each capture.
        let mut active: Option<(EntityId, f32)> = None;
        for arch in world.archetypes() {
            if arch.get_component_buffer(main_scene()).is_none()
                || arch.get_component_buffer(camera::active_camera()).is_none()
            {
                continue;
            }
            for index in 0..arch.entity_count() {
                let id = arch.get_entity_id_from_index(index);
                if world.has_component(id, ambient_core::player::user_id())
                    && world.get_ref(id, ambient_core::player::user_id()).unwrap() != &user_id
                {
                    continue;
                }
                let priority = *arch.get_component(index, camera::active_camera()).unwrap();
                if active.map_or(true, |(_, current)| {
                    priority.is_nan() || (!current.is_nan() && priority >= current)
                }) {
                    active = Some((id, priority));
                }
            }
        }
        let mut fovy = 1.;
        let mut near = 0.1;
        if let Some((id, _)) = active {
            if world.has_component(id, local_to_world()) {
                let (_, rotation, position) = world
                    .get(id, local_to_world())
                    .unwrap()
                    .to_scale_rotation_translation();
                if rotation.is_finite() && position.is_finite() {
                    fovy = optional(world, id, camera::fovy(), 1.);
                    near = optional(world, id, camera::near(), 0.1);
                    mailbox.write_pose(ROOTS, position.to_array(), rotation.to_array(), true);
                }
            }
        }
        let revision = mailbox.descriptors.revision;
        let draws = optional(
            world,
            world.resource_entity(),
            ambient_network::client_game_state::world_render_frame_count(),
            0,
        );
        mailbox.work_stats[..3].copy_from_slice(&[
            mode as f64,
            optional(
                world,
                world.resource_entity(),
                ambient_network::client_game_state::mirror_gpu_sync_frame_count(),
                0,
            ) as f64,
            optional(
                world,
                world.resource_entity(),
                ambient_network::client_game_state::mirror_ui_frame_count(),
                0,
            ) as f64,
        ]);
        if let Some(profile) =
            world.resource_opt(ambient_network::client_game_state::mirror_ui_cpu_profile())
        {
            mailbox.work_stats[3..].copy_from_slice(&profile.values);
        }
        mailbox.packet[..SOURCE_HEADER].copy_from_slice(&[
            now,
            sequence,
            revision as f64,
            candidates.saturating_sub(count) as f64,
            count as f64,
            if source_rendering { 1. } else { 0. },
            source_frames as f64,
            draws as f64,
            fovy as f64,
            near as f64,
        ]);
        false
    });
}
// The main-thread publisher caches this view, rebuilding it only after WASM memory growth.
// Reading and capture run synchronously in the same JS realm; this is not a cross-thread
// borrowed Rust pointer. Only the copied SAB slots cross the worker boundary.
#[wasm_bindgen]
pub fn worker_mirror_snapshot_floats() -> usize {
    SOURCE_FLOATS
}
#[wasm_bindgen]
pub fn worker_mirror_snapshot_ptr() -> usize {
    let mailbox = LATEST.get_or_init(|| Arc::new(Mutex::new(CaptureMailbox::new())));
    mailbox.lock().unwrap().packet.as_ptr() as usize
}
#[wasm_bindgen]
pub fn worker_mirror_memory() -> JsValue {
    wasm_bindgen::memory()
}
#[wasm_bindgen]
pub fn worker_mirror_descriptors() -> Result<JsValue, JsValue> {
    let Some(latest) = LATEST.get() else {
        return Ok(JsValue::NULL);
    };
    serde_wasm_bindgen::to_value(&latest.lock().unwrap().descriptors).map_err(Into::into)
}

/// Experimental presentation switch only; input, client systems, UI, and capture continue.
#[wasm_bindgen]
pub fn set_worker_mirror_source_rendering(enabled: bool) {
    SOURCE_RENDERING.store(enabled, Ordering::Relaxed);
}

/// Diagnostic counters use separate fixed storage; snapshot protocol stays unchanged.
#[wasm_bindgen]
pub fn worker_mirror_source_work_stats_ptr() -> usize {
    let mailbox = LATEST.get_or_init(|| Arc::new(Mutex::new(CaptureMailbox::new())));
    mailbox.lock().unwrap().work_stats.as_ptr() as usize
}
#[wasm_bindgen]
pub fn set_worker_mirror_source_work_mode(mode: u32) {
    SOURCE_WORK_MODE.store(mode.min(2), Ordering::Relaxed);
}

#[wasm_bindgen]
pub fn worker_mirror_source_work_stats_floats() -> usize {
    3 + ambient_network::ui_cpu_profile::FLOATS
}
