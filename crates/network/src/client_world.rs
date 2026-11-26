//! Network/guest world ownership, independent of GPU and presentation resources.
use ambient_ecs::{Entity, FrameEvent, System, SystemGroup, World, WorldContext};
use ambient_native_std::asset_cache::AssetCache;

/// The connection owns only access to a world and its CPU asset cache.
/// Implementations must not require rendering to receive or apply game traffic.
pub trait ClientWorld: Send + 'static {
    fn world_mut(&mut self) -> &mut World;
    fn assets(&self) -> &AssetCache;
}

/// CPU-only owner for the simulation actor. Systems/resources are explicit so
/// renderer/model-upload systems cannot be installed implicitly by construction.
#[derive(Debug)]
pub struct ClientSimulation {
    pub world: World,
    assets: AssetCache,
    systems: SystemGroup,
}
impl ClientSimulation {
    pub fn new(assets: AssetCache, resources: Entity, systems: SystemGroup) -> Self {
        let mut world = World::new("client_simulation", WorldContext::Client);
        world
            .add_components(world.resource_entity(), resources)
            .unwrap();
        Self {
            world,
            assets,
            systems,
        }
    }
    /// Run on the simulation actor's clock, never from a render callback.
    pub fn tick(&mut self) {
        self.world.next_frame();
        self.systems.run(&mut self.world, &FrameEvent);
    }
}
impl ClientWorld for ClientSimulation {
    fn world_mut(&mut self) -> &mut World {
        &mut self.world
    }
    fn assets(&self) -> &AssetCache {
        &self.assets
    }
}
impl ClientWorld for crate::client_game_state::ClientGameState {
    fn world_mut(&mut self) -> &mut World {
        &mut self.world
    }
    fn assets(&self) -> &AssetCache {
        &self.assets
    }
}
