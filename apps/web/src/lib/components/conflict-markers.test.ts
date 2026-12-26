import { describe, expect, it } from "vitest";
import { parseConflictMarkers, restoreLineEndings } from "./conflict-markers";

describe("Git marker parsing", () => {
  it("uses original offsets for multiple blocks, labels, blank sides, and CRLF", () => {
    const first = "<<<<<<< HEAD\r\nleft\r\n=======\r\nright\r\n>>>>>>> topic\r\n";
    const second = "<<<<<<< HEAD\r\n=======\r\nnext\r\n>>>>>>> topic";
    const text = "\uFEFF" + first + "middle\r\n" + second;
    const { blocks, malformed } = parseConflictMarkers(text, 7);
    expect(malformed).toBe(false);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      start: 1, line: 1, separatorLine: 3, base: null,
    });
    expect(blocks[1]).toMatchObject({ line: 7, separatorLine: 8, end: text.length });
  });

  it("excludes diff3 base text and honors the custom marker width", () => {
    const input = "<<<<<<<<< before\nA\n||||||||| common\nbase\n=========\nB\n>>>>>>>>> after\n";
    expect(parseConflictMarkers(input, 7)).toEqual({ blocks: [], malformed: false });
    const parsed = parseConflictMarkers(input, 9);
    expect(parsed.blocks[0]).toMatchObject({ baseLine: 3, base: "base\n", separatorLine: 5 });
  });

  it.each([
    "<<<<<<< a\nfoo\n=======\nbar",
    ">>>>>>> feature\n",
    "<<<<<<< a\n<<<<<<< b\n=======\n>>>>>>> c\n",
    "<<<<<<<\n=======\n||||||| base\n>>>>>>>\n",
    "<<<<<<< a\n=======\n=======\n>>>>>>> b\n",
  ])("does not partially consume malformed input %s", (text) => {
    expect(parseConflictMarkers(text, 7)).toEqual({ blocks: [], malformed: true });
  });

  it("leaves indented text and unrelated operator runs alone", () => {
    expect(parseConflictMarkers("Title\n=======\n", 7)).toEqual({ blocks: [], malformed: false });
    expect(parseConflictMarkers("   <<<<<<<\n=======foo\n>>>>>>>>>", 7)).toEqual({ blocks: [], malformed: false });
  });

  it.each(["\u000b", "\u0085", "\u00a0", "\u3000"])("recognizes Rust whitespace after a marker (%j)", (space) => {
    expect(parseConflictMarkers(`<<<<<<<${space}HEAD`, 7).malformed).toBe(true);
    expect(parseConflictMarkers(`<<<<<<<${space}HEAD\na\n=======${space}\nb\n>>>>>>>${space}topic`, 7).blocks).toHaveLength(1);
  });

  it("does not mistake an embedded BOM for delimiter whitespace", () => {
    expect(parseConflictMarkers("<<<<<<<\ufeffHEAD", 7)).toEqual({ blocks: [], malformed: false });
  });

  it("restores manual editor input to the working file's line endings", () => {
    expect(restoreLineEndings("one\ntwo\r\n", "base\r\n")).toBe("one\r\ntwo\r\n");
    expect(restoreLineEndings("one\ntwo", "base\n")).toBe("one\ntwo");
    expect(restoreLineEndings("one", null)).toBe("one");
    expect(restoreLineEndings("a\nChange\nz\n", "a\r\nold\nz\r\n")).toBe("a\r\nChange\nz\r\n");
    expect(restoreLineEndings("a\nnew\nmore\nz\n", "a\rold\rz\r")).toBe("a\rnew\rmore\rz\r");
    expect(restoreLineEndings("a\nb\nnew\nc\nd\n", "a\rb\r\nold\nc\rd\n")).toBe("a\rb\r\nnew\nc\rd\n");
    expect(restoreLineEndings("new\n", "", "old\r")).toBe("new\r");
  });
});
