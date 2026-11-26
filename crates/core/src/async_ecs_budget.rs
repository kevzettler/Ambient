use std::time::Duration;

// Cooperative: a single action is indivisible. Keep this helper allocation-free.
pub(super) fn drain_budgeted<T>(
    actions: impl Iterator<Item = T>,
    duration: Duration,
    max_actions: usize,
    mut elapsed: impl FnMut() -> Duration,
    mut apply: impl FnMut(T),
) -> usize {
    assert!(!duration.is_zero() && max_actions > 0);
    let mut count = 0;
    for action in actions {
        apply(action);
        count += 1;
        if count >= max_actions || elapsed() >= duration {
            break;
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn action_cap_preserves_order_and_pending_work_across_frames() {
        let mut pending = 0..5;
        let mut done = Vec::new();
        for _ in 0..5 {
            assert_eq!(
                drain_budgeted(
                    &mut pending,
                    Duration::from_millis(2),
                    1,
                    || Duration::ZERO,
                    |x| done.push(x)
                ),
                1
            );
        }
        assert_eq!(done, vec![0, 1, 2, 3, 4]);
        assert_eq!(
            drain_budgeted(
                &mut pending,
                Duration::from_millis(2),
                1,
                || Duration::ZERO,
                |_| panic!("empty queue")
            ),
            0
        );
    }
    #[test]
    fn time_budget_stops_between_actions_but_cannot_preempt_one_large_action() {
        let clock = Cell::new(0);
        let mut pending = [1, 8, 1].into_iter();
        let mut done = Vec::new();
        assert_eq!(
            drain_budgeted(
                &mut pending,
                Duration::from_millis(2),
                10,
                || Duration::from_millis(clock.get()),
                |cost| {
                    clock.set(clock.get() + cost);
                    done.push(cost);
                }
            ),
            2
        );
        assert_eq!(clock.get(), 9); // Oversize synchronous work still overruns.
        assert_eq!(done, vec![1, 8]);
        assert_eq!(pending.next(), Some(1));
    }
    #[test]
    fn elapsed_budget_at_exact_boundary_defers_next_action() {
        let mut pending = 0..3;
        assert_eq!(
            drain_budgeted(
                &mut pending,
                Duration::from_millis(2),
                10,
                || Duration::from_millis(2),
                |_| {}
            ),
            1
        );
        assert_eq!(pending.next(), Some(1));
    }
}
