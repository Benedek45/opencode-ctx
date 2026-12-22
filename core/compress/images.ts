// PolyForm Noncommercial License 1.0.0 — see LICENSE

import type { NeutralMessage } from "../../types/neutral.js";
import type { ImageDescription } from "../../types/state.js";

export function imageDescriptionText(image: ImageDescription): string {
  return `[Image ${image.index} description] ${image.description}`;
}

export function withImageDescriptions(
  message: NeutralMessage,
  blockId: string,
  images: readonly ImageDescription[],
): NeutralMessage {
  const replacements = new Map(images.map(image => [image.index, imageDescriptionText(image)]));
  return {
    ...message,
    imageBlockId: blockId,
    parts: message.parts.map(part =>
      part.type === "image" && replacements.has(part.index)
        ? { ...part, description: replacements.get(part.index) }
        : part),
  };
}
