import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { SourceRenderLease } = await import(await moduleURL(new URL('./source-render-lease.ts', import.meta.url)));
test('source rendering stays on until a ready worker heartbeat arrives', () => {
    const lease = new SourceRenderLease();
    assert.equal(lease.request(false, 100), false); assert.equal(lease.enabled, true);
    lease.heartbeat(200); assert.equal(lease.request(false, 201), true); assert.equal(lease.enabled, false);
});
test('lost heartbeat restores drawing at the timeout; fresh heartbeats retain suppression', () => {
    const lease = new SourceRenderLease();
    lease.heartbeat(0); lease.request(false, 1);
    assert.equal(lease.expire(2499), false); assert.equal(lease.enabled, false);
    lease.heartbeat(2000); assert.equal(lease.expire(4000), false);
    assert.equal(lease.expire(4500), true); assert.equal(lease.enabled, true);
    assert.equal(lease.request(false, 4501), false);
    assert.equal(lease.expire(5000), false);
});
test('manual restore always works even when the mirror has disappeared', () => {
    const lease = new SourceRenderLease(); lease.heartbeat(0); lease.request(false, 1);
    assert.equal(lease.request(true, 10000), true); assert.equal(lease.enabled, true);
});

test('resource changes invalidate previous readiness and immediately restore source drawing', () => {
    const lease = new SourceRenderLease(); lease.heartbeat(10); lease.request(false, 11);
    assert.equal(lease.invalidate(), true); assert.equal(lease.enabled, true);
    assert.equal(lease.request(false, 12), false);
    assert.equal(lease.invalidate(), false);
    lease.heartbeat(20); assert.equal(lease.request(false, 21), true);
});
