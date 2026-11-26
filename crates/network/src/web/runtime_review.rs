//! Local, opt-in runtime review. Never replicated; ordinary clients keep frame dropping enabled.
use ambient_sys::time::Instant;
use std::cell::RefCell;
struct Review {
    dropping: bool,
    epoch: u64,
    skipped: u64,
    diffs: u64,
    last_diff: Option<Instant>,
    connected: bool,
}
thread_local! { static REVIEW: RefCell<Option<Review>> = const { RefCell::new(None) }; }
pub fn enable() {
    REVIEW.with(|s| {
        *s.borrow_mut() = Some(Review {
            dropping: true,
            epoch: 0,
            skipped: 0,
            diffs: 0,
            last_diff: None,
            connected: false,
        })
    });
}
pub fn policy() -> (bool, u64) {
    REVIEW.with(|s| {
        s.borrow()
            .as_ref()
            .map(|r| (r.dropping, r.epoch))
            .unwrap_or((true, 0))
    })
}
pub fn set_policy(enabled: bool) -> bool {
    REVIEW.with(|s| {
        let mut s = s.borrow_mut();
        let Some(r) = s.as_mut() else {
            return false;
        };
        r.dropping = enabled;
        r.epoch += 1;
        true
    })
}
pub fn skipped() -> u64 {
    REVIEW.with(|s| s.borrow().as_ref().map(|r| r.skipped).unwrap_or(0))
}
pub fn record_skip() {
    REVIEW.with(|s| {
        if let Some(r) = s.borrow_mut().as_mut() {
            r.skipped += 1;
        }
    });
}
pub fn connected(value: bool) {
    REVIEW.with(|s| {
        if let Some(r) = s.borrow_mut().as_mut() {
            r.connected = value;
        }
    });
}
pub fn diff() {
    REVIEW.with(|s| {
        if let Some(r) = s.borrow_mut().as_mut() {
            r.diffs += 1;
            r.last_diff = Some(Instant::now());
        }
    });
}
/// Boundary-only allocation: policy, epoch, skips, received diffs, last diff age ms, connected.
pub fn health() -> Vec<f64> {
    REVIEW.with(|s| {
        s.borrow()
            .as_ref()
            .map(|r| {
                vec![
                    r.dropping as u8 as f64,
                    r.epoch as f64,
                    r.skipped as f64,
                    r.diffs as f64,
                    r.last_diff
                        .map(|t| t.elapsed().as_secs_f64() * 1000.)
                        .unwrap_or(-1.),
                    r.connected as u8 as f64,
                ]
            })
            .unwrap_or_default()
    })
}
