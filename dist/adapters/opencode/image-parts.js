// PolyForm Noncommercial License 1.0.0 — see LICENSE
export function isImageMime(mime) {
    return typeof mime === "string" && /^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mime);
}
export function v2MediaAttachment(value) {
    const mediaPart = value;
    const media = mediaPart?.media;
    const source = media?.source;
    const mime = source?.mediaType ?? media?.mediaType ?? media?.mime;
    if (!isImageMime(mime) || !source)
        return undefined;
    const name = mediaPart?.filename ?? mediaPart?.name ?? media?.info?.name ?? media?.info?.filename;
    const filename = typeof name === "string" ? name : undefined;
    if (source.type === "url" && typeof source.url === "string")
        return { mime, url: source.url, filename };
    if ((source.type === "base64" || source.type === "bytes") && typeof source.data === "string") {
        return { mime, url: `data:${mime};base64,${source.data}`, filename };
    }
    if (source.type === "bytes" && source.data instanceof Uint8Array) {
        return { mime, url: `data:${mime};base64,${Buffer.from(source.data).toString("base64")}`, filename };
    }
    return undefined;
}
export function imageMimeForHostPart(part) {
    const raw = part;
    const media = part.type === "v2-media" ? raw.ctxV2?.payload?.part?.media : undefined;
    const mime = part.type === "file" ? raw.mime : media?.source?.mediaType ?? media?.mediaType ?? media?.mime;
    return isImageMime(mime) ? mime : undefined;
}
//# sourceMappingURL=image-parts.js.map