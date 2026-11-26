use ambient_ecs::{components, Entity, FnSystem, Resource, SystemGroup, World};
use ambient_sys::time::Instant;
use std::time::Duration;
#[path = "async_ecs_budget.rs"]
mod budget;

components!("ecs", {
    @[Resource]
    async_run: AsyncRun,
});

pub type AsyncEcsAction = Box<dyn FnOnce(&mut World) + Sync + Send>;

#[derive(Clone)]
#[allow(clippy::type_complexity)]
pub struct AsyncRun(
    flume::Sender<AsyncEcsAction>,
    Option<flume::Receiver<AsyncEcsAction>>,
    Duration,
    usize,
);
impl AsyncRun {
    fn new() -> Self {
        let (tx, rx) = flume::unbounded();
        Self(tx, Some(rx), Duration::from_millis(50), usize::MAX)
    }
    /// A cooperative limit between actions. One synchronous action can exceed it.
    /// Set only on the world's owning AsyncRun resource, before running its systems.
    pub fn set_frame_budget(&mut self, duration: Duration, max_actions: usize) {
        assert!(
            !duration.is_zero() && max_actions > 0,
            "Async ECS budget must permit progress"
        );
        self.2 = duration;
        self.3 = max_actions;
    }
    pub fn run<F: FnOnce(&mut World) + Sync + Send + 'static>(&self, action: F) {
        self.0.send(Box::new(action)).ok();
    }
}
impl std::fmt::Debug for AsyncRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("AsyncRun").finish()
    }
}

pub fn async_ecs_resources() -> Entity {
    Entity::new().with(async_run(), AsyncRun::new())
}

pub fn async_ecs_systems() -> SystemGroup {
    SystemGroup::new(
        "async_ecs_systems",
        vec![Box::new(FnSystem::new(move |world, _| {
            let start = Instant::now();
            let resource = world.resource_mut(async_run());
            let budget = resource.2;
            let max_actions = resource.3;
            let rx = resource.1.take().unwrap();
            budget::drain_budgeted(
                rx.try_iter(),
                budget,
                max_actions,
                || Instant::now().duration_since(start),
                |action| action(world),
            );
            let remaining = rx.len();
            if remaining > 0 {
                if budget == Duration::from_millis(50) && max_actions == usize::MAX {
                    tracing::warn!("async ecs timeout. Remaining actions: {remaining}");
                } else {
                    tracing::debug!("async ecs budget reached. Remaining actions: {remaining}");
                }
            }
            world.resource_mut(async_run()).1 = Some(rx);

            let dur = Instant::now().duration_since(start).as_millis();
            if dur > 100 {
                tracing::warn!("Async run ran for {dur}ms");
            }
        }))],
    )
}
