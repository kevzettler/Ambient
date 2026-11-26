import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { installGpuTiming, GPU_TIMING_FLOATS, GPU_HEADER_FLOATS } = await import(await moduleURL(new URL('./gpu-timing.ts', import.meta.url)));
function harness({ supported = true, hold = false, reversed = false } = {}) {
    const mappings = [], descriptors = [], resources = [], requests = [];
    class Buffer {
        constructor(size) { this.data = new ArrayBuffer(size); resources.push(this); }
        mapAsync() { return hold ? new Promise((resolve, reject) => mappings.push({ resolve, reject })) : Promise.resolve(); }
        getMappedRange(offset, size) { return this.data.slice(offset, offset + size); }
        unmap() { this.unmapped = true; } destroy() { this.destroyed = true; }
    }
    class Encoder {
        beginRenderPass(descriptor) {
            descriptors.push(descriptor);
            if (descriptor.timestampWrites) {
                const { querySet, beginningOfPassWriteIndex: a, endOfPassWriteIndex: b } = descriptor.timestampWrites;
                querySet.words[a] = BigInt(1 + a * 2) * 1000000n;
                querySet.words[b] = BigInt(reversed ? 0 : 3 + a * 2) * 1000000n;
            }
            return { end() {}, setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {} };
        }
        beginComputePass(descriptor) { return this.beginRenderPass(descriptor); }
        resolveQuerySet(query, start, count, buffer) { new BigUint64Array(buffer.data).set(query.words.slice(start, start + count)); }
        copyBufferToBuffer(source, offset, target, dest, size) { new Uint8Array(target.data, dest, size).set(new Uint8Array(source.data, offset, size)); }
        finish() { return {}; }
    }
    class Queue { submit(buffers) { this.last = buffers; } }
    class Device {
        constructor() { this.queue = new Queue(); }
        createShaderModule() { return {}; }
        createComputePipeline() { return { getBindGroupLayout() { return {}; } }; }
        createBindGroup() { return {}; }
        createQuerySet({ count }) { const query = { words: new BigUint64Array(count), destroy() { this.destroyed = true; } }; resources.push(query); return query; }
        createBuffer({ size }) { return new Buffer(size); }
        createCommandEncoder() { return new Encoder(); }
    }
    class Adapter {
        features = new Set(supported ? ['timestamp-query'] : []);
        requestDevice(descriptor) { requests.push(descriptor); return Promise.resolve(new Device()); }
    }
    const env = { GPUAdapter: Adapter, GPUDevice: Device, GPUQueue: Queue, GPUBufferUsage: { QUERY_RESOLVE: 512, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1, STORAGE: 128 }, GPUMapMode: { READ: 1 } };
    const original = Adapter.prototype.requestDevice;
    let time = 10;
    const notices = [], timer = installGpuTiming(env, message => notices.push(message), () => time, () => 100000 + time);
    const packet = new Float64Array(GPU_TIMING_FLOATS);
    return { env, original, timer, packet, notices, requests, resources, mappings, descriptors,
        read: () => { timer.writeTo(packet, 0); return packet; }, tick: value => { time += value; },
        selectedFrame(device, passes = 2) {
            for (let i = 0; i < 29; i++) { timer.beginFrame(); timer.endFrame(); }
            timer.beginFrame(); const encoder = device.createCommandEncoder();
            for (let i = 0; i < passes; i++) encoder.beginRenderPass({ colorAttachments: [] }).end();
            const buffer = encoder.finish(); device.queue.submit([buffer]); timer.endFrame();
        } };
}
test('diagnostic negotiates optional feature, records pass span and restores native methods/resources', async () => {
    const h = harness(); const device = await new h.env.GPUAdapter().requestDevice({ requiredFeatures: ['other-feature'] });
    assert.deepEqual(h.requests[0].requiredFeatures, ['other-feature', 'timestamp-query']);
    h.timer.reset(); h.selectedFrame(device); h.tick(12); await Promise.resolve();
    const p = h.read(); assert.equal(p[0], 1); assert.equal(p[1], 1); assert.equal(p[2], 1);
    assert.equal(p[3], 6); assert.equal(p[5], 12); assert.equal(p[GPU_HEADER_FLOATS], 1);
    assert.equal(p[GPU_HEADER_FLOATS + 1 + 3], 4); // Sum of the two marker scopes; excludes actual engine passes.
    assert.equal(p[GPU_HEADER_FLOATS + 1 + 6], 0);
    h.timer.dispose(); assert.equal(h.env.GPUAdapter.prototype.requestDevice, h.original);
    assert.equal(h.resources.length, 10); assert.ok(h.resources.every(resource => resource.destroyed));
});
test('unsupported optional timestamps leave feature requirements and ordinary encoders unchanged', async () => {
    const h = harness({ supported: false }); const descriptor = { requiredFeatures: ['other-feature'] };
    const device = await new h.env.GPUAdapter().requestDevice(descriptor);
    h.timer.reset(); h.selectedFrame(device); await Promise.resolve();
    assert.equal(h.requests[0], descriptor); assert.equal(h.resources.length, 0);
    assert.equal(h.read()[1], 0); assert.ok(h.descriptors.every(d => !d.timestampWrites)); h.timer.dispose();
});
test('readback pool is bounded and old epoch completions cannot contaminate a new measurement', async () => {
    const h = harness({ hold: true }); const device = await new h.env.GPUAdapter().requestDevice({}); h.timer.reset();
    for (let i = 0; i < 4; i++) h.selectedFrame(device);
    assert.equal(h.mappings.length, 3); assert.equal(h.resources.length, 10); assert.equal(h.read()[8], 1);
    h.timer.reset(); for (const mapping of h.mappings) mapping.resolve(); await Promise.resolve();
    assert.equal(h.read()[2], 0); h.selectedFrame(device); assert.equal(h.mappings.length, 4);
    h.mappings[3].resolve(); await Promise.resolve(); assert.equal(h.read()[2], 1); h.timer.dispose();
});
test('timestamp reversals are discarded without failing the renderer', async () => {
    const h = harness({ reversed: true }); const device = await new h.env.GPUAdapter().requestDevice({});
    h.timer.reset(); h.selectedFrame(device); await Promise.resolve();
    assert.equal(h.read()[2], 0); assert.equal(h.read()[7], 1); h.timer.dispose();
});
test('empty copy encoders release their slot and additional encoders disclose partial coverage', async () => {
    const h = harness(); const device = await new h.env.GPUAdapter().requestDevice({}); h.timer.reset();
    for (let i = 0; i < 29; i++) { h.timer.beginFrame(); h.timer.endFrame(); }
    h.timer.beginFrame();
    const copy = device.createCommandEncoder().finish();
    const scene = device.createCommandEncoder(); scene.beginRenderPass({ colorAttachments: [] }).end();
    const buffer = scene.finish(); device.queue.submit([copy, buffer]); h.timer.endFrame();
    await Promise.resolve();
    const p = h.read(); assert.equal(p[2], 1); assert.equal(p[10], 0);
    assert.equal(p[GPU_HEADER_FLOATS + 1 + 5], 2);
    assert.equal(p[GPU_HEADER_FLOATS + 1 + 6], 1);
    assert.equal(h.descriptors.filter(d => d.timestampWrites).length, 2);
    h.timer.dispose();
});
