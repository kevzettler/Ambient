// Standalone native tests for the exact browser review-state implementation.
extern crate self as ambient_sys;
pub mod time { pub use std::time::Instant; }
#[path = "../../../crates/network/src/web/runtime_review.rs"]
mod review;
#[test]
fn ordinary_clients_keep_safeguard_and_cannot_bypass_it() {
    assert_eq!(review::policy(), (true, 0));
    assert!(!review::set_policy(false));
    review::record_skip(); review::connected(true); review::diff();
    assert_eq!(review::policy(), (true, 0));
    assert!(review::health().is_empty());
    assert_eq!(review::skipped(), 0);
}
#[test]
fn opt_in_policy_epochs_and_health_preserve_cumulative_counters() {
    review::enable();
    assert_eq!(review::policy(), (true, 0));
    review::connected(true); review::diff(); review::record_skip();
    assert!(review::set_policy(false));
    assert_eq!(review::policy(), (false, 1));
    assert_eq!(review::skipped(), 1);
    let health=review::health();
    assert_eq!(&health[..4], &[0.,1.,1.,1.]);
    assert!(health[4]>=0.); assert_eq!(health[5],1.);
    assert!(review::set_policy(true));
    assert_eq!(review::policy(), (true,2));
    review::connected(false);
    assert_eq!(review::health()[5],0.);
    assert_eq!(review::skipped(),1);
}
