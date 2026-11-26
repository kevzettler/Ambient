// Independent runtime policy: only the render realm may request an adapter/device.
// Main and CPU simulation install this before starting application code.
export function denyGpuRequests(navigator: any, actor: string, violation: (message: string) => void) {
    if (!navigator.gpu) return;
    navigator.gpu.requestAdapter = () => {
        const message = `GPU ownership violation in ${actor}: only render-worker may request an adapter`;
        violation(message); return Promise.reject(new Error(message));
    };
}
// Startup-only observer. No feature changes and no per-frame prototype wrappers.
export function observeRenderDevice(navigator: any, violation: (message: string) => void) {
    const state = { devices: 0 };
    let requested = false;
    if (!navigator.gpu) throw new Error('WebGPU unavailable');
    const requestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = (...args: any[]) => requestAdapter(...args).then((adapter: any) => {
        if (!adapter) return adapter;
        const requestDevice = adapter.requestDevice.bind(adapter);
        adapter.requestDevice = (...deviceArgs: any[]) => {
            if (requested) { const message = 'Runtime attempted a second GPU device'; violation(message); return Promise.reject(new Error(message)); }
            requested = true;
            return requestDevice(...deviceArgs).then((device: any) => {
                state.devices++;
                device.addEventListener?.('uncapturederror', (event: any) => violation(`GPU validation: ${event.error?.message ?? 'unknown error'}`));
                device.lost?.then((info: any) => violation(`GPU device lost: ${info.message ?? info.reason}`));
                return device;
            });
        };
        return adapter;
    });
    return state;
}
