// Opt-in diagnostics for wgpu 0.16's browser backend. Uses current pass timestampWrites,
// not its obsolete encoder.writeTimestamp binding. No patches are installed by default.
export const GPU_SAMPLE_CAPACITY = 256;
export const GPU_SAMPLE_FIELDS = 7; // encoded epoch ms, completed epoch ms, encoder span including markers, marker sum, completion latency, marker passes, partial coverage
export const GPU_HEADER_FLOATS = 11;
export const GPU_TIMING_FLOATS = GPU_HEADER_FLOATS + 1 + GPU_SAMPLE_CAPACITY * GPU_SAMPLE_FIELDS;
const MARKER_PASSES = 2, SAMPLE_EVERY = 30, POOL_SIZE = 3;
// WebGPU types are deliberately isolated here: this project predates DOM WebGPU typings.
type Native = any;
interface Slot {
    query: Native; resolve: Native; readback: Native; busy: boolean; passes: number;
    encodedAt: number; submittedAt: number; epoch: number; partial: boolean; encoders: number; ended: number;
}
export function installGpuTiming(env: Native, status: (message: string) => void,
    clock: () => number = () => performance.now(), epochNow: () => number = () => performance.timeOrigin + performance.now()) {
    const header = new Float64Array(GPU_HEADER_FLOATS), samples = new Float64Array(GPU_SAMPLE_CAPACITY * GPU_SAMPLE_FIELDS);
    const slots: Slot[] = [], pending = new WeakMap<object, Slot>();
    let head = 0, count = 0, epoch = 0, frame = 0, inside = false, selected = false, current: Slot | undefined;
    let encoders = 0, disposed = false, disabled = false, deviceSeen: Native, markerPipeline: Native, markerBinding: Native, markerBuffer: Native;
    header[0] = 1;
    const adapterProto = env.GPUAdapter?.prototype, deviceProto = env.GPUDevice?.prototype, queueProto = env.GPUQueue?.prototype;
    const originalRequest = adapterProto?.requestDevice, originalCreate = deviceProto?.createCommandEncoder, originalSubmit = queueProto?.submit;
    const supported = !!(originalRequest && originalCreate && originalSubmit && env.GPUBufferUsage && env.GPUMapMode);
    const reportError = (message: string) => { header[7]++; status(message); };
    const release = (slot: Slot) => {
        try { slot.readback.unmap(); } catch (error) { if (!disposed) reportError(`GPU unmap failed: ${String(error)}`); }
        finally { slot.busy = false; }
    };
    function consume(slot: Slot) {
        try {
            if (disposed || slot.epoch !== epoch) return;
            const words = new BigUint64Array(slot.readback.getMappedRange(0, slot.passes * 16));
            let minimum = words[0], maximum = words[1], sum = 0n;
            for (let pass = 0; pass < slot.passes; pass++) {
                const start = words[pass * 2], end = words[pass * 2 + 1];
                if (end < start) { reportError(`GPU timestamp reversal at pass ${pass}: ${start} -> ${end}; ended ${slot.ended}/${slot.passes}; sample discarded`); return; }
                if (start < minimum) minimum = start;
                if (end > maximum) maximum = end;
                sum += end - start;
            }
            const span = Number(maximum - minimum) / 1e6, passSum = Number(sum) / 1e6;
            const latency = clock() - slot.submittedAt;
            if (!Number.isFinite(span) || span > 60000 || latency < 0) { reportError("Unexpected GPU timestamp; sample discarded"); return; }
            const index = (head + count) % GPU_SAMPLE_CAPACITY * GPU_SAMPLE_FIELDS;
            samples[index] = slot.encodedAt; samples[index + 1] = epochNow(); samples[index + 2] = span;
            samples[index + 3] = passSum; samples[index + 4] = latency; samples[index + 5] = slot.passes;
            samples[index + 6] = slot.partial || slot.encoders !== 1 ? 1 : 0;
            if (count === GPU_SAMPLE_CAPACITY) head = (head + 1) % GPU_SAMPLE_CAPACITY; else count++;
            header[2]++; header[3] = span; header[4] = Math.max(header[4], span);
            header[5] = latency; header[6] = Math.max(header[6], latency);
        } catch (error) { reportError(`GPU readback failed: ${String(error)}`); }
        finally { release(slot); }
    }
    function request(this: Native, descriptor: Native = {}) {
        if (!this.features.has("timestamp-query")) {
            status("GPU timestamp-query unavailable; rendering continues without timing");
            return originalRequest.call(this, descriptor);
        }
        const features = Array.from(descriptor.requiredFeatures ?? []);
        if (!features.includes("timestamp-query")) features.push("timestamp-query");
        return originalRequest.call(this, { ...descriptor, requiredFeatures: features }).then((device: Native) => {
            if (disposed) return device;
            if (deviceSeen && deviceSeen !== device) { reportError("GPU timing supports one device per render realm"); return device; }
            deviceSeen = device;
            device.addEventListener?.("uncapturederror", (event: Native) => {
                disabled = true; reportError(`GPU validation failed; timing disabled: ${event.error?.message ?? String(event.error)}`);
            });
            try {
                // Real dispatches avoid relying on timestamps from empty/merged engine passes.
                // This deliberately adds GPU work: opt-in measurements include both markers.
                markerBuffer = device.createBuffer({ size: 4, usage: env.GPUBufferUsage.STORAGE | env.GPUBufferUsage.COPY_DST });
                markerPipeline = device.createComputePipeline({ layout: "auto", compute: {
                    module: device.createShaderModule({ code: "@group(0) @binding(0) var<storage, read_write> marker: atomic<u32>; @compute @workgroup_size(1) fn main() { atomicAdd(&marker, 1u); }" }), entryPoint: "main",
                } });
                markerBinding = device.createBindGroup({ layout: markerPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: markerBuffer } }] });
                for (let i = 0; i < POOL_SIZE; i++) slots.push({
                    query: device.createQuerySet({ type: "timestamp", count: MARKER_PASSES * 2 }),
                    resolve: device.createBuffer({ size: MARKER_PASSES * 16, usage: env.GPUBufferUsage.QUERY_RESOLVE | env.GPUBufferUsage.COPY_SRC }),
                    readback: device.createBuffer({ size: MARKER_PASSES * 16, usage: env.GPUBufferUsage.MAP_READ | env.GPUBufferUsage.COPY_DST }),
                    busy: false, passes: 0, encodedAt: 0, submittedAt: 0, epoch: 0, partial: false, encoders: 0, ended: 0,
                });
                header[1] = 1;
                status("GPU timing active: one selected encoder every 30 frames, including two real compute markers; asynchronous three-slot readback");
            } catch (error) { reportError(`GPU timing initialization failed: ${String(error)}`); }
            return device;
        });
    }
    function create(this: Native, descriptor?: Native) {
        const encoder = originalCreate.call(this, descriptor);
        if (!inside) return encoder;
        encoders++;
        if (!selected || current || disabled || this !== deviceSeen || header[1] !== 1) return encoder;
        let slot: Slot | undefined;
        for (let i = 0; i < slots.length; i++) if (!slots[i].busy) { slot = slots[i]; break; }
        if (!slot) { header[8]++; return encoder; }
        const captured = slot;
        captured.busy = true; captured.passes = 0; captured.ended = 0; captured.partial = false; captured.epoch = epoch;
        captured.encodedAt = epochNow();
        const renderPass = encoder.beginRenderPass, computePass = encoder.beginComputePass, finish = encoder.finish;
        const marker = () => {
            const offset = captured.passes++ * 2;
            const pass = computePass.call(encoder, { label: "Ambient timing marker", timestampWrites: {
                querySet: captured.query, beginningOfPassWriteIndex: offset, endOfPassWriteIndex: offset + 1,
            } });
            pass.setPipeline(markerPipeline); pass.setBindGroup(0, markerBinding); pass.dispatchWorkgroups(1);
            pass.end(); captured.ended++;
        };
        const begin = (receiver: Native, original: Native, descriptor: Native) => {
            if (!current) { current = captured; marker(); }
            return original.call(receiver, descriptor);
        };
        encoder.beginRenderPass = function(pass: Native) { return begin(this, renderPass, pass); };
        encoder.beginComputePass = function(pass?: Native) { return begin(this, computePass, pass); };
        encoder.finish = function(options?: Native) {
            if (captured.passes) {
                marker();
                this.resolveQuerySet(captured.query, 0, captured.passes * 2, captured.resolve, 0);
                this.copyBufferToBuffer(captured.resolve, 0, captured.readback, 0, captured.passes * 16);
            }
            const buffer = finish.call(this, options);
            if (captured.passes) pending.set(buffer, captured); else captured.busy = false;
            return buffer;
        };
        return encoder;
    }
    function submit(this: Native, buffers: Native) {
        const result = originalSubmit.call(this, buffers);
        // wgpu 0.16 submits a js_sys::Array. Do not consume arbitrary iterables twice.
        if (Array.isArray(buffers)) for (let i = 0; i < buffers.length; i++) {
            const slot = pending.get(buffers[i]);
            if (!slot) continue;
            pending.delete(buffers[i]); slot.submittedAt = clock();
            slot.readback.mapAsync(env.GPUMapMode.READ, 0, slot.passes * 16).then(() => consume(slot), (error: unknown) => {
                if (!disposed && slot.epoch === epoch) reportError(`GPU mapping failed: ${String(error)}`);
                release(slot);
            });
        }
        return result;
    }
    if (supported) {
        adapterProto.requestDevice = request; deviceProto.createCommandEncoder = create; queueProto.submit = submit;
        status("GPU timing requested; waiting for device capability negotiation");
    } else status("GPU timing unavailable: browser constructor hooks are not exposed");
    return {
        beginFrame() { frame++; inside = true; selected = frame % SAMPLE_EVERY === 0; current = undefined; encoders = 0; },
        endFrame() { if (current) current.encoders = encoders; inside = false; },
        reset() { epoch++; frame = 0; head = count = 0; for (let i = 2; i < 9; i++) header[i] = 0; header[9] = epoch; },
        writeTo(packet: Float64Array, offset: number) {
            header[10] = 0;
            for (let i = 0; i < slots.length; i++) if (slots[i].busy) header[10]++;
            for (let i = 0; i < GPU_HEADER_FLOATS; i++) packet[offset + i] = header[i];
            packet[offset + GPU_HEADER_FLOATS] = count;
            for (let i = 0; i < count; i++) for (let field = 0; field < GPU_SAMPLE_FIELDS; field++)
                packet[offset + GPU_HEADER_FLOATS + 1 + i * GPU_SAMPLE_FIELDS + field] = samples[((head + i) % GPU_SAMPLE_CAPACITY) * GPU_SAMPLE_FIELDS + field];
        },
        dispose() {
            disposed = true;
            if (supported) {
                if (adapterProto.requestDevice === request) adapterProto.requestDevice = originalRequest;
                if (deviceProto.createCommandEncoder === create) deviceProto.createCommandEncoder = originalCreate;
                if (queueProto.submit === submit) queueProto.submit = originalSubmit;
            }
            markerBuffer?.destroy();
            for (const slot of slots) { slot.query.destroy(); slot.resolve.destroy(); slot.readback.destroy(); }
        },
    };
}
