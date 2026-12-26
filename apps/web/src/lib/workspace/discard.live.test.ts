// @vitest-environment happy-dom
/** Opt-in end-to-end measurement: real temporary Git repository, authenticated
 * shared runtime/RPC, Rust server, store, and mounted staging/dialog components.
 * Build an isolated server binary and set GITGUI_DISCARD_IT=1. No CI timing bound.
 */
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { mount, tick, unmount } from "svelte";
// @ts-expect-error Svelte's compiler runtime has no public module declarations.
import { effect_root, flush } from "svelte/internal/client";
import { expect, it, vi } from "vitest";
import type { DesktopBridge, DesktopPreparedConnection } from "@gitgui/contracts/desktop";
import { WebApplicationRuntime, type WebApplicationRuntimeState } from "../connection/runtime";
import { MemoryStorage } from "../connection/connection.test-support";
import { waitForServerUrl } from "../connection/live-server.test-support";
import { InMemoryWorkspaceMetadataAdapter } from "../client-runtime/metadata";
import type { ClientWorkspace } from "../client-runtime/workspace";
import type { WorkspaceStore } from "./workspace-store.svelte";
import { choose } from "../components/__tests__/pierre-actions";
import ConflictLifecycle from "../components/__tests__/ConflictLifecycle.svelte";
import DiscardLifecycle from "../components/__tests__/DiscardLifecycle.svelte";

const notices = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock("svelte-sonner", () => ({ toast: notices }));
vi.mock("@lucide/svelte", () => ({ Cloud: () => {}, Monitor: () => {}, Tag: () => {}, Check: () => {}, LoaderCircle: () => {}, Trash2: () => {}, ChevronDown: () => {}, ChevronUp: () => {}, GitMerge: () => {}, Undo2: () => {}, X: () => {}, Plus: () => {}, Minus: () => {} }));
const root = resolve(__dirname, "../../../../../");

async function withLiveWorkspace(run: (fixture: {
  git: (args: string[]) => Buffer; temp: string; paths: string[]; store: WorkspaceStore;
  target: HTMLDivElement; workspace: ClientWorkspace; repositoryId: string;
}) => Promise<void>, conflict = false) {
  const temp = await mkdtemp(join(tmpdir(), "gitgui-discard-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: temp, stdio: "pipe", windowsHide: true });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Discard measurement"]);
  git(["config", "user.email", "measurement@example.com"]);
  git(["config", "core.autocrlf", "false"]);
  const paths = Array.from({ length: 20 }, (_, i) => `file-${i}.txt`);
  for (const path of paths) await writeFile(join(temp, path), "base\n");
  git(["add", "."]); git(["commit", "-qm", "base"]);
  if (conflict) {
    git(["config", "rerere.enabled", "false"]);
    git(["switch", "-c", "topic"]);
    for (const path of paths.slice(0, 2)) await writeFile(join(temp, path), "incoming\n");
    git(["commit", "-qam", "topic"]);
    git(["switch", "main"]);
    for (const path of paths.slice(0, 2)) await writeFile(join(temp, path), "current\n");
    git(["commit", "-qam", "main"]);
  }
  let runtime: WebApplicationRuntime | undefined;
  let workspace: ClientWorkspace | undefined;
  let disposeStore: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let component: ReturnType<typeof mount> | undefined;
  const binary = process.env["GITGUI_DISCARD_BINARY"] ?? join(root, conflict ? "target/debug/gitgui-server" : "target/discard-benchmark/debug/gitgui-server");
  const child = spawn(resolve(binary), ["--bind", "127.0.0.1", "--port", "0", "--ephemeral", "--repository", temp], {
    env: { ...process.env, GITGUI_SERVER_BOOTSTRAP_STDIN: "1", GITGUI_SERVER_ADDITIONAL_ORIGINS: window.location.origin, RUST_LOG: "error" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const bootstrap = randomUUID();
  child.stdin.end(`${bootstrap}\n`);
  child.stderr.resume();
  try {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    // ws is already installed as part of the workspace's development tooling.
    vi.stubGlobal("WebSocket", createRequire(join(root, "package.json"))("ws") as typeof WebSocket);
    const httpUrl = await waitForServerUrl(child, 15_000);
    const descriptor = await fetch(`${httpUrl}/.well-known/gitgui/environment`).then((response) => response.json());
    const prepared: DesktopPreparedConnection = { httpUrl, descriptor, credential: { kind: "bootstrap", token: bootstrap } };
    const desktop: Partial<DesktopBridge> = { getPrimaryEnvironment: async () => prepared, getEnvironmentNames: async () => ({}), listConnectionRegistrations: async () => [],
      getCredential: async () => undefined, setCredential: async () => {}, onApplicationWakeup: () => () => {} };
    runtime = new WebApplicationRuntime({ desktop: desktop as DesktopBridge, storage: new MemoryStorage(), fetchFn: fetch });
    await runtime.start();
    await vi.waitFor(() => expect(runtime!.state.client).not.toBeNull(), { timeout: 15_000 });
    const client = runtime.state.client!;
    const opened = await client.openRepository(temp);
    const environmentId = client.serverWelcome.environment_id;
    // Baseline modules are generated from the base commit for local comparison;
    // the normal opt-in run always uses the current implementations.
    const workspaceModule = process.env["GITGUI_DISCARD_WORKSPACE_MODULE"] ?? "../client-runtime/workspace";
    const storeModule = process.env["GITGUI_DISCARD_STORE_MODULE"] ?? "./workspace-store.svelte";
    const { ClientWorkspace: Workspace } = await import(workspaceModule) as typeof import("../client-runtime/workspace");
    const { WorkspaceStore: Store } = await import(storeModule) as typeof import("./workspace-store.svelte");
    const metadataAdapter = new InMemoryWorkspaceMetadataAdapter([{ identity: { environmentId }, metadata: { schemaVersion: 1,
      openRepositoryIds: [opened.repository.id], activeRepositoryId: opened.repository.id, recentRepositories: [] } }]);
    workspace = new Workspace({ client, identity: { environmentId }, metadataAdapter });
    workspace.startUpdates(); await workspace.restore();
    const projected: WebApplicationRuntimeState = { ...runtime.state, workspace, workspaceState: workspace.state };
    let store!: WorkspaceStore;
    disposeStore = effect_root(() => { store = new Store({ isDesktop: true, get state() { return projected; } } as WebApplicationRuntime); });
    const internals = store as unknown as { applyWorkspaceState(state: ClientWorkspace["state"]): void; connectionEnvironmentId: string };
    store.client = client; store.workspace = workspace; internals.connectionEnvironmentId = environmentId;
    store.environmentEntries = projected.registry.entries;
    store.environmentViews = runtime.environmentWorkspaces;
    store.applicationTabs = { tabs: [{ tabId: "live", target: { environmentId, repositoryId: opened.repository.id } }], activeTabId: "live" };
    store.applicationReady = true;
    unsubscribe = workspace.subscribe((state) => { projected.workspaceState = state; internals.applyWorkspaceState(state); });
    flush();
    const target = document.createElement("div"); document.body.append(target);
    component = mount(conflict ? ConflictLifecycle : DiscardLifecycle, { target, props: { store } });
    flush(); await tick();
    await run({ git, temp, paths, store, target, workspace, repositoryId: opened.repository.id });
  } finally {
    if (component) await unmount(component);
    unsubscribe?.(); disposeStore?.(); workspace?.dispose(); await runtime?.stop();
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren();
    // Exact isolated fixture directory; no user repository is mutated or removed.
    await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

const cases = [1, 20].flatMap((count) => [0, 1, 2].map((sample) => ({ count, sample })));
it.skipIf(process.env["GITGUI_DISCARD_IT"] !== "1").each(cases)("measures $count files, sample $sample, through rendered rows and result", async ({ count, sample }) => {
  await withLiveWorkspace(async ({ temp, paths, store, target, workspace, repositoryId }) => {
    const client = store.client!;
    const originalDiscard = client.discard.bind(client);
    const statusReads = vi.spyOn(client, "getGitStatus");
    const snapshotReads = vi.spyOn(client, "refreshRepositories");
    const amendReads = vi.spyOn(client, "getAmendInfo");
    let confirmed = 0, receiptMs = 0, noticeMs = 0;
    const discard = vi.spyOn(client, "discard").mockImplementation(async (params) => {
      const result = await originalDiscard(params);
      receiptMs = performance.now() - confirmed;
      return result;
    });
    notices.success.mockImplementation(() => { noticeMs = performance.now() - confirmed; });
    {
      const selected = paths.slice(0, count);
      for (const path of selected) await writeFile(join(temp, path), "x".repeat(4096));
      await workspace.refreshRepositoryStatus(repositoryId);
      // Let filesystem invalidations already caused by fixture writes settle.
      await new Promise((done) => setTimeout(done, 300));
      await tick();
      await vi.waitFor(() => {
        flush();
        expect(store.snapshot?.status.changedFiles).toHaveLength(count);
        expect(target.querySelectorAll('[aria-label="Stage files"] button')).toHaveLength(count);
      }, { timeout: 15_000, interval: 10 });
      await vi.waitFor(() => expect(store.amendLoading).toBe(false), { timeout: 15_000, interval: 10 });
      await store.openDiscard(selected);
      flush(); await tick();
      const button = [...target.querySelectorAll<HTMLButtonElement>("dialog button")].find((entry) => entry.textContent?.trim() === `Discard ${count} ${count === 1 ? "file" : "files"}`)!;
      expect(button).toBeTruthy();
      const beforeDiscard = discard.mock.calls.length;
      const beforeReads = [statusReads.mock.calls.length, snapshotReads.mock.calls.length, amendReads.mock.calls.length];
      const panel = target.querySelector("section");
      confirmed = performance.now(); receiptMs = 0; noticeMs = 0;
      button.click();
      flush(); await tick();
      const dialogClosedMs = performance.now() - confirmed;
      expect(target.querySelector<HTMLDialogElement>("dialog")?.open).toBe(false);
      await vi.waitFor(() => {
        flush();
        expect(receiptMs).toBeGreaterThan(0);
        expect(target.querySelectorAll('[aria-label="Stage files"] button')).toHaveLength(0);
        expect(store.snapshot?.status.changedFiles).toHaveLength(0);
      }, { timeout: 30_000, interval: 5 });
      await tick();
      const rowsMs = performance.now() - confirmed;
      await vi.waitFor(() => expect(noticeMs).toBeGreaterThan(0), { timeout: 30_000, interval: 5 });
      expect(discard).toHaveBeenCalledTimes(beforeDiscard + 1);
      expect(store.gitActionPending).toBe(false);
      // A status update may change rows but must retain the panel's DOM owner.
      expect(target.querySelector("section")).toBe(panel);
      const reads = [statusReads.mock.calls.length, snapshotReads.mock.calls.length, amendReads.mock.calls.length].map((value, i) => value - beforeReads[i]);
      console.log(JSON.stringify({ label: process.env["GITGUI_DISCARD_LABEL"] ?? "after", files: count, sample, dialogClosedMs, receiptMs, rowsMs, noticeMs, reads }));
    }
  });
}, 180_000);

it.skipIf(process.env["GITGUI_IT"] !== "1")("resolves two files in the mounted editor and continues a real merge", async () => {
  await withLiveWorkspace(async ({ git, store, target, paths }) => {
    const wait = (check: () => void) => vi.waitFor(() => { flush(); check(); }, { timeout: 15_000 });
    const button = (label: string) => [...target.querySelectorAll("button")].find((item) =>
      (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label);
    async function click(label: string) {
      await wait(() => expect(button(label)?.disabled, target.textContent ?? "").toBe(false));
      button(label)!.click();
      flush(); await tick();
    }
    await store.openIntegrationReview("refs/heads/topic", "merge");
    await click("Resolve conflicts");
    expect(button("Continue merge")).toBeUndefined();
    expect(target.textContent).not.toContain("Merge in progress");
    await choose("both");
    await click("Stage resolution");
    await wait(() => expect(store.activeConflict?.path).toBe(paths[1]));
    await choose("incoming");
    await click("Stage resolution");
    await click("Continue merge");
    await wait(() => expect(store.integrationState).toBeNull());
    expect(git(["show", "HEAD:" + paths[0]]).toString()).toBe("current\nincoming\n");
    expect(git(["show", "HEAD:" + paths[1]]).toString()).toBe("incoming\n");
    expect(git(["status", "--porcelain"]).toString()).toBe("");
    expect(git(["rev-list", "--parents", "-1", "HEAD"]).toString().trim().split(" ")).toHaveLength(3);
  }, true);
}, 90_000);
