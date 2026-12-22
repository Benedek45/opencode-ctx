// PolyForm Noncommercial License 1.0.0 — see LICENSE
export function imageDescriptionText(image) {
    return `[Image ${image.index} description] ${image.description}`;
}
export function withImageDescriptions(message, blockId, images) {
    const replacements = new Map(images.map(image => [image.index, imageDescriptionText(image)]));
    return {
        ...message,
        imageBlockId: blockId,
        parts: message.parts.map(part => part.type === "image" && replacements.has(part.index)
            ? { ...part, description: replacements.get(part.index) }
            : part),
    };
}
//# sourceMappingURL=images.js.map