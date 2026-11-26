import { SOURCE_FLOATS, SOURCE_HEADER, SOURCE_ROOTS, SOURCE_CAMERA_SLOT } from "./shared-mirror";
export function captureSupportsSuppression(packet: Float64Array, descriptorRevision: number): boolean {
    return packet.length === SOURCE_FLOATS && packet[1] > 0 && packet[2] === descriptorRevision
        && packet[3] === 0 && packet[4] > 0 && packet[4] <= SOURCE_ROOTS && packet[SOURCE_HEADER + SOURCE_CAMERA_SLOT * 10 + 9] === 1;
}
export function consumerMatchesScene(consumerRevision: number, lifecycleRevision: number,
    acknowledgedRevision: number, sourceDescriptorRevision: number, descriptorRevision: number): boolean {
    return consumerRevision === lifecycleRevision && acknowledgedRevision === lifecycleRevision
        && sourceDescriptorRevision === descriptorRevision;
}
