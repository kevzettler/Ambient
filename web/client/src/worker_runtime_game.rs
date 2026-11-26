//! Independent CPU-only runtime simulation. No GPU/device or legacy client startup.
//! Minimal vertical slice; networking/guest execution are not integrated yet.
use ambient_core::{
    main_scene,
    transform::{rotation, scale, translation},
};
use ambient_ecs::{components, Entity, EntityId, Resource, World, WorldContext};
components!("worker-runtime-game", { @[Resource] player_health: f32, @[Resource] player_energy: f32, });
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
pub struct WorkerRuntimeGame {
    world: World,
    entities: [Option<EntityId>; MAX_ENTITIES],
    generations: [u32; MAX_ENTITIES],
    revision: u32,
    visible: bool,
    movement: [f32; 2],
    player_offset: Vec3,
    previous_ms: f64,
    static_scene: bool,
    snapshot: [f64; HEADER + MAX_ENTITIES * STRIDE + 2],
}
#[wasm_bindgen]
impl WorkerRuntimeGame {
    #[wasm_bindgen(js_name = create)]
    pub fn create() -> WorkerRuntimeGame {
        ambient_sys::set_panic_hook();
        ambient_ecs::init_components();
        ambient_core::init_all_components();
        ambient_primitives::init_components();
        ambient_model::init_components();
        init_components();
        let mut world = World::new("runtime_simulation", WorldContext::Client);
        world.add_resource(player_health(), 1.);
        world.add_resource(player_energy(), 1.);
        Self {
            world,
            entities: [None; MAX_ENTITIES],
            generations: [0; MAX_ENTITIES],
            revision: 0,
            visible: true,
            movement: [0.; 2],
            player_offset: Vec3::ZERO,
            previous_ms: 0.,
            static_scene: false,
            snapshot: [0.; HEADER + MAX_ENTITIES * STRIDE + 2],
        }
    }
    pub fn set_static_scene(&mut self, value: bool) {
        self.static_scene = value;
    }
    pub fn set_movement(&mut self, x: f32, y: f32) {
        self.movement = [x.clamp(-1., 1.), y.clamp(-1., 1.)];
    }
    pub fn damage(&mut self) {
        let health = (*self.world.resource(player_health()) - 0.1).max(0.);
        self.world
            .set(self.world.resource_entity(), player_health(), health)
            .unwrap();
    }
    pub fn restore_health(&mut self) {
        self.world
            .set(self.world.resource_entity(), player_health(), 1.)
            .unwrap();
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
        let dt = if self.previous_ms == 0. {
            0.
        } else {
            ((now_ms - self.previous_ms) / 1000.).clamp(0., 0.1) as f32
        };
        self.previous_ms = now_ms;
        self.player_offset += vec3(self.movement[0], self.movement[1], 0.) * dt * 3.;
        let energy = *self.world.resource(player_energy());
        let moving = self.movement[0] != 0. || self.movement[1] != 0.;
        self.world
            .set(
                self.world.resource_entity(),
                player_energy(),
                (energy + dt * if moving { -0.25 } else { 0.12 }).clamp(0., 1.),
            )
            .unwrap();
        let seconds = if self.static_scene {
            0.
        } else {
            now_ms / 1000.0
        };
        let count = self.entities.iter().flatten().count();
        let health = *self.world.resource(player_health());
        let energy = *self.world.resource(player_energy());
        let snapshot = &mut self.snapshot;
        snapshot.fill(0.);
        snapshot[..HEADER].copy_from_slice(&[now_ms, sequence, self.revision as f64]);
        snapshot[HEADER + MAX_ENTITIES * STRIDE] = health as f64;
        snapshot[HEADER + MAX_ENTITIES * STRIDE + 1] = energy as f64;
        for (slot, id) in self
            .entities
            .iter()
            .enumerate()
            .filter_map(|(slot, id)| id.map(|id| (slot, id)))
        {
            let (position, orientation) = crate::runtime_fixture::pose(slot, count, seconds);
            self.world
                .set(
                    id,
                    translation(),
                    position
                        + if slot == 0 {
                            self.player_offset
                        } else {
                            Vec3::ZERO
                        },
                )
                .unwrap();
            self.world.set(id, rotation(), orientation).unwrap();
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

#[wasm_bindgen]
pub fn worker_runtime_snapshot_floats() -> usize {
    HEADER + MAX_ENTITIES * STRIDE + 2
}
