//! Fixed presentation capacity; keep protocol.ts in sync. Growth requires a new buffer set.
pub(crate) const MAX_ENTITIES: usize = 256;
pub(crate) const SNAPSHOT_FLOATS: usize = 3 + MAX_ENTITIES * 10;
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn worker_snapshot_floats() -> usize {
    SNAPSHOT_FLOATS
}
