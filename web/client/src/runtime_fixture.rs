//! Shared content definition only; renderer ownership and frame loops remain separate.
use ambient_core::{
    camera::active_camera,
    main_scene,
    transform::{rotation, scale, translation},
};
use ambient_ecs::{EntityId, World};
use ambient_element::ElementComponentExt;
use ambient_primitives::Cube;
use ambient_renderer::color;
use glam::{vec3, vec4, Quat, Vec3};
pub fn scaffold(world: &mut World) -> (EntityId, EntityId, EntityId, EntityId) {
    // Use Ambient's declarative primitives, normal asset cache and GPU mesh pipeline.
    let marker = Cube
        .el()
        .with(color(), vec4(1.0, 0.55, 0.1, 1.0))
        .with(scale(), Vec3::ONE * 0.22)
        .with(translation(), vec3(-4.0, 0.0, 2.0))
        .with(rotation(), Quat::IDENTITY)
        .spawn_static(world);
    let camera = ambient_cameras::LookatCamera {
        eye: vec3(7.0, -10.0, 8.0),
        lookat: vec3(0.0, 2.0, 0.5),
        up: Vec3::Z,
    }
    .el()
    .with(main_scene(), ())
    .with(active_camera(), 0.0)
    .spawn_static(world);

    use ambient_ui_native::{background_color, height, width, Rectangle};
    ambient_cameras::UICamera
        .el()
        .with(active_camera(), 0.)
        .spawn_static(world);
    let bar = |world: &mut World, y: f32, tint: glam::Vec4| {
        Rectangle
            .el()
            .with(width(), 480.)
            .with(height(), 28.)
            .with(background_color(), tint)
            .with(translation(), vec3(24., y, -0.02))
            .spawn_static(world)
    };
    bar(world, 24., vec4(0.06, 0.08, 0.12, 1.));
    bar(world, 64., vec4(0.06, 0.08, 0.12, 1.));
    let health_bar = bar(world, 24., vec4(0.15, 0.9, 0.35, 1.));
    let energy_bar = bar(world, 64., vec4(0.15, 0.55, 1., 1.));
    // Fill bars are nearer the UI camera than their backing rectangles.
    world
        .set(health_bar, translation(), vec3(24., 24., -0.03))
        .unwrap();
    world
        .set(energy_bar, translation(), vec3(24., 64., -0.03))
        .unwrap();
    (marker, camera, health_bar, energy_bar)
}
pub fn pose(slot: usize, count: usize, seconds: f64) -> (Vec3, Quat) {
    let phase = seconds * 0.7 + slot as f64;
    let columns = (count as f64).sqrt().ceil().max(1.) as usize;
    let spacing = if count > 64 { 0.8 } else { 1.1 };
    (
        vec3(
            if count <= 16 {
                (slot % 4) as f32 * 2. - 3.
            } else {
                ((slot % columns) as f32 - (columns - 1) as f32 * 0.5) * spacing
            } + phase.sin() as f32 * 0.35,
            if count <= 16 {
                (slot / 4) as f32 * 2.
            } else {
                2. + ((slot / columns) as f32 - (columns - 1) as f32 * 0.5) * spacing
            },
            0.5,
        ),
        Quat::from_rotation_z((phase % std::f64::consts::TAU) as f32) * Quat::from_rotation_x(0.2),
    )
}
pub fn tint(slot: usize) -> glam::Vec4 {
    [
        vec4(0.2, 0.8, 1., 1.),
        vec4(1., 0.3, 0.3, 1.),
        vec4(0.3, 1., 0.4, 1.),
    ][slot % 3]
}
