//! Declarative visibility evaluated by the CPU presentation publisher, before
//! renderer assets (and therefore scene-membership tags) need to exist.
use crate::hierarchy::parent;
pub use ambient_ecs::generated::rendering::components::visible;
use ambient_ecs::{EntityId, World};

/// False on any ancestor hides a subtree. Removing the value restores inherited
/// visibility. No heap storage is needed, including while walking a hierarchy.
/// Malformed/cyclic or exceptionally deep hierarchies fail explicitly.
pub fn is_visible(world: &World, mut id: EntityId) -> Result<bool, &'static str> {
    for _ in 0..1024 {
        if !world.exists(id) {
            return Ok(true);
        }
        if world.has_component(id, visible()) && !world.get(id, visible()).unwrap() {
            return Ok(false);
        }
        if !world.has_component(id, parent()) {
            return Ok(true);
        }
        id = world.get(id, parent()).unwrap();
    }
    Err("Visibility hierarchy is cyclic or exceeds 1024 ancestors")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ambient_ecs::{Entity, WorldContext};
    fn world() -> World {
        ambient_ecs::init_components();
        crate::init_all_components();
        ambient_ecs::generated::rendering::components::init_components();
        World::new("visibility", WorldContext::Client)
    }
    #[test]
    fn hidden_before_loading_and_restored_without_scene_tags_or_new_assets() {
        let mut w = world();
        let root = Entity::new().with(visible(), false).spawn(&mut w);
        let child = Entity::new()
            .with(parent(), root)
            .with(visible(), true)
            .spawn(&mut w);
        let leaf = Entity::new().with(parent(), child).spawn(&mut w);
        assert!(!is_visible(&w, leaf).unwrap());
        w.set(root, visible(), true).unwrap();
        assert!(is_visible(&w, leaf).unwrap());
        w.set(child, visible(), false).unwrap();
        assert!(!is_visible(&w, leaf).unwrap());
        w.remove_component(child, visible()).unwrap();
        assert!(is_visible(&w, leaf).unwrap());
        w.set(root, visible(), false).unwrap();
        w.remove_component(root, visible()).unwrap();
        assert!(is_visible(&w, leaf).unwrap());
        assert!(w.exists(leaf));
        assert!(!w.has_component(leaf, crate::main_scene()));
    }
    #[test]
    fn reparenting_and_retirement_do_not_leave_stale_inherited_visibility() {
        let mut w = world();
        let hidden = Entity::new().with(visible(), false).spawn(&mut w);
        let shown = Entity::new().spawn(&mut w);
        let child = Entity::new().with(parent(), hidden).spawn(&mut w);
        assert!(!is_visible(&w, child).unwrap());
        w.set(child, parent(), shown).unwrap();
        assert!(is_visible(&w, child).unwrap());
        w.set(child, parent(), hidden).unwrap();
        w.despawn(hidden);
        assert!(is_visible(&w, child).unwrap());
    }
    #[test]
    fn cyclic_hierarchy_is_an_error_instead_of_hanging_the_simulation() {
        let mut w = world();
        let a = Entity::new().spawn(&mut w);
        let b = Entity::new().with(parent(), a).spawn(&mut w);
        w.add_component(a, parent(), b).unwrap();
        assert!(is_visible(&w, a).unwrap_err().contains("cyclic"));
    }
}
