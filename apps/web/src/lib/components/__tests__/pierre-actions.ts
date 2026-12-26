import { flushSync, tick } from "svelte";
import { expect, vi } from "vitest";

// Use the real Pierre component, running its highlighter without a browser Worker in happy-dom.
vi.mock("$lib/diff/renderer", () => ({
  acquireDiffRenderer: () => ({
    ready: import("@pierre/diffs").then((library) => ({ library })),
    release() {},
  }),
}));

export function findButton(label: string) {
  return [...document.querySelectorAll("button")].find((item) =>
    (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label);
}

export function conflictButton(action: string, index = 0) {
  return document.querySelector("diffs-container")?.shadowRoot?.querySelector<HTMLButtonElement>(
    `[data-merge-conflict-action="${action}"][data-merge-conflict-conflict-index="${index}"]`,
  );
}

export async function choose(action: "current" | "incoming" | "both", index = 0) {
  await vi.waitFor(() => {
    expect(conflictButton(action, index)?.disabled, document.body.textContent ?? "").toBe(false);
  }, { timeout: 3000 });
  conflictButton(action, index)!.click();
  flushSync();
  await tick();
}
