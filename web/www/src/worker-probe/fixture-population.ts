// Fixture control path only; never invoked by steady-state snapshot publication.
export function populateFixture(count: number, capacity: number, has: (slot: number) => boolean,
    spawn: (slot: number) => void, despawn: (slot: number) => void): void {
    if (!Number.isInteger(count) || count < 0 || count > capacity) throw new Error("Invalid fixture population");
    for (let slot = capacity - 1; slot >= count; slot--) if (has(slot)) despawn(slot);
    // Preserve existing roots (including models); fill missing slots with cubes.
    for (let slot = 0; slot < count; slot++) if (!has(slot)) spawn(slot);
}
