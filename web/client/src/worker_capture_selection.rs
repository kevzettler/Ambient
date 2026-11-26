//! Bounded, stable root selection. No heap storage; retained roots preserve their order.
pub(crate) struct RootSelection<T: Copy + Eq, const N: usize> {
    entries: [Option<T>; N],
    len: usize,
}
impl<T: Copy + Eq, const N: usize> RootSelection<T, N> {
    pub fn new() -> Self {
        Self {
            entries: [None; N],
            len: 0,
        }
    }
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn retain(&mut self, mut keep: impl FnMut(T) -> bool) {
        let mut write = 0;
        for read in 0..self.len {
            let value = self.entries[read].unwrap();
            if keep(value) {
                self.entries[write] = Some(value);
                write += 1;
            }
        }
        self.entries[write..].fill(None);
        self.len = write;
    }
    pub fn consider(&mut self, value: T) {
        if self.len < N && !self.entries[..self.len].contains(&Some(value)) {
            self.entries[self.len] = Some(value);
            self.len += 1;
        }
    }
    pub fn iter(&self) -> impl Iterator<Item = T> + '_ {
        self.entries[..self.len].iter().map(|value| value.unwrap())
    }
}
#[cfg(test)]
mod tests {
    use super::RootSelection;
    #[test]
    fn retains_order_and_fills_only_vacancies() {
        let mut selection = RootSelection::<u64, 3>::new();
        for id in [1, 2, 3, 4, 1] {
            selection.consider(id);
        }
        assert_eq!(selection.iter().collect::<Vec<_>>(), [1, 2, 3]);
        selection.retain(|id| id != 2);
        for id in [3, 4, 5] {
            selection.consider(id);
        }
        assert_eq!(selection.iter().collect::<Vec<_>>(), [1, 3, 4]);
    }
    #[test]
    fn repeated_churn_stays_bounded_and_clears_stale_entries() {
        let mut selection = RootSelection::<u64, 15>::new();
        for epoch in 0..100000 {
            selection.retain(|id| id % 2 == epoch % 2);
            for id in epoch..epoch + 30 {
                selection.consider(id);
            }
            assert_eq!(selection.len(), 15);
            for (index, id) in selection.iter().enumerate() {
                assert!(!selection.iter().take(index).any(|previous| previous == id));
            }
        }
        selection.retain(|_| false);
        assert_eq!(selection.len(), 0);
        assert_eq!(selection.iter().count(), 0);
        selection.consider(42);
        assert_eq!(selection.iter().next(), Some(42));
    }
    #[test]
    fn zero_capacity_rejects_every_candidate() {
        let mut selection = RootSelection::<u64, 0>::new();
        selection.consider(1);
        selection.retain(|_| true);
        assert_eq!(selection.len(), 0);
    }
    #[test]
    fn full_capture_capacity_preserves_order_and_reuses_only_vacancies() {
        let mut selection = RootSelection::<usize, 255>::new();
        for id in 0..1000 {
            selection.consider(id);
        }
        assert_eq!(selection.len(), 255);
        selection.retain(|id| id % 2 == 0);
        for id in 1000..2000 {
            selection.consider(id);
        }
        let values = selection.iter().collect::<Vec<_>>();
        assert_eq!(values.len(), 255);
        assert_eq!(&values[..128], &(0..255).step_by(2).collect::<Vec<_>>());
        assert_eq!(&values[128..], &(1000..1127).collect::<Vec<_>>());
    }
}
