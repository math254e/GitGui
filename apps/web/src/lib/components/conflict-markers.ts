export type ConflictBlock = {
  start: number;
  end: number;
  line: number;
  lastLine: number;
  separatorLine: number;
  baseLine?: number;
  base: string | null;
};

type Marker = { start: number; end: number; line: number };

/** Offsets address the original text so a choice never rewrites surrounding lines. */
export function parseConflictMarkers(text: string, markerSize: number) {
  const size = Number.isSafeInteger(markerSize) && markerSize > 0 ? markerSize : 7;
  const blocks: ConflictBlock[] = [];
  let opening: Marker | undefined;
  let ancestor: Marker | undefined;
  let separator: Marker | undefined;
  let line = 0;
  let malformed = false;

  for (let start = text.startsWith("\uFEFF") ? 1 : 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline + 1;
    const token = text[start];
    line++;
    if ("<|=>".includes(token) && end - start >= size &&
        (start + size === end || /\p{White_Space}/u.test(text[start + size])) &&
        text.slice(start, start + size) === token.repeat(size)) {
      const marker = { start, end, line };
      if (token === "<" && !opening) {
        opening = marker;
      } else if (token === "|" && opening && !separator && !ancestor) {
        ancestor = marker;
      } else if (token === "=" && opening && !separator && !/\P{White_Space}/u.test(text.slice(start + size, end))) {
        separator = marker;
      } else if (token === ">" && opening && separator) {
        blocks.push({
          start: opening.start, end, line: opening.line, lastLine: line,
          separatorLine: separator.line, baseLine: ancestor?.line,
          base: ancestor ? text.slice(ancestor.end, separator.start) : null,
        });
        opening = ancestor = separator = undefined;
      } else if (token !== "=" || opening) {
        // A standalone Markdown underline is valid outside conflict blocks.
        malformed = true;
        break;
      }
    }
    start = end;
  }

  // Never consume an ambiguous or nested block on the user's behalf.
  if (malformed || opening) return { blocks: [], malformed: true };
  return { blocks, malformed: false };
}

export function textareaValue(text: string) {
  return text.replace(/\r\n?/g, "\n");
}

/** A textarea reports LF even for mixed files. Replace only the changed
 * span and retain the original line endings everywhere else. */
export function restoreLineEndings(input: string, previous: string | null, worktree = previous) {
  const prior = previous ?? "";
  const newline = worktree?.match(/\r\n?|\n/)?.[0] ?? "\n";
  const next = textareaValue(input);
  if (!prior.includes("\r") || !prior.includes("\n") || !/\r(?!\n)|(^|[^\r])\n/.test(prior)) {
    const ending = prior.match(/\r\n?|\n/)?.[0] ?? newline;
    return ending === "\n" ? next : next.replaceAll("\n", ending);
  }

  // Walk the common prefix and suffix in both the raw and textarea strings.
  const at = (index: number) => prior[index] === "\r" ? "\n" : prior[index];
  let start = 0, rawStart = 0;
  let end = next.length, rawEnd = prior.length;
  while (start < end && rawStart < rawEnd && at(rawStart) === next[start]) {
    rawStart += prior.startsWith("\r\n", rawStart) ? 2 : 1;
    start++;
  }
  while (end > start && rawEnd > rawStart && at(rawEnd - 1) === next[end - 1]) {
    rawEnd -= prior.endsWith("\r\n", rawEnd) ? 2 : 1;
    end--;
  }
  const insert = next.slice(start, end).replaceAll("\n", newline);
  return prior.slice(0, rawStart) + insert + prior.slice(rawEnd);
}
