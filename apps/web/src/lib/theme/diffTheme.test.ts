// @vitest-environment happy-dom
import { FileDiff, preloadHighlighter } from "@pierre/diffs";
import { expect, it } from "vitest";
import { DIFF_THEME_NAMES, DIFF_VIEW_UNSAFE_CSS, enableDiffExpansion } from "./diffTheme";

it("makes the visible collapsed context a native button that expands Pierre's diff", async () => {
  const theme = DIFF_THEME_NAMES.light;
  await preloadHighlighter({ themes: [theme], langs: ["text"] });
  const host = document.createElement("div");
  document.body.append(host);
  const viewer = new FileDiff({
    theme, diffStyle: "unified", hunkSeparators: "line-info", disableFileHeader: true,
    disableErrorHandling: true, unsafeCSS: DIFF_VIEW_UNSAFE_CSS, enableLineSelection: true,
    onPostRender(node, _, phase) {
      if (phase !== "unmount") enableDiffExpansion(node);
    },
  });
  try {
    const context = "unchanged\n".repeat(16);
    viewer.render({
      containerWrapper: host,
      oldFile: { name: "test.txt", contents: context + "before\n" },
      newFile: { name: "test.txt", contents: context + "after\n" },
    });
    const node = host.firstElementChild as HTMLElement;
    const root = node.shadowRoot!;
    expect(root.querySelector("[data-line='1']")).toBeNull();
    expect(root.querySelectorAll("button[data-unmodified-lines]")).toHaveLength(1);
    const button = root.querySelector<HTMLButtonElement>("button[data-unmodified-lines]")!;
    expect(button.getAttribute("aria-label")).toContain("Expand context");
    button.focus();
    enableDiffExpansion(node);
    expect(root.activeElement).toBe(button);
    button.click();
    expect(root.querySelector("[data-line='1']")).not.toBeNull();
    expect(root.querySelector("button[data-unmodified-lines]")).toBeNull();
  } finally {
    viewer.cleanUp();
    host.remove();
  }
});
