/**
 * Adapted from T3 Code apps/desktop/src/updates/releaseNotes.ts,
 * 70cd258d8aac43ea57494527b00bf36de3efa6c0.
 * GitGui displays at most six notes as bounded plain text. Unknown named
 * entities and non-scalar numeric references stay literal. A single pass
 * removes controls, including encoded carriage returns, after decoding.
 */

const HTML_ENTITY_REPLACEMENTS: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function decodeCodePoint(codePoint: number, entity: string): string {
  // The entity matcher supplies only unsigned decimal or hexadecimal digits.
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
    return `&${entity};`;
  }
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntity(entity: string): string {
  if (Object.prototype.hasOwnProperty.call(HTML_ENTITY_REPLACEMENTS, entity)) {
    return HTML_ENTITY_REPLACEMENTS[entity]!;
  }
  if (entity.startsWith("#x")) {
    return decodeCodePoint(Number.parseInt(entity.slice(2), 16), entity);
  }
  if (entity.startsWith("#")) {
    return decodeCodePoint(Number.parseInt(entity.slice(1), 10), entity);
  }
  return `&${entity};`;
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (_match, entity: string) =>
    decodeHtmlEntity(entity),
  );
}

/** Convert updater release notes to bounded, markup-free text for the UI. */
export function releaseNotesText(value: unknown): string {
  const notes = typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.slice(0, 6).map((entry: unknown) => typeof entry === "object" && entry !== null
        && "note" in entry && typeof entry.note === "string" ? entry.note : "").join("\n\n")
      : "";

  const plainText = notes.slice(0, 32_000)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, "");

  // Decode after markup removal so decoded angle brackets remain literal text.
  return decodeHtmlEntities(plainText)
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, "")
    .trim().slice(0, 8_000);
}
