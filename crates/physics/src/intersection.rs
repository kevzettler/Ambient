use std::collections::HashSet;

use ambient_core::{asset_cache, transform::translation};
use ambient_ecs::{query, ArchetypeFilter, EntityId, World};
use ambient_meshes::cuboid::CuboidMesh;
use ambient_native_std::{asset_cache::SyncAssetKeyExt, mesh::Mesh, shapes::Ray};
use ambient_network::server;
use glam::Vec3;
use itertools::Itertools;
use ordered_float::OrderedFloat;
use physxx::{
    PxConvexFlag, PxConvexMesh, PxConvexMeshDesc, PxConvexMeshGeometry, PxOverlapCallback,
    PxQueryFilterData, PxRaycastCallback, PxRigidActor, PxShape, PxTransform, PxUserData,
};
use serde::{Deserialize, Serialize};

use crate::{main_physics_scene, physx::PhysicsKey, ColliderScene, PxShapeUserData};

pub fn get_entities_in_radius(world: &World, center: Vec3, radius: f32) -> Vec<EntityId> {
    query((translation(),))
        .iter(world, None)
        .filter_map(|(id, (&pos,))| {
            if (pos - center).length() <= radius {
                Some(id)
            } else {
                None
            }
        })
        .collect_vec()
}

pub fn raycast_first(world: &World, ray: Ray) -> Option<(EntityId, f32)> {
    raycast_first_px(world, ray).and_then(|(shape, dist)| {
        shape
            .get_user_data::<PxShapeUserData>()
            .map(|ud| (ud.entity, dist))
    })
}

fn raycast_first_px(world: &World, ray: Ray) -> Option<(PxShape, f32)> {
    (0..3)
        .filter_map(|i| raycast_first_collider_type_px(world, ColliderScene::from_usize(i), ray))
        .sorted_by_key(|x| OrderedFloat(x.1))
        .next()
}

pub fn raycast_first_collider_type(
    world: &World,
    collider_type: ColliderScene,
    ray: Ray,
) -> Option<(EntityId, f32)> {
    raycast_first_collider_type_px(world, collider_type, ray).and_then(|(shape, dist)| {
        shape
            .get_user_data::<PxShapeUserData>()
            .map(|ud| (ud.entity, dist))
    })
}
pub fn raycast_first_collider_type_px(
    world: &World,
    collider_type: ColliderScene,
    ray: Ray,
) -> Option<(PxShape, f32)> {
    let mut hit = PxRaycastCallback::new(0);
    let scene = collider_type.get_scene(world);
    let filter_data = PxQueryFilterData::new();
    if scene.raycast(ray.origin, ray.dir, f32::MAX, &mut hit, None, &filter_data) {
        let block = hit.block().unwrap();
        if let Some(shape) = block.shape {
            return Some((shape, block.distance));
        }
    }
    None
}

pub fn raycast(world: &World, ray: Ray) -> Vec<(EntityId, f32)> {
    raycast_px(world, ray)
        .into_iter()
        .flat_map(|(shape, dist)| {
            shape
                .get_user_data::<PxShapeUserData>()
                .map(|ud| (ud.entity, dist))
        })
        .collect_vec()
}

fn raycast_px(world: &World, ray: Ray) -> Vec<(PxShape, f32)> {
    (0..3)
        .flat_map(|i| {
            raycast_collider_type_px(world, ColliderScene::from_usize(i), ray).into_iter()
        })
        .sorted_by_key(|x| OrderedFloat(x.1))
        .collect_vec()
}

pub fn raycast_collider_type(
    world: &World,
    collider_type: ColliderScene,
    ray: Ray,
) -> Vec<(EntityId, f32)> {
    raycast_collider_type_px(world, collider_type, ray)
        .into_iter()
        .filter_map(|(shape, dist)| {
            shape
                .get_user_data::<PxShapeUserData>()
                .map(|ud| (ud.entity, dist))
        })
        .collect()
}
pub fn raycast_collider_type_px(
    world: &World,
    collider_type: ColliderScene,
    ray: Ray,
) -> Vec<(PxShape, f32)> {
    let mut hit = PxRaycastCallback::new(100);
    let scene = collider_type.get_scene(world);
    let filter_data = PxQueryFilterData::new();
    if scene.raycast(ray.origin, ray.dir, f32::MAX, &mut hit, None, &filter_data) {
        return hit
            .touches()
            .into_iter()
            .filter_map(|hit| hit.shape.map(|shape| (shape, hit.distance)))
            .collect_vec();
    }
    Vec::new()
}

pub fn intersect_frustum(world: &World, frustum_corners: &[Vec3; 8]) -> Vec<EntityId> {
    let mut hit_call = PxOverlapCallback::new(1000);
    let filter_data = PxQueryFilterData::new();
    let mesh = Mesh::from(&CuboidMesh {
        positions: *frustum_corners,
        color: None,
        texcoords: false,
        normals: false,
        tangents: false,
    });
    let physics = PhysicsKey.get(world.resource(asset_cache()));
    let desc = mesh.into_geometry(|positions, indices| PxConvexMeshDesc {
        points: positions,
        indices: Some(indices),
        vertex_limit: None,
        flags: Some(PxConvexFlag::COMPUTE_CONVEX),
    });
    let px_mesh = match PxConvexMesh::from_desc(physics.physics, physics.cooking, desc) {
        Ok(px_mesh) => px_mesh,
        Err(err) => {
            tracing::warn!("Failed to construct interesection frustum: {:?}", err);
            return Vec::new();
        }
    };
    let geo = PxConvexMeshGeometry::new(&px_mesh, None, None);

    let scene = world.resource(main_physics_scene());
    if scene.overlap(&geo, PxTransform::identity(), &mut hit_call, &filter_data) {
        let mut res = HashSet::new();
        for hit in hit_call.touches() {
            for shape in hit.actor.get_shapes() {
                let ud = shape.get_user_data::<PxShapeUserData>().unwrap();
                res.insert(ud.entity);
            }
        }
        res.into_iter().collect()
    } else {
        Vec::new()
    }
}

pub async fn rpc_pick(
    args: server::RpcArgs,
    (ray, filter): (Ray, RaycastFilter),
) -> Option<(EntityId, f32)> {
    let state = args.state.lock();
    raycast_filtered(state.get_player_world(&args.user_id)?, filter, ray)
}

pub fn raycast_filtered(world: &World, filter: RaycastFilter, ray: Ray) -> Option<(EntityId, f32)> {
    let hits = if let Some(collider_type) = filter.collider_type {
        raycast_collider_type(world, collider_type, ray)
    } else {
        raycast(world, ray)
    };
    if let Some(filter) = &filter.entities {
        hits.into_iter()
            .filter(|(id, _)| filter.matches_entity(world, *id))
            .min_by_key(|(_, dist)| OrderedFloat(*dist))
    } else {
        hits.into_iter().min_by_key(|(_, dist)| OrderedFloat(*dist))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RaycastFilter {
    pub entities: Option<ArchetypeFilter>,
    pub collider_type: Option<ColliderScene>,
}

/// Sweep against the physical shapes below a specific hierarchy root. Uses the
/// triangle mesh geometry itself, not the convex proxy used by some queries.
/// GeometryQuery uses stack hit storage and avoids a scene callback allocation.
pub fn sweep_sphere(world: &World, target: EntityId, origin: Vec3,
    displacement: Vec3, radius: f32) -> Option<(f32, Vec3)> {
    use physxx::{PxSphereGeometry, PxHitFlags, PxRigidActor, sweep::SweepConfig};
    if !origin.is_finite() || !displacement.is_finite() || !radius.is_finite() || radius <= 0. {
        return None;
    }
    let distance = displacement.length();
    if distance < 0.00001 { return None; }
    let direction = displacement / distance;
    let geometry = PxSphereGeometry::new(radius);
    let pose = PxTransform::from_translation(origin);
    let mut closest: Option<(f32, Vec3)> = None;
    static SHAPES: std::sync::OnceLock<ambient_ecs::TypedReadQuery<ambient_ecs::Component<PxShape>>>
        = std::sync::OnceLock::new();
    let shapes = SHAPES.get_or_init(|| query(crate::physx::physics_shape()));
    for (id, shape) in shapes.iter(world, None) {
        let mut ancestor = id;
        let mut included = false;
        for _ in 0..64 {
            if ancestor == target { included = true; break; }
            let Ok(next) = world.get(ancestor, ambient_core::hierarchy::parent()) else { break; };
            ancestor = next;
        }
        if !included { continue; }
        let Some(actor) = shape.get_actor() else { continue; };
        // physics_shape stores only the first shape. Imported terrain attaches
        // water plus many mesh chunks to the same actor; test all of them.
        actor.for_each_shape(&mut |shape| {
            let target_geometry = shape.get_geometry();
            let target_pose = shape.get_global_pose(actor);
            let sweep = SweepConfig { dir: direction, max_dist: distance,
                src_pose: &pose, src_geom: &geometry, dst_pose: &target_pose,
                dst_geom: &target_geometry, flags: PxHitFlags::DEFAULT | PxHitFlags::MTD | PxHitFlags::MESH_BOTH_SIDES, inflation: 0. };
            if let Some(hit) = sweep.sweep() {
                // Two-sided imported triangle meshes can return winding normals
                // facing along the sweep. Orient an entering hit toward the swept
                // sphere. For initial overlaps, use the contact's side independently
                // of movement so an escaping ship is not reflected back inward.
                let mut normal = hit.normal;
                if hit.distance > 0. && direction.dot(normal) > 0. { normal = -normal; }
                if hit.distance <= 0. && hit.position.is_finite()
                    && (origin - hit.position).dot(normal) < 0. { normal = -normal; }
                if hit.distance.is_finite() && normal.is_finite()
                    && normal.length_squared() > 0.000001
                    && direction.dot(normal) < -0.0001
                    && closest.map_or(true, |previous| hit.distance < previous.0) {
                    closest = Some((hit.distance, normal.normalize()));
                }
            }
        });
    }
    closest
}

#[cfg(test)]
mod swept_motion_tests {
    use super::*;
    use physxx::{PxBoxGeometry, PxSphereGeometry, PxHitFlags, sweep::SweepConfig};

    #[test]
    fn sphere_sweep_hits_thin_ground_before_boost_endpoint_passes_under_it() {
        let physics = crate::physx::Physics::new();
        let sphere = PxSphereGeometry::new(1.5);
        let ground = PxBoxGeometry::new(100., 100., 0.005);
        let pose = PxTransform::from_translation(Vec3::Z * 2.);
        let ground_pose = PxTransform::from_translation(Vec3::ZERO);
        for distance in [1.25, 3.75, 30.] {
            let hit = SweepConfig { dir: -Vec3::Z, max_dist: distance,
                src_pose: &pose, src_geom: &sphere, dst_pose: &ground_pose,
                dst_geom: &ground, flags: PxHitFlags::DEFAULT | PxHitFlags::MTD | PxHitFlags::MESH_BOTH_SIDES, inflation: 0. }
                .sweep().expect("continuous motion must hit even if its endpoint is below ground");
            assert!((hit.distance - 0.495).abs() < 0.001);
            assert!(hit.normal.dot(Vec3::Z) > 0.999);
        }
        // Exercise the actual host query, including imported child ancestry and
        // rejection of shapes outside the requested map hierarchy.
        use ambient_ecs::{Entity, WorldContext};
        use physxx::{PxMaterial, PxRigidStaticRef, PxRigidActor};
        ambient_ecs::init_components();
        ambient_core::init_all_components();
        crate::physx::init_components();
        let mut world = World::new("swept-terrain-test", WorldContext::Server);
        let root = Entity::new().spawn(&mut world);
        let child = Entity::new().with(ambient_core::hierarchy::parent(), root).spawn(&mut world);
        let material = PxMaterial::new(physics.physics, 0.5, 0.5, 0.);
        let actor = PxRigidStaticRef::new(physics.physics, &ground_pose);
        let shape = PxShape::new(physics.physics, &ground, &[&material], Some(true), None);
        let off_path = PxShape::new(physics.physics, &ground, &[&material], Some(true), None);
        off_path.set_local_pose(&PxTransform::from_translation(Vec3::X * 1000.));
        actor.attach_shape(&off_path);
        actor.attach_shape(&shape);
        Entity::new().with(ambient_core::hierarchy::parent(), child)
            .with(crate::physx::physics_shape(), off_path).spawn(&mut world);
        let hit = sweep_sphere(&world, root, Vec3::Z * 2., -Vec3::Z * 3.75, 1.5).unwrap();
        assert!((hit.0 - 0.495).abs() < 0.001);
        assert!(hit.1.z > 0.999);
        // Initial overlap normals must come from geometry (MTD), not -motion:
        // otherwise a ship trying to escape can be reflected back underneath.
        let overlap = sweep_sphere(&world, root, Vec3::Z, -Vec3::Z, 1.5).unwrap();
        assert!(overlap.0 < 0.);
        assert!(overlap.1.z > 0.999);
        assert!(sweep_sphere(&world, root, Vec3::Z, Vec3::Z, 1.5).is_none());
        if let Ok(path) = std::env::var("WING_TERRAIN_COLLIDER") {
            use physxx::{PxDefaultFileInputData, PxTriangleMesh, PxTriangleMeshGeometry, PxMeshScale};
            let path = std::path::Path::new(&path);
            let data: serde_json::Value = serde_json::from_reader(std::fs::File::open(path).unwrap()).unwrap();
            let meshes: Vec<(glam::Mat4, String)> = serde_json::from_value(data["concave"].clone()).unwrap();
            let map_root = Entity::new().spawn(&mut world);
            let map_actor = PxRigidStaticRef::new(physics.physics, &ground_pose);
            let mut first = None;
            for (transform, url) in meshes {
                let input = PxDefaultFileInputData::new(&path.parent().unwrap().join(url));
                let mesh = PxTriangleMesh::new(physics.physics, &input);
                let (scale, rotation, translation) = transform.to_scale_rotation_translation();
                let geometry = PxTriangleMeshGeometry::new(&mesh, Some(PxMeshScale::from_scale(scale)), None);
                let shape = PxShape::new(physics.physics, &geometry, &[&material], Some(true), None);
                shape.set_local_pose(&PxTransform::new(scale * translation, rotation));
                map_actor.attach_shape(&shape);
                if first.is_none() { first = Some(shape); }
            }
            Entity::new().with(ambient_core::hierarchy::parent(), map_root)
                .with(crate::physx::physics_shape(), first.unwrap()).spawn(&mut world);
            let hit = sweep_sphere(&world, map_root,
                Vec3::new(-1690.5566, -1172.9508, 1200.), -Vec3::Z * 2500., 1.5);
            eprintln!("Wing Rivals actual terrain descent: {hit:?}");
            let (distance, normal) = hit.expect("actual cooked terrain must stop the test descent");
            assert!(distance > 0. && distance < 1200.);
            assert!(normal.z > 0.9);
            let overlapping = Vec3::new(-1690.5566, -1172.9508, 1200. - distance - 0.2);
            let overlap = sweep_sphere(&world, map_root, overlapping, -Vec3::Z, 1.5);
            eprintln!("Wing Rivals actual terrain initial overlap: {overlap:?}");
            assert!(overlap.is_some());
            assert!(sweep_sphere(&world, map_root, overlapping, Vec3::Z, 1.5).is_none());
        }
        let unrelated = Entity::new().spawn(&mut world);
        assert!(sweep_sphere(&world, unrelated, Vec3::Z * 2., -Vec3::Z * 3.75, 1.5).is_none());
    }
}
