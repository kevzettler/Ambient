import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { readRenderSize } = await import(await moduleURL(new URL('./probe-size.ts', import.meta.url)));
test('explicit comparison size is paired, bounded and independent of CSS/device pixel ratio', () => {
    assert.equal(readRenderSize(new URLSearchParams()), undefined);
    assert.deepEqual(readRenderSize(new URLSearchParams('renderWidth=2000&renderHeight=878')), { width: 2000, height: 878 });
    for (const invalid of ['renderWidth=2000', 'renderHeight=878', 'renderWidth=no&renderHeight=no',
        'renderWidth=0&renderHeight=0', 'renderWidth=4097&renderHeight=878', 'renderWidth=1.5&renderHeight=878'])
        assert.throws(() => readRenderSize(new URLSearchParams(invalid)), /both be integers/);
});
