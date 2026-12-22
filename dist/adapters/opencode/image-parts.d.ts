import type { HostPart } from "./host-types.js";
export interface Attachment {
    mime: string;
    url: string;
    filename?: string;
}
export declare function isImageMime(mime: unknown): mime is string;
export declare function v2MediaAttachment(value: unknown): Attachment | undefined;
export declare function imageMimeForHostPart(part: HostPart): string | undefined;
//# sourceMappingURL=image-parts.d.ts.map