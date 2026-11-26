use crate::{wasm, Settings};
use ambient_cameras::UICamera;
use ambient_client_shared::{game_view::GameView, player};
use ambient_ecs::{Entity, SystemGroup};
use ambient_element::{element_component, Element, ElementComponentExt, Hooks};
use ambient_network::{server::RpcArgs, web::client::GameClientView};
use ambient_rpc::RpcRegistry;
use ambient_ui_native::cb;
use std::collections::HashMap;

#[element_component]
pub fn MainApp(_hooks: &mut Hooks, server_url: String, settings: Settings) -> Element {
    tracing::info!("Connecting to {server_url:?}");
    let mirror_enabled = settings.worker_mirror;
    let user_id = settings
        .user_id
        .unwrap_or_else(ambient_client_shared::util::random_username);

    GameClientView {
        url: server_url,
        server_certificate_hash: settings.server_certificate_hash,
        user_id: user_id.clone(),
        fail_on_version_mismatch: !settings.allow_version_mismatch,
        systems_and_resources: cb(|| {
            let mut resources = Entity::new();

            let bistream_handlers = HashMap::new();
            resources.set(
                ambient_network::client::bi_stream_handlers(),
                bistream_handlers,
            );

            let unistream_handlers = HashMap::new();
            resources.set(
                ambient_network::client::uni_stream_handlers(),
                unistream_handlers,
            );

            let dgram_handlers = HashMap::new();
            resources.set(ambient_network::client::datagram_handlers(), dgram_handlers);

            (systems(), resources)
        }),
        on_loaded: cb(move |client, game_state| {
            let world = &mut game_state.world;

            wasm::initialize(world).unwrap();

            UICamera.el().spawn_static(world);
            crate::runtime_stats::register_game(
                client.game_state.clone(),
                if game_state.renderer.shadows.is_some() {
                    game_state.renderer.config.shadow_cascades as i32
                } else {
                    0
                },
            );
            if mirror_enabled {
                crate::worker_mirror::install(game_state, user_id.clone());
            }

            Ok(Box::new(|| {
                tracing::debug!("Disconnecting client");
            }))
        }),
        create_rpc_registry: cb(create_server_rpc_registry),
        inner: GameView {
            show_debug: settings.debugger,
        }
        .el(),
    }
    .el()
}

/// Declares the systems to run in the network client world
fn systems() -> SystemGroup {
    SystemGroup::new(
        "client",
        vec![
            Box::new(ambient_prefab::systems()),
            // Box::new(ambient_decals::client_systems()),
            Box::new(ambient_primitives::systems()),
            Box::new(ambient_sky::systems()),
            Box::new(ambient_water::systems()),
            // Box::new(ambient_physics::client_systems()),
            // Box::new(ambient_gizmos::client_systems()),
            Box::new(wasm::systems()),
            Box::new(ambient_ecs::FnSystem::new(
                |world, _: &ambient_ecs::FrameEvent| {
                    crate::runtime_stats::observe_prediction(world);
                },
            )),
            Box::new(player::systems_final()),
        ],
    )
}

pub fn create_server_rpc_registry() -> RpcRegistry<RpcArgs> {
    let mut reg = RpcRegistry::new();
    ambient_network::rpc::register_server_rpcs(&mut reg);
    // ambient_debugger::register_server_rpcs(&mut reg);
    reg
}
