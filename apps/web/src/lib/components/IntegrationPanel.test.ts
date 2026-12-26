// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import IntegrationPanel from "./IntegrationPanel.svelte";
import type { RepositoryPageModel } from "$lib/workspace/repository-routing";

let component: ReturnType<typeof mount> | undefined;
afterEach(async () => { if (component) await unmount(component); component = undefined; document.body.replaceChildren(); });

function model(overrides: Record<string, unknown> = {}): RepositoryPageModel {
  return {
    snapshot: { refs: [], status: { currentBranch: "feature" } },
    client: { serverWelcome: { capabilities: ["git.integration.inspect", "git.rewrite_push.execute"] } },
    activeRepositoryId: "repo", activeEnvironmentGeneration: 1,
    refreshIntegration: vi.fn(), canIntegrate: true, integrationError: "", integrationState: null,
    rewritePushReview: null,
    integrationRecoveryDialog: null, confirmIntegrationRecovery: vi.fn(),
    changeReview: null, confirmChangeReview: vi.fn(),
    ...overrides,
  } as unknown as RepositoryPageModel;
}

function renderPanel(overrides: Record<string, unknown> = {}) {
  const store = model(overrides);
  component = mount(IntegrationPanel, { target: document.body, props: { store } });
  flushSync();
  return store;
}

function button(label: string) {
  return [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
}

describe("operation reviews and recovery", () => {
  it("renders no toolbar when there is no review or confirmation", () => {
    const store = renderPanel();
    expect(document.body.textContent?.trim()).toBe("");
    expect(store.refreshIntegration).toHaveBeenCalled();
  });

  const review = { operation: "switch", branch: "main", target: "topic", count: 2, head: "a".repeat(40) };

  it.each([["Bring changes", false], ["Stash and switch", true]] as const)(
    "offers %s when switching with local edits", async (choice, stash) => {
      const store = renderPanel({ changeReview: review });
      const dialog = document.querySelector("dialog")!;
      expect(dialog.open).toBe(true);
      expect(dialog.textContent).toContain("Switch to topic?");
      expect(dialog.textContent).toContain("2 changed files on main");
      expect(dialog.textContent).toContain("staged edits and untracked files");
      await Promise.resolve();
      expect(document.activeElement).toBe(button("Cancel"));
      button(choice)!.click();
      expect(store.confirmChangeReview).toHaveBeenCalledExactlyOnceWith(stash);
    },
  );

  it("only offers stash or cancel after Git blocks bringing changes", () => {
    const store = renderPanel({ changeReview: { ...review, blocked: true } });
    expect(document.querySelector("dialog")?.textContent).toContain("would overwrite local files");
    expect(button("Bring changes")).toBeUndefined();
    expect(button("Cancel")).toBeDefined();
    button("Stash and switch")!.click();
    expect(store.confirmChangeReview).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("dismisses a review without running Git on Escape", () => {
    const store = renderPanel({ changeReview: review });
    document.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(store.changeReview).toBeNull();
    expect(store.confirmChangeReview).not.toHaveBeenCalled();
  });

  it.each([
    ["pull", "pull"], ["merge", "merge"], ["rebase", "rebase"], ["cherryPick", "cherry-pick"], ["revert", "revert"],
  ])("explains temporary protection and recovery for %s", (operation, verb) => {
    const store = renderPanel({ changeReview: { ...review, operation } });
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("restore your changes and staging");
    expect(dialog.textContent).toContain("the stash stays available");
    expect(button("Bring changes")).toBeUndefined();
    button(`Stash and ${verb}`)!.click();
    expect(store.confirmChangeReview).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each(["merge", "rebase", "cherryPick", "revert", "unknown"])(
    "keeps %s status and controls in the graph without a separate banner", (kind) => {
      const store = renderPanel({ integrationState: { kind, unresolvedPaths: ["one"] } });
      expect(store.refreshIntegration).toHaveBeenCalledOnce();
      expect(document.body.textContent?.trim()).toBe("");
      expect(document.querySelector("button")).toBeNull();
    },
  );

  it("confirms before skipping a rebased commit", async () => {
    const store = renderPanel({ integrationRecoveryDialog: { repositoryId: "repo", environmentId: "env", kind: "rebase", action: "skip" } });
    expect(document.querySelector("dialog")?.textContent).toContain("current replayed commit");
    await Promise.resolve();
    expect(document.activeElement).toBe(button("Cancel"));
    button("Confirm")!.click();
    expect(store.confirmIntegrationRecovery).toHaveBeenCalledOnce();
  });

  it("focuses Cancel before a rewritten push and dismisses without confirming", async () => {
    const confirmRewritePush = vi.fn();
    const store = renderPanel({
      confirmRewritePush,
      rewritePushReview: { review: { currentRef: "topic", destinationRef: "topic", remote: "origin", commitsRemoved: 2 } },
    });
    await Promise.resolve();
    expect(document.activeElement).toBe(button("Cancel"));
    button("Cancel")!.click();
    expect(store.rewritePushReview).toBeNull();
    expect(confirmRewritePush).not.toHaveBeenCalled();
  });

});
