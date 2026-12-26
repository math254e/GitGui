/**
 * Opt-in adapter test with real Rust servers, isolated persistent state, and a
 * desktop bridge fixture. Build gitgui-server first, then run with GITGUI_IT=1.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { MemoryStorage } from "./connection.test-support";
import { waitForServerUrl } from "./live-server.test-support";
import type { DesktopBridge, DesktopCredential, DesktopPreparedConnection } from "@gitgui/contracts/desktop";
import { WebApplicationRuntime } from "./runtime";

const repository = fileURLToPath(new URL("../../../../../", import.meta.url));
const binary = resolve(repository, process.env["CARGO_TARGET_DIR"] || "target", "debug", "gitgui-server");
const alive = (child: ChildProcessWithoutNullStreams) => child.exitCode === null && child.signalCode === null;
async function stop(child: ChildProcessWithoutNullStreams) {
  if (!alive(child)) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); })]);
    if (alive(child)) { child.kill("SIGKILL"); await exited; }
  } finally { clearTimeout(timer); }
}

it.skipIf(process.env["GITGUI_IT"] !== "1")("reconnects after a crash, an explicit primary restart, and reopening with cached credentials", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "gitgui-primary-restart-"));
  const owned = new Set<ChildProcessWithoutNullStreams>();
  type Running = { child: ChildProcessWithoutNullStreams; prepared: DesktopPreparedConnection };
  let current: Running | undefined;
  let starting: Promise<Running> | undefined;
  let generation = 0;
  let runtime: WebApplicationRuntime | undefined;
  const launch = async (): Promise<Running> => {
    const token = `test-primary-bootstrap-${++generation}`;
    const child = spawn(binary, ["--bind", "127.0.0.1", "--port", "0", "--data-dir", dataDir, "--repository", repository], {
      env: { ...process.env, GITGUI_SERVER_BOOTSTRAP_STDIN: "1", RUST_LOG: "error" }, stdio: ["pipe", "pipe", "pipe"],
    });
    owned.add(child);
    child.stdin.end(`${token}\n`);
    child.stderr.resume();
    const httpUrl = await waitForServerUrl(child, 10_000);
    const descriptor = await fetch(`${httpUrl}/.well-known/gitgui/environment`).then((response) => response.json());
    return { child, prepared: { httpUrl, descriptor, credential: { kind: "bootstrap", token } } };
  };
  const restart = async (previous: Running) => {
    // Keep the retired loopback port unavailable while the OS assigns the
    // replacement server's ephemeral port. Stale probes must fail promptly.
    const retired = createServer((socket) => socket.destroy());
    retired.listen(Number(new URL(previous.prepared.httpUrl).port), "127.0.0.1");
    await once(retired, "listening");
    try { return await launch(); }
    finally { retired.close(); }
  };
  const connection = async () => {
    if (current !== undefined && alive(current.child)) return current.prepared;
    if (starting === undefined) starting = current ? restart(current) : launch();
    try { current = await starting; return current.prepared; }
    finally { starting = undefined; }
  };
  try {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://localhost") }));
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("navigator", { onLine: true });
    const credentials = new Map<string, DesktopCredential>();
    const desktop: Partial<DesktopBridge> = {
      getPrimaryEnvironment: connection,
      restartPrimaryEnvironment: async () => { if (current) await stop(current.child); return connection(); },
      listConnectionRegistrations: async () => [],
      getEnvironmentNames: async () => ({}),
      getCredential: async (id) => credentials.get(id),
      setCredential: async (id, credential) => { credentials.set(id, credential); },
      onApplicationWakeup: () => () => undefined,
    };
    const options = { desktop: desktop as DesktopBridge, storage: new MemoryStorage(), fetchFn: fetch };
    runtime = new WebApplicationRuntime(options);
    await runtime.start();
    expect(runtime.state.error).toBe("");
    await vi.waitFor(() => expect(runtime!.state.client).not.toBeNull(), { timeout: 10_000 });
    const environmentId = runtime.state.client!.serverWelcome.environment_id;
    // Opening paths requires the bootstrap grant's catalog-management scope,
    // beyond the read/operate scopes sufficient for status and discovery.
    const opened = await runtime.state.client!.openRepository(repository);
    expect(opened.repository.id).toBeTruthy();
    const firstUrl = current!.prepared.httpUrl;
    const firstToken = credentials.get(environmentId)!.token;
    // The stable client and its offline welcome retain the environment ID
    // while disconnected. Wait for the replacement's authenticated welcome.
    const activeGeneration = () => {
      const state = runtime!.getEnvironmentWorkspace(environmentId)?.state;
      return state?.welcome?.environment_id === environmentId ? state.generation : 0;
    };
    const firstGeneration = activeGeneration();
    expect(firstGeneration).toBeGreaterThan(0);

    await stop(current!.child);
    await vi.waitFor(() => {
      expect(current!.prepared.httpUrl).not.toBe(firstUrl);
      expect(activeGeneration()).toBeGreaterThan(firstGeneration);
      // Durable bearer sessions survive the host process; a reconnect validates
      // and reuses the saved session instead of minting another one.
      expect(credentials.get(environmentId)?.token === firstToken).toBe(true);
    }, { timeout: 12_000 });
    expect((await runtime.state.client!.getServerStatus()).ready).toBe(true);

    const previousUrl = current!.prepared.httpUrl;
    const previousGeneration = activeGeneration();
    await runtime.retrySelected(true);
    await vi.waitFor(() => expect(activeGeneration()).toBeGreaterThan(previousGeneration), { timeout: 10_000 });
    expect(current!.prepared.httpUrl).not.toBe(previousUrl);
    expect((await runtime.state.client!.getServerStatus()).ready).toBe(true);

    await runtime.stop();
    const cachedToken = credentials.get(environmentId)!.token;
    await stop(current!.child);
    runtime = new WebApplicationRuntime(options);
    await runtime.start();
    await vi.waitFor(() => expect(runtime!.state.client?.serverWelcome.environment_id).toBe(environmentId), { timeout: 10_000 });
    expect(credentials.get(environmentId)?.token === cachedToken).toBe(true);
    expect((await runtime.state.client!.getServerStatus()).ready).toBe(true);
  } finally {
    await runtime?.stop();
    if (starting) await starting.catch(() => undefined);
    for (const child of owned) await stop(child);
    vi.unstubAllGlobals();
    // Only the exact isolated directory created by this fixture is removed.
    await rm(dataDir, { recursive: true, force: true });
  }
}, 45_000);
