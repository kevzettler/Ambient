// Freeze reporting evidence at sample completion so bounded live history can roll over.
// This is a control-plane copy, never called by the per-frame snapshot publisher.
export function freezeSourceDiagnostics<T extends { atEpochMs: number; uiCpuProfile: number[] }, P extends object>(
    observations: readonly T[], replay: P, endEpochMs: number, seconds: number) {
    if (!Number.isFinite(endEpochMs) || !Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid diagnostic interval');
    return {
        sourceWorkHistory: observations.filter(row => row.atEpochMs >= endEpochMs - (seconds + 1) * 1000 && row.atEpochMs <= endEpochMs + 1000)
            .map(row => ({ ...row, uiCpuProfile: row.uiCpuProfile.slice() })),
        poseReplay: { ...replay },
    };
}
