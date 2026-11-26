import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { captureSupportsSuppression, consumerMatchesScene } = await import(await moduleURL(new URL('./source-readiness.ts', import.meta.url)));
const { SOURCE_FLOATS, SOURCE_HEADER, SOURCE_ROOTS, SOURCE_CAMERA_SLOT } = await import(await moduleURL(new URL('./shared-mirror.ts', import.meta.url)));
test('capacity omissions, missing camera, empty capture and stale descriptors prevent source suppression', () => {
    const packet = new Float64Array(SOURCE_FLOATS); packet[1] = 100; packet[2] = 4; packet[4] = SOURCE_ROOTS;
    packet[SOURCE_HEADER + SOURCE_CAMERA_SLOT * 10 + 9] = 1;
    assert.equal(captureSupportsSuppression(packet, 4), true);
    assert.equal(captureSupportsSuppression(packet, 3), false);
    for (const [offset, bad] of [[1, 0], [3, 1], [4, 0], [4, SOURCE_ROOTS + 1], [SOURCE_HEADER + SOURCE_CAMERA_SLOT * 10 + 9, 0]]) {
        const old = packet[offset]; packet[offset] = bad;
        assert.equal(captureSupportsSuppression(packet, 4), false); packet[offset] = old;
    }
});
test('old consumer heartbeats cannot validate a newer lifecycle or pending descriptor revision', () => {
    assert.equal(consumerMatchesScene(8, 8, 8, 4, 4), true);
    assert.equal(consumerMatchesScene(7, 8, 8, 4, 4), false);
    assert.equal(consumerMatchesScene(8, 8, 7, 4, 4), false);
    assert.equal(consumerMatchesScene(8, 8, 8, 5, 4), false);
});
