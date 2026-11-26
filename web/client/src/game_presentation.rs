//! Fixed-capacity presentation publication from the real simulation World.
//! GPU handles and general ECS objects never cross the worker boundary.
use ambient_core::{
    camera, main_scene,
    transform::{local_to_world, rotation, scale, translation},
};
use ambient_ecs::{Component, ComponentValue, EntityId, World};
use ambient_native_std::{
    asset_cache::{AssetCache, SyncAssetKeyExt},
    asset_url::{AssetUrl, ContentBaseUrlKey},
};
use std::str::FromStr;

pub const CAPACITY: usize = crate::worker_layout::MAX_ENTITIES;
pub const CAMERA_SLOT: usize = CAPACITY - 1;
pub const STRIDE: usize = 40;
pub const FLOATS: usize = 3 + CAPACITY * STRIDE + 2;
#[derive(Clone)]
struct Root {
    id: EntityId,
    raw_url: Option<String>,
    primitive: &'static str,
    primitive_params: [f32; 3],
    ui: Option<crate::game_ui::UiDescriptor>,
}
#[derive(serde::Serialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Lifecycle {
    Spawn {
        revision: u32,
        slot: usize,
        generation: u32,
        entity_id: String,
        primitive: &'static str,
        model_url: Option<String>,
        scale: [f32; 3],
        color: [f32; 4],
        primitive_params: [f32; 3],
        ui: Option<crate::game_ui::UiDescriptor>,
    },
    Despawn {
        revision: u32,
        slot: usize,
        generation: u32,
        entity_id: String,
    },
}
pub struct GamePresentation {
    roots: [Option<Root>; CAMERA_SLOT],
    generations: [u32; CAMERA_SLOT],
    revision: u32,
    lifecycle: Vec<Lifecycle>,
    pub packet: [f64; FLOATS],
    pub fovy: f32,
    pub near: f32,
}
fn optional<T: ComponentValue + Copy>(
    world: &World,
    id: EntityId,
    c: Component<T>,
    default: T,
) -> T {
    if world.has_component(id, c) {
        world.get(id, c).unwrap()
    } else {
        default
    }
}
fn primitive(world: &World, id: EntityId) -> Option<&'static str> {
    if world.has_component(id, ambient_model::model_from_url()) {
        Some("model")
    } else if world.has_component(id, ambient_primitives::cube()) {
        Some("cube")
    } else if world.has_component(id, ambient_primitives::sphere()) {
        Some("sphere")
    } else if world.has_component(id, ambient_sky::sky()) {
        Some("sky")
    } else if world.has_component(id, ambient_ui_native::rect::rect()) {
        Some(
            if world.has_component(id, ambient_ui_native::rect::line_from()) {
                "line"
            } else {
                "rect"
            },
        )
    } else if world.has_component(id, ambient_ui_native::text()) {
        Some("text")
    } else {
        None
    }
}
impl GamePresentation {
    pub fn new() -> Self {
        Self {
            roots: std::array::from_fn(|_| None),
            generations: [0; CAMERA_SLOT],
            revision: 0,
            lifecycle: Vec::with_capacity(CAMERA_SLOT * 2),
            packet: [0.; FLOATS],
            fovy: 1.,
            near: 0.1,
        }
    }
    pub fn revision(&self) -> u32 {
        self.revision
    }
    fn next_revision(&mut self) -> anyhow::Result<u32> {
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("Presentation revision exhausted"))?;
        Ok(self.revision)
    }
    fn despawn(&mut self, slot: usize) -> anyhow::Result<()> {
        if let Some(root) = self.roots[slot].take() {
            let revision = self.next_revision()?;
            self.lifecycle.push(Lifecycle::Despawn {
                revision,
                slot,
                generation: self.generations[slot],
                entity_id: root.id.to_string(),
            });
        }
        Ok(())
    }
    fn write_pose(
        &mut self,
        slot: usize,
        generation: u32,
        position: glam::Vec3,
        rotation: glam::Quat,
        visible: bool,
    ) {
        let offset = 3 + slot * STRIDE;
        self.packet[offset] = generation as f64;
        for i in 0..3 {
            self.packet[offset + 1 + i] = position[i] as f64;
        }
        for (i, value) in rotation.to_array().iter().enumerate() {
            self.packet[offset + 4 + i] = *value as f64;
        }
        self.packet[offset + 8] = if visible { 1. } else { 0. };
        self.packet[offset + 9] = 1.;
    }
    pub fn capture(&mut self, world: &World, assets: &AssetCache, now: f64) -> anyhow::Result<()> {
        anyhow::ensure!(now.is_finite(), "Invalid presentation timestamp");
        anyhow::ensure!(
            self.lifecycle.is_empty(),
            "Presentation lifecycle must be drained before next capture"
        );
        let sequence = self.packet[1] + 1.;
        self.packet.fill(0.);
        for slot in 0..CAMERA_SLOT {
            if self.roots[slot]
                .as_ref()
                .is_some_and(|root| !world.exists(root.id) || primitive(world, root.id).is_none())
            {
                self.despawn(slot)?;
            }
        }
        for arch in world.archetypes() {
            if arch
                .get_component_buffer(ambient_model::model_from_url())
                .is_none()
                && arch
                    .get_component_buffer(ambient_primitives::cube())
                    .is_none()
                && arch
                    .get_component_buffer(ambient_primitives::sphere())
                    .is_none()
                && arch.get_component_buffer(ambient_sky::sky()).is_none()
                && arch
                    .get_component_buffer(ambient_ui_native::rect::rect())
                    .is_none()
                && arch
                    .get_component_buffer(ambient_ui_native::text())
                    .is_none()
            {
                continue;
            }
            for index in 0..arch.entity_count() {
                let id = arch.get_entity_id_from_index(index);
                let kind = primitive(world, id).unwrap();
                let matrix = optional(
                    world,
                    id,
                    local_to_world(),
                    glam::Mat4::from_scale_rotation_translation(
                        optional(world, id, scale(), glam::Vec3::ONE),
                        optional(world, id, rotation(), glam::Quat::IDENTITY),
                        optional(world, id, translation(), glam::Vec3::ZERO),
                    ),
                );
                anyhow::ensure!(matrix.is_finite(), "Invalid presentation matrix");
                let (size, rotation, position) = matrix.to_scale_rotation_translation();
                // Zero scale is valid hidden content; retain its slot with a hidden pose.
                if !rotation.is_finite() || size.abs().min_element() < 1e-8 {
                    if let Some(slot) = self
                        .roots
                        .iter()
                        .position(|root| root.as_ref().is_some_and(|root| root.id == id))
                    {
                        self.write_pose(
                            slot,
                            self.generations[slot],
                            matrix.w_axis.truncate(),
                            glam::Quat::IDENTITY,
                            false,
                        );
                    }
                    continue;
                }
                let slot = self
                    .roots
                    .iter()
                    .position(|root| root.as_ref().is_some_and(|root| root.id == id))
                    .or_else(|| self.roots.iter().position(Option::is_none))
                    .ok_or_else(|| {
                        anyhow::anyhow!("Game presentation capacity exceeded ({CAMERA_SLOT} roots)")
                    })?;
                let raw = if kind == "model" {
                    Some(
                        world
                            .get_ref(id, ambient_model::model_from_url())
                            .unwrap()
                            .as_str(),
                    )
                } else {
                    None
                };
                let size = size.to_array().map(|v| (v * 10000.).round() / 10000.);
                let color = optional(
                    world,
                    id,
                    if matches!(kind, "rect" | "line") {
                        ambient_ui_native::background_color()
                    } else {
                        ambient_renderer::color()
                    },
                    glam::Vec4::ONE,
                )
                .to_array();
                let is_ui_leaf = matches!(kind, "rect" | "line" | "text");
                let primitive_params = if kind == "sphere" {
                    [
                        optional(world, id, ambient_primitives::sphere_radius(), 0.5),
                        optional(world, id, ambient_primitives::sphere_sectors(), 36) as f32,
                        optional(world, id, ambient_primitives::sphere_stacks(), 18) as f32,
                    ]
                } else {
                    [0.; 3]
                };
                let changed = self.roots[slot].as_ref().map_or(true, |root| {
                    root.primitive != kind
                        || root.raw_url.as_deref() != raw
                        || root.primitive_params != primitive_params
                        || (is_ui_leaf
                            && root.ui.as_ref().map_or(true, |ui| !ui.matches(world, id)))
                });
                if changed {
                    let url = match raw {
                        Some(raw) => {
                            let base = ContentBaseUrlKey.get(assets);
                            let url = AssetUrl::from_str(raw)?
                                .resolve(&base)?
                                .to_download_url(assets)?;
                            Some(if url.0.path().contains("/models/") {
                                url.to_string()
                            } else {
                                url.as_directory().join("models/main.json")?.to_string()
                            })
                        }
                        None => None,
                    };
                    let ui = if is_ui_leaf {
                        Some(crate::game_ui::UiDescriptor::capture(world, id, assets)?)
                    } else {
                        None
                    };
                    self.despawn(slot)?;
                    self.generations[slot] = self.generations[slot]
                        .checked_add(1)
                        .ok_or_else(|| anyhow::anyhow!("Presentation generation exhausted"))?;
                    let revision = self.next_revision()?;
                    self.lifecycle.push(Lifecycle::Spawn {
                        revision,
                        slot,
                        generation: self.generations[slot],
                        entity_id: id.to_string(),
                        primitive: kind,
                        model_url: url,
                        scale: size,
                        color,
                        primitive_params,
                        ui: ui.clone(),
                    });
                    self.roots[slot] = Some(Root {
                        id,
                        raw_url: raw.map(str::to_owned),
                        primitive: kind,
                        primitive_params,
                        ui,
                    });
                }
                self.write_pose(
                    slot,
                    self.generations[slot],
                    position,
                    rotation,
                    ambient_core::visibility::is_visible(world, id)
                        .map_err(anyhow::Error::msg)?,
                );
                let offset = 3 + slot * STRIDE;
                for (i, value) in size.iter().chain(color.iter()).enumerate() {
                    self.packet[offset + 10 + i] = *value as f64;
                }
                if is_ui_leaf {
                    use ambient_ui_native::rect::{line_from, line_to, line_width};
                    use ambient_ui_native::{
                        border_color, border_radius, border_thickness, font_size, height, width,
                    };
                    let from = optional(world, id, line_from(), glam::Vec3::ZERO);
                    let to = optional(world, id, line_to(), glam::Vec3::ZERO);
                    let radius = optional(world, id, border_radius(), glam::Vec4::ZERO);
                    let border = optional(world, id, border_color(), glam::Vec4::ZERO);
                    let values = [
                        optional(world, id, width(), 0.),
                        optional(world, id, height(), 0.),
                        from.x,
                        from.y,
                        from.z,
                        to.x,
                        to.y,
                        to.z,
                        optional(world, id, line_width(), 1.),
                        optional(world, id, font_size(), 12.),
                        radius.x,
                        radius.y,
                        radius.z,
                        radius.w,
                        border.x,
                        border.y,
                        border.z,
                        border.w,
                        optional(world, id, border_thickness(), 0.),
                        optional(world, id, ambient_renderer::color(), glam::Vec4::ONE).x,
                        optional(world, id, ambient_renderer::color(), glam::Vec4::ONE).y,
                        optional(world, id, ambient_renderer::color(), glam::Vec4::ONE).z,
                        optional(world, id, ambient_renderer::color(), glam::Vec4::ONE).w,
                    ];
                    for (i, value) in values.iter().enumerate() {
                        self.packet[offset + 17 + i] = *value as f64;
                    }
                }
            }
        }
        let user = world.resource(ambient_core::player::local_user_id());
        let mut active = None;
        for arch in world.archetypes() {
            if arch.get_component_buffer(main_scene()).is_none()
                || arch.get_component_buffer(camera::active_camera()).is_none()
            {
                continue;
            }
            for index in 0..arch.entity_count() {
                let id = arch.get_entity_id_from_index(index);
                if world.has_component(id, ambient_core::player::user_id())
                    && world.get_ref(id, ambient_core::player::user_id()).unwrap() != user
                {
                    continue;
                }
                let priority = *arch.get_component(index, camera::active_camera()).unwrap();
                if active.map_or(true, |(_, old): (EntityId, f32)| {
                    priority.is_nan() || (!old.is_nan() && priority >= old)
                }) {
                    active = Some((id, priority));
                }
            }
        }
        if let Some((id, _)) = active {
            if world.has_component(id, local_to_world()) {
                let (_, rotation, position) = world
                    .get(id, local_to_world())
                    .unwrap()
                    .to_scale_rotation_translation();
                anyhow::ensure!(
                    rotation.is_finite() && position.is_finite(),
                    "Invalid presentation camera"
                );
                self.fovy = optional(world, id, camera::fovy(), 1.);
                self.near = optional(world, id, camera::near(), 0.1);
                self.write_pose(CAMERA_SLOT, 1, position, rotation, true);
            }
        }
        self.packet[FLOATS - 2] = self.fovy as f64;
        self.packet[FLOATS - 1] = self.near as f64;
        self.packet[..3].copy_from_slice(&[now, sequence, self.revision as f64]);
        Ok(())
    }
    /// Font measurement is renderer-owned. Apply intrinsic sizes only while
    /// identity, resource generation and text content still match the source.
    pub fn apply_layout(
        &self,
        world: &mut World,
        slot: usize,
        generation: u32,
        width: f32,
        height: f32,
    ) {
        if slot >= CAMERA_SLOT
            || !width.is_finite()
            || !height.is_finite()
            || width < 0.
            || height < 0.
        {
            return;
        }
        let Some(root) = &self.roots[slot] else {
            return;
        };
        if self.generations[slot] != generation
            || root.primitive != "text"
            || !world.exists(root.id)
            || root
                .ui
                .as_ref()
                .map_or(true, |ui| !ui.matches(world, root.id))
        {
            return;
        }
        world
            .set_if_changed(root.id, ambient_ui_native::width(), width)
            .unwrap();
        world
            .set_if_changed(root.id, ambient_ui_native::height(), height)
            .unwrap();
    }

    pub fn drain_lifecycle(&mut self) -> Result<wasm_bindgen::JsValue, serde_wasm_bindgen::Error> {
        let messages = serde_wasm_bindgen::to_value(&self.lifecycle)?;
        self.lifecycle.clear();
        Ok(messages)
    }
}
