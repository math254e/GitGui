// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRawSnippet, flushSync, mount, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import Layout from "./+layout.svelte";

const providers = vi.hoisted(() => ({ runtime: vi.fn(), store: vi.fn() }));
vi.mock("$lib/connection/runtime", () => ({ provideWebApplicationRuntime: providers.runtime }));
vi.mock("$lib/connection/platform", () => ({ readDesktopBridge: () => null }));
vi.mock("$lib/workspace", () => ({ provideWorkspaceStore: providers.store }));
vi.mock("svelte-sonner", () => ({ Toaster: () => {} }));
vi.mock("@lucide/svelte", () => ({
  Home: () => {}, Settings: () => {}, TreeDeciduous: () => {}, X: () => {}, FolderOpen: () => {},
  Check: () => {}, Download: () => {}, LoaderCircle: () => {}, RefreshCw: () => {},
}));

let mounted: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (mounted) await unmount(mounted);
  mounted = undefined;
  document.body.replaceChildren();
});

function fixture() {
  const action = fromStore(writable<{ label: string } | null>(null));
  const runtime = {
    start: vi.fn(async () => {}), stop: vi.fn(),
    state: { error: "", registry: { entries: [] as object[] } },
  };
  const store = {
    start: vi.fn(), dispose: vi.fn(), currentRouteId: "/repo/(scoped)/[environmentId]/[repositoryId]",
    activeRepository: { id: "same" }, applicationTabs: { activeTabId: "tab-b" },
    repoTabs: [{ id: "tab-b", root: "/repo", title: "Repo", branch: "main" }],
    selectApplicationTab: vi.fn(), closeApplicationTab: vi.fn(),
    environmentEntries: [], pathOpenAvailability: { allowed: false }, repositoryPathValue: "",
    get gitAction() { return action.current; },
    gitActionPending: true, discardDialog: null, deleteBranchDialog: null, deleteTagDialog: null,
    tagFetchReview: null, removeWorktreeDialog: null, gitNameDialogKind: null, gitNameDialogValue: "",
    closeGitNameDialog() { this.gitNameDialogKind = null; },
  };
  providers.runtime.mockReturnValue(runtime);
  providers.store.mockReturnValue(store);
  function render() {
    const children = createRawSnippet(() => ({ render: () => "<p>Workspace</p>" }));
    mounted = mount(Layout, { target: document.body, props: { children } });
    flushSync();
  }
  return { action, runtime, store, render };
}

describe("application layout", () => {
  it.each([
    ["gitNameDialogKind", "branch"],
    ["deleteBranchDialog", { branch: { shortName: "feature" } }],
    ["deleteTagDialog", { tag: { name: "refs/tags/v1" } }],
    ["tagFetchReview", { conflicts: [], selectedNames: new Set() }],
    ["removeWorktreeDialog", { worktree: { path: "/checkout" } }],
  ] as const)("allows cancelling %s after the action ends even when writes remain blocked", (field, review) => {
    const { store, action, render } = fixture();
    Object.assign(store, { [field]: review });
    action.current = { label: "Fetching" };
    render();
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    const cancel = [...dialog.querySelectorAll("button")].find((button) =>
      ["Cancel", "Keep local tags"].includes(button.textContent?.trim() ?? ""))!;
    expect(cancel.disabled).toBe(true);
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(store[field]).toBe(review);
    flushSync(() => { action.current = null; });
    expect(cancel.disabled).toBe(false);
    if (field === "tagFetchReview") cancel.click();
    else dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(store[field]).toBeNull();
  });

  it("starts the store when a registered host is unreachable", async () => {
    const { runtime, store, render } = fixture();
    runtime.state = { error: "Host unavailable", registry: { entries: [{}] } };
    render();
    await Promise.resolve();
    expect(store.start).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Workspace");
  });

  it("uses the application tab ID for highlighting, selection and close", () => {
    const { store, render } = fixture();
    render();
    const tab = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    tab.click();
    tab.querySelector("button")!.click();
    expect(store.selectApplicationTab).toHaveBeenCalledExactlyOnceWith("tab-b");
    expect(store.closeApplicationTab).toHaveBeenCalledExactlyOnceWith("tab-b");
  });

  it.each(["synchronous", "rejected", "reported"])("surfaces a %s startup failure without starting tab migration", async (failure) => {
    const { runtime, store, render } = fixture();
    if (failure === "synchronous") providers.runtime.mockImplementationOnce(() => { throw new Error("Storage denied"); });
    else if (failure === "rejected") runtime.start.mockRejectedValueOnce(new Error("Storage denied"));
    else runtime.state.error = "Storage denied";
    render();
    await Promise.resolve();
    flushSync();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Storage denied");
    expect(document.body.textContent).not.toContain("Workspace");
    expect(store.start).not.toHaveBeenCalled();
  });

  it("does not start the store when startup finishes after unmount", async () => {
    const { runtime, store, render } = fixture();
    const startup = Promise.withResolvers<void>();
    runtime.start.mockReturnValueOnce(startup.promise);
    render();
    await unmount(mounted!);
    mounted = undefined;
    startup.resolve();
    await startup.promise;
    expect(store.start).not.toHaveBeenCalled();
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(store.dispose).toHaveBeenCalledOnce();
  });
});
