//! Local CPU-only ECS fixture. Not yet attached to the network client or guest runtime.
use ambient_core::{
    main_scene,
    transform::{rotation, scale, translation},
};
use ambient_ecs::{Entity, EntityId, World, WorldContext};
use ambient_renderer::color;
use glam::{vec3, vec4, Quat, Vec3};
use wasm_bindgen::prelude::*;

// Version 3: [timestamp, sequence, revision], then fixed-capacity records:
// [generation, position xyz, quaternion xyzw, visible, present]. Keep protocol.ts in sync.
use crate::worker_layout::MAX_ENTITIES;
const HEADER: usize = 3;
const STRIDE: usize = 10;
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
    },
    Despawn {
        revision: u32,
        slot: usize,
        generation: u32,
        entity_id: String,
    },
}
#[wasm_bindgen]
pub struct WorkerGameProbe {
    world: World,
    entities: [Option<EntityId>; MAX_ENTITIES],
    generations: [u32; MAX_ENTITIES],
    revision: u32,
    visible: bool,
    snapshot: [f64; HEADER + MAX_ENTITIES * STRIDE],
}
#[wasm_bindgen]
impl WorkerGameProbe {
    #[wasm_bindgen(js_name = create)]
    pub fn create() -> WorkerGameProbe {
        ambient_sys::set_panic_hook();
        ambient_ecs::init_components();
        ambient_core::init_all_components();
        ambient_primitives::init_components();
        ambient_model::init_components();
        Self {
            world: World::new("worker_game_world", WorldContext::Client),
            entities: [None; MAX_ENTITIES],
            generations: [0; MAX_ENTITIES],
            revision: 0,
            visible: true,
            snapshot: [0.; HEADER + MAX_ENTITIES * STRIDE],
        }
    }
    pub fn has_entity(&self, slot: usize) -> bool {
        self.entities.get(slot).is_some_and(Option::is_some)
    }
    pub fn spawn_entity(
        &mut self,
        slot: usize,
        model_url: Option<String>,
    ) -> Result<JsValue, JsValue> {
        if slot >= MAX_ENTITIES || self.entities[slot].is_some() {
            return Err(JsValue::from_str("Render slot unavailable"));
        }
        self.generations[slot] = self.generations[slot]
            .checked_add(1)
            .ok_or_else(|| JsValue::from_str("Generation exhausted"))?;
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| JsValue::from_str("Revision exhausted"))?;
        let is_model = model_url.is_some();
        let colors = [
            vec4(0.2, 0.8, 1.0, 1.0),
            vec4(1.0, 0.3, 0.3, 1.0),
            vec4(0.3, 1.0, 0.4, 1.0),
        ];
        let mut data = Entity::new()
            .with(translation(), Vec3::ZERO)
            .with(rotation(), Quat::IDENTITY)
            .with(scale(), Vec3::ONE * if is_model { 0.35 } else { 0.65 })
            .with(
                color(),
                if is_model {
                    glam::Vec4::ONE
                } else {
                    colors[slot % 3]
                },
            );
        if let Some(url) = model_url {
            data = data.with(ambient_model::model_from_url(), url);
        } else {
            data = data.with(ambient_primitives::cube(), ());
        }
        if self.visible {
            data = data.with(main_scene(), ());
        }
        let id = data.spawn(&mut self.world);
        self.entities[slot] = Some(id);
        serde_wasm_bindgen::to_value(&Lifecycle::Spawn {
            revision: self.revision,
            slot,
            generation: self.generations[slot],
            entity_id: id.to_string(),
            primitive: if is_model { "model" } else { "cube" },
            model_url: self
                .world
                .get_cloned(id, ambient_model::model_from_url())
                .ok(),
            scale: self.world.get(id, scale()).unwrap().to_array(),
            color: self.world.get(id, color()).unwrap().to_array(),
        })
        .map_err(Into::into)
    }
    pub fn despawn_entity(&mut self, slot: usize) -> Result<JsValue, JsValue> {
        let id = self
            .entities
            .get(slot)
            .and_then(|id| *id)
            .ok_or_else(|| JsValue::from_str("Entity does not exist"))?;
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| JsValue::from_str("Revision exhausted"))?;
        self.world.despawn(id);
        self.entities[slot] = None;
        serde_wasm_bindgen::to_value(&Lifecycle::Despawn {
            revision: self.revision,
            slot,
            generation: self.generations[slot],
            entity_id: id.to_string(),
        })
        .map_err(Into::into)
    }
    pub fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
        for id in self.entities.iter().flatten().copied() {
            if visible && !self.world.has_component(id, main_scene()) {
                self.world.add_component(id, main_scene(), ()).unwrap();
            } else if !visible && self.world.has_component(id, main_scene()) {
                self.world.remove_component(id, main_scene()).unwrap();
            }
        }
    }
    /// Compatibility export; the worker uses tick_in_place and snapshot_ptr instead.
    pub fn tick(&mut self, now_ms: f64, sequence: f64) -> Box<[f64]> {
        self.tick_in_place(now_ms, sequence);
        self.snapshot.to_vec().into_boxed_slice()
    }
    pub fn snapshot_ptr(&self) -> usize {
        self.snapshot.as_ptr() as usize
    }
    /// Advance into stable WASM storage without allocating a binding return array.
    pub fn tick_in_place(&mut self, now_ms: f64, sequence: f64) {
        self.world.next_frame();
        let seconds = now_ms / 1000.0;
        let count = self.entities.iter().flatten().count();
        let columns = (count as f64).sqrt().ceil().max(1.) as usize;
        let spacing = if count > 64 { 0.8 } else { 1.1 };
        let snapshot = &mut self.snapshot;
        snapshot.fill(0.);
        snapshot[..HEADER].copy_from_slice(&[now_ms, sequence, self.revision as f64]);
        for (slot, id) in self
            .entities
            .iter()
            .enumerate()
            .filter_map(|(slot, id)| id.map(|id| (slot, id)))
        {
            let phase = seconds * 0.7 + slot as f64;
            self.world
                .set(
                    id,
                    translation(),
                    vec3(
                        if count <= 16 {
                            (slot % 4) as f32 * 2.0 - 3.0
                        } else {
                            ((slot % columns) as f32 - (columns - 1) as f32 * 0.5) * spacing
                        } + phase.sin() as f32 * 0.35,
                        if count <= 16 {
                            (slot / 4) as f32 * 2.0
                        } else {
                            2.0 + ((slot / columns) as f32 - (columns - 1) as f32 * 0.5) * spacing
                        },
                        0.5,
                    ),
                )
                .unwrap();
            self.world
                .set(
                    id,
                    rotation(),
                    Quat::from_rotation_z((phase % std::f64::consts::TAU) as f32)
                        * Quat::from_rotation_x(0.2),
                )
                .unwrap();
            let position = self.world.get(id, translation()).unwrap();
            let orientation = self.world.get(id, rotation()).unwrap();
            let start = HEADER + slot * STRIDE;
            snapshot[start] = self.generations[slot] as f64;
            for (dst, value) in snapshot[start + 1..start + 4]
                .iter_mut()
                .zip(position.to_array())
            {
                *dst = value as f64;
            }
            for (dst, value) in snapshot[start + 4..start + 8]
                .iter_mut()
                .zip(orientation.to_array())
            {
                *dst = value as f64;
            }
            snapshot[start + 8] = if self.world.has_component(id, main_scene()) {
                1.0
            } else {
                0.0
            };
            snapshot[start + 9] = 1.0;
        }
    }
}
