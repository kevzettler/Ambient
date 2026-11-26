import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { CommandQueue } = await import(await moduleURL(new URL('./command-queue.ts', import.meta.url)));
test('bounded lifecycle commands preserve order across wraparound and per-frame limits', () => {
    const queue = new CommandQueue(8), applied = [];
    for (let round = 0; round < 1000; round++) {
        for (let i = 0; i < 8; i++) queue.enqueue(round * 8 + i);
        assert.throws(() => queue.enqueue(999), /capacity exceeded/);
        assert.equal(queue.drain(x => applied.push(x), () => 0), 4);
        assert.equal(queue.length, 4);
        assert.equal(queue.drain(x => applied.push(x), () => 0), 4);
        assert.equal(queue.length, 0);
    }
    assert.deepEqual(applied, Array.from({ length: 8000 }, (_, i) => i));
});
test('elapsed budget defers work but cannot interrupt an oversized command', () => {
    const queue = new CommandQueue(4); for (const cost of [1, 8, 1]) queue.enqueue(cost);
    let time = 0;
    assert.equal(queue.drain(cost => { time += cost; }, () => time, 2, 4), 2);
    assert.equal(time, 9); assert.equal(queue.length, 1);
    assert.equal(queue.drain(cost => { time += cost; }, () => time, 2, 4), 1);
    assert.equal(queue.length, 0);
});
