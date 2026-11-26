use std::sync::Arc;

use ambient_ecs::{generated::network::components::is_remote_entity, Entity};
use ambient_native_std::{
    asset_cache::{AssetCache, SyncAssetKeyExt},
    asset_url::ContentBaseUrlKey,
};
use anyhow::Context;
use bytes::Bytes;
use parking_lot::Mutex;
use tokio::io::AsyncReadExt;
use tracing::{debug_span, Instrument};

use crate::{
    bytes_ext::BufExt,
    client::{
        bi_stream_handlers, datagram_handlers, uni_stream_handlers, PlatformRecvStream,
        PlatformSendStream,
    },
    client_game_state::ClientGameState,
    client_world::ClientWorld,
    diff_serialization::DiffSerializer,
    log_task_result,
    proto::*,
};

/// The client logic handler in a connected state
///
/// Entered after the client has sent a connect request and received a `ServerInfo` message from the server
#[derive(Debug)]
pub(crate) struct ConnectedClient {
    diff_serializer: DiffSerializer,
    pub main_package_name: String,
}

#[derive(Debug)]
pub(crate) enum ClientProtoState {
    Pending(String),
    Connected(ConnectedClient),
    Disconnected,
}

/// Holds the material world of the client.
pub type SharedClientGameState<T = ClientGameState> = Arc<Mutex<T>>;

impl ClientProtoState {
    pub fn process_disconnect(&mut self) {
        tracing::debug!("Disconnecting client: {self:#?}");

        *self = Self::Disconnected;
    }

    /// Processes an incoming control frame from the server.
    #[tracing::instrument(level = "debug")]
    pub fn process_push(
        &mut self,
        assets: &AssetCache,
        fail_on_version_mismatch: bool,
        frame: ServerPush,
    ) -> anyhow::Result<()> {
        match (frame, &self) {
            (ServerPush::ServerInfo(server_info), Self::Pending(_user_id)) => {
                let current_version = ambient_version().to_string();

                if server_info.version != current_version {
                    let msg = format!(
                        "Client version does not match server version.\n\nServer version: {}\nClient version: {}",
                        server_info.version,
                        current_version
                    );

                    if fail_on_version_mismatch {
                        anyhow::bail!(msg);
                    } else {
                        tracing::error!("{}", msg);
                    }
                }

                tracing::debug!(content_base_url=?server_info.content_base_url, "Inserting content base url");
                ContentBaseUrlKey.insert(assets, server_info.content_base_url.clone());

                *self = Self::Connected(ConnectedClient {
                    diff_serializer: Default::default(),
                    main_package_name: server_info.main_package_name,
                });

                Ok(())
            }
            (ServerPush::ServerInfo(_), _) => {
                tracing::warn!("Received server info while already connected");
                Ok(())
            }
            (ServerPush::Disconnect, _) => {
                self.process_disconnect();
                Ok(())
            }
        }
    }

    #[cfg(not(target_os = "unknown"))]
    pub fn process_client_stats<T: ClientWorld>(
        &mut self,
        state: &SharedClientGameState<T>,
        stats: crate::client::NetworkStats,
    ) {
        use crate::client::client_network_stats;

        let mut gs = state.lock();
        tracing::debug!(?stats, "Client network stats");
        gs.world_mut().add_resource(client_network_stats(), stats);
    }

    /// Returns `true` if the client state is [`Pending`].
    ///
    /// [`Pending`]: ClientProtoState::Pending
    #[must_use]
    pub(crate) fn is_pending(&self) -> bool {
        matches!(self, Self::Pending(..))
    }

    /// Returns `true` if the client state is [`Connected`].
    ///
    /// [`Connected`]: ClientProtoState::Connected
    #[must_use]
    #[allow(dead_code)]
    pub(crate) fn is_connected(&self) -> bool {
        matches!(self, Self::Connected(..))
    }
}

impl ConnectedClient {
    pub fn process_diff<T: ClientWorld>(
        &mut self,
        state: &SharedClientGameState<T>,
        diff: Bytes,
    ) -> anyhow::Result<()> {
        let diff = self.diff_serializer.deserialize(diff)?;
        let mut gs = state.lock();
        tracing::trace!(diff=?diff.len(), "Applying diff");
        diff.apply(gs.world_mut(), Entity::new().with(is_remote_entity(), ()));
        Ok(())
    }

    /// Processes an incoming datagram
    pub fn process_datagram<T: ClientWorld>(
        &mut self,
        state: &SharedClientGameState<T>,
        mut data: Bytes,
    ) -> anyhow::Result<()> {
        let id = data.try_get_u32()?;

        let mut gs = state.lock();
        let gs = &mut *gs;
        let assets = gs.assets().clone();
        let world = gs.world_mut();

        let (name, handler) = world
            .resource(datagram_handlers())
            .get(&id)
            .with_context(|| format!("No handler for datagram {id}"))?
            .clone();

        let _span = debug_span!("handle_uni", name, id).entered();
        handler(world, assets, data);

        Ok(())
    }

    /// Processes a server initiated unidirectional stream
    pub fn process_uni<T: ClientWorld>(
        &mut self,
        state: &SharedClientGameState<T>,
        mut recv: PlatformRecvStream,
    ) {
        let state = state.clone();

        let task = log_task_result(
            async move {
                let id = recv.read_u32().await?;

                // The handler is returned to avoid holding the lock while the handler is running
                let handler = {
                    let mut gs = state.lock();
                    let gs = &mut *gs;
                    let assets = gs.assets().clone();
                    let world = gs.world_mut();

                    let (name, handler) = world
                        .resource(uni_stream_handlers())
                        .get(&id)
                        .with_context(|| format!("No handler for unistream {id}"))?
                        .clone();

                    handler(world, assets, recv).instrument(tracing::debug_span!(
                        "handle_uni",
                        name,
                        id
                    ))
                };

                handler.await;

                Ok(())
            }
            .instrument(debug_span!("process_uni")),
        );

        let rt = ambient_sys::task::RuntimeHandle::current();
        #[cfg(target_os = "unknown")]
        rt.spawn_local(task);
        #[cfg(not(target_os = "unknown"))]
        rt.spawn(task);
    }

    /// Processes a server initiated bidirectional stream
    pub fn process_bi<T: ClientWorld>(
        &mut self,
        state: &SharedClientGameState<T>,
        send: PlatformSendStream,
        mut recv: PlatformRecvStream,
    ) {
        let state = state.clone();

        let task = log_task_result(async move {
            let id = recv.read_u32().await?;

            // The handler is returned to avoid holding the lock while the handler is running
            let handler = {
                let mut gs = state.lock();
                let gs = &mut *gs;
                let assets = gs.assets().clone();
                let world = gs.world_mut();

                let (name, handler) = world
                    .resource(bi_stream_handlers())
                    .get(&id)
                    .with_context(|| format!("No handler for bistream {id}"))?
                    .clone();

                handler(world, assets, send, recv).instrument(debug_span!("handle_bi", name, id))
            };

            handler.await;

            Ok(())
        })
        .instrument(debug_span!("process_bi"));

        let rt = ambient_sys::task::RuntimeHandle::current();
        #[cfg(target_os = "unknown")]
        rt.spawn_local(task);
        #[cfg(not(target_os = "unknown"))]
        rt.spawn(task);
    }
}

#[cfg(test)]
mod simulation_tests {
    use super::*;
    use crate::client_world::ClientSimulation;
    use ambient_core::transform::translation;
    use ambient_ecs::{EntityId, FnSystem, FrameEvent, SystemGroup, WorldChange, WorldDiff};
    use bytes::BufMut;

    #[tokio::test]
    async fn replicated_visibility_hides_before_loading_and_restores_without_replacing_entities() {
        use ambient_core::{hierarchy::parent, visibility::{is_visible, visible}};
        ambient_app::init_all_components();
        crate::init_all_components();
        let assets = AssetCache::new(ambient_sys::task::RuntimeHandle::current());
        ambient_core::RuntimeKey.insert(&assets, ambient_sys::task::RuntimeHandle::current());
        let (ctl_tx, _ctl_rx) = flume::unbounded();
        let resources = ambient_app::simulation_resources(assets.clone(), glam::uvec2(800,600), ctl_tx);
        let state = Arc::new(Mutex::new(ClientSimulation::new(assets, resources,
            SystemGroup::new("replicated-visibility", vec![]))));
        let root = EntityId::new();
        let child = EntityId::new();
        let mut codec = DiffSerializer::default();
        let mut connected = ConnectedClient { diff_serializer: Default::default(), main_package_name: "test".into() };
        let spawn = codec.serialize(&WorldDiff { changes: vec![
            WorldChange::Spawn(root, Entity::new().with(visible(), false)),
            WorldChange::Spawn(child, Entity::new().with(parent(), root)),
        ] }).unwrap();
        connected.process_diff(&state, spawn).unwrap();
        assert!(!is_visible(&state.lock().world, child).unwrap());
        for shown in [true, false, true] {
            let diff = codec.serialize(&WorldDiff { changes: vec![
                WorldChange::SetComponents(root, Entity::new().with(visible(), shown))
            ] }).unwrap();
            connected.process_diff(&state, diff).unwrap();
            assert_eq!(is_visible(&state.lock().world, child).unwrap(), shown);
        }
        let remove = codec.serialize(&WorldDiff { changes: vec![
            WorldChange::RemoveComponents(root, vec![visible().desc()])
        ] }).unwrap();
        connected.process_diff(&state, remove).unwrap();
        let state = state.lock();
        assert!(is_visible(&state.world, child).unwrap());
        assert!(state.world.exists(root) && state.world.exists(child));
        assert!(!state.world.has_component(child, ambient_core::main_scene()));
        assert!(state.world.resource_opt(ambient_core::gpu()).is_none());
        assert!(state.world.resource_opt(ambient_gpu_ecs::gpu_world()).is_none());
    }

    #[tokio::test]
    async fn replication_and_datagrams_advance_a_simulation_without_a_gpu_or_render_tick() {
        ambient_app::init_all_components();
        crate::init_all_components();
        let assets = AssetCache::new(ambient_sys::task::RuntimeHandle::current());
        ambient_core::RuntimeKey.insert(&assets, ambient_sys::task::RuntimeHandle::current());
        let (ctl_tx, _ctl_rx) = flume::unbounded();
        let resources =
            ambient_app::simulation_resources(assets.clone(), glam::uvec2(800, 600), ctl_tx);
        let id = EntityId::new();
        let mut handlers = crate::client::DatagramHandlers::new();
        handlers.insert(
            123,
            (
                "simulation-test",
                Arc::new(move |world, _, bytes| {
                    assert_eq!(bytes.as_ref(), &[9]);
                    world.set(id, translation(), glam::Vec3::splat(9.)).unwrap();
                }),
            ),
        );
        let state = Arc::new(Mutex::new(ClientSimulation::new(
            assets,
            resources.with(datagram_handlers(), handlers),
            SystemGroup::new(
                "simulation-test",
                vec![
                    Box::new(ambient_app::simulation_world_systems()),
                    Box::new(FnSystem::new(move |world, _: &FrameEvent| {
                        let position = world.get(id, translation()).unwrap();
                        world
                            .set(id, translation(), position + glam::Vec3::X)
                            .unwrap();
                    })),
                ],
            ),
        )));
        let mut server_codec = DiffSerializer::default();
        let mut connected = ConnectedClient {
            diff_serializer: Default::default(),
            main_package_name: "test".into(),
        };
        let diff = server_codec
            .serialize(&WorldDiff {
                changes: vec![WorldChange::Spawn(
                    id,
                    Entity::new().with(translation(), glam::Vec3::ZERO),
                )],
            })
            .unwrap();
        connected.process_diff(&state, diff).unwrap();
        state.lock().tick();
        assert_eq!(
            state.lock().world.get(id, translation()).unwrap(),
            glam::Vec3::X
        );
        let mut packet = bytes::BytesMut::new();
        packet.put_u32(123);
        packet.put_u8(9);
        connected.process_datagram(&state, packet.freeze()).unwrap();
        {
            use ambient_ecs::WorldEventsExt;
            // Focus processing must remain safe on a real mouse event without
            // any renderer/picking frame populating optional hit information.
            state.lock().world.resource_mut(ambient_ecs::world_events()).add_message(
                ambient_ecs::generated::messages::WindowMouseInput::new(true, 0_u32),
            );
        }
        state.lock().tick();
        let state = state.lock();
        assert_eq!(
            state.world.get(id, translation()).unwrap(),
            glam::vec3(10., 9., 9.)
        );
        assert!(state.world.has_component(id, is_remote_entity()));
        assert!(state.world.resource_opt(ambient_core::gpu()).is_none());
        assert!(state
            .world
            .resource_opt(ambient_gpu_ecs::gpu_world())
            .is_none());
    }
}
