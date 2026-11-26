// Explicit backing dimensions make topology comparisons independent of browser chrome.
export function readRenderSize(params: URLSearchParams): { width: number; height: number } | undefined {
    if (!params.has("renderWidth") && !params.has("renderHeight")) return undefined;
    const width = Number(params.get("renderWidth")), height = Number(params.get("renderHeight"));
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096)
        throw new Error("renderWidth/renderHeight must both be integers from 1 to 4096");
    return { width, height };
}
