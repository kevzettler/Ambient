//! Fixed cumulative CPU statistics for opt-in source UI diagnostics.
//! Six renderer phases and full call duration, each with sum/max/nine buckets.
pub const PHASES: usize = 7;
pub const STRIDE: usize = 11;
pub const FLOATS: usize = 1 + PHASES * STRIDE;
pub const LIMITS: [f64; 8] = [0.25, 0.5, 1., 2., 4., 8., 16., 32.];
#[derive(Debug, Clone)]
pub struct UiCpuProfile {
    pub values: [f64; FLOATS],
}
impl Default for UiCpuProfile {
    fn default() -> Self {
        Self {
            values: [0.; FLOATS],
        }
    }
}
impl UiCpuProfile {
    pub fn record(&mut self, phases: [f64; 6], total: f64) {
        if !total.is_finite() || total < 0. || phases.iter().any(|x| !x.is_finite() || *x < 0.) {
            return;
        }
        self.values[0] += 1.;
        for (phase, ms) in phases.into_iter().chain(std::iter::once(total)).enumerate() {
            let offset = 1 + phase * STRIDE;
            self.values[offset] += ms;
            self.values[offset + 1] = self.values[offset + 1].max(ms);
            let bucket = LIMITS.iter().position(|limit| ms <= *limit).unwrap_or(8);
            self.values[offset + 2 + bucket] += 1.;
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn boundaries_and_tail_account_for_every_record_in_every_phase() {
        let mut p = UiCpuProfile::default();
        for ms in [0., 0.25, 0.5, 1., 2., 4., 8., 16., 32., 100.] {
            p.record([ms; 6], ms);
        }
        assert_eq!(p.values[0], 10.);
        for phase in 0..PHASES {
            let o = 1 + phase * STRIDE;
            assert_eq!(p.values[o + 1], 100.);
            assert_eq!(
                &p.values[o + 2..o + 11],
                &[2., 1., 1., 1., 1., 1., 1., 1., 1.]
            );
        }
    }
    #[test]
    fn cumulative_differences_preserve_an_interval_after_renderer_recreation() {
        let mut p = UiCpuProfile::default();
        p.record([40.; 6], 250.);
        let before = p.clone();
        for _ in 0..100 {
            p.record([0.5; 6], 3.);
        }
        assert_eq!(p.values[0] - before.values[0], 100.);
        for phase in 0..6 {
            let o = 1 + phase * STRIDE;
            assert_eq!(p.values[o] - before.values[o], 50.);
            assert_eq!(p.values[o + 3] - before.values[o + 3], 100.);
        }
        assert_eq!(
            p.values[1 + 6 * STRIDE] - before.values[1 + 6 * STRIDE],
            300.
        );
        assert_eq!(p.values[2], 40.); // Lifetime max is deliberately not an interval maximum.
    }
    #[test]
    fn invalid_values_cannot_partially_mutate_statistics() {
        let mut p = UiCpuProfile::default();
        p.record([1.; 6], 6.);
        let before = p.values;
        p.record([f64::NAN; 6], 6.);
        p.record([1.; 6], -1.);
        p.record([1.; 6], f64::INFINITY);
        assert_eq!(p.values, before);
    }
}
