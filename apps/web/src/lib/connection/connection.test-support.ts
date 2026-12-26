import type { DesktopBridge, DesktopConnectionRegistration, DesktopCredential, DesktopPreparedConnection } from "@gitgui/contracts/desktop";
import { PROTOCOL_VERSION } from "@gitgui/contracts/environment";

export class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

export const testDescriptor = (environmentId: string, label = environmentId): DesktopPreparedConnection["descriptor"] => ({
  schemaVersion: 1, environmentId, label, serverVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION,
  platform: "linux", architecture: "x64", capabilities: [],
  auth: { bootstrapMethods: ["pairing"], sessionMethods: ["bearer"], required: true }, endpoints: [],
});

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One saved registration and the separate protected credential store. */
export function desktopCatalog(initial?: DesktopConnectionRegistration) {
  let record = initial;
  const credentials = new Map<string, DesktopCredential>();
  const bridge = {
    listConnectionRegistrations: async () => record ? [record] : [],
    saveConnectionRegistration: async (registration, credential) => {
      record = registration;
      if (credential) credentials.set(record.environmentId, credential);
    },
    getCredential: async (id) => credentials.get(id),
    setCredential: async (id, credential) => { credentials.set(id, credential); },
  } satisfies Partial<DesktopBridge>;
  return { bridge, credentials, get record() { return record; } };
}

export function sshDesktop(descriptor: DesktopPreparedConnection["descriptor"], overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  return {
    ...desktopCatalog().bridge,
    getPrimaryEnvironment: async () => { throw new Error("No primary configured"); },
    onApplicationWakeup: (listener) => {
      window.addEventListener("desktop-wakeup", listener);
      return () => window.removeEventListener("desktop-wakeup", listener);
    },
    ensureSshConnection: async (_target, request) => ({ httpUrl: "http://127.0.0.1:3774", descriptor,
      ssh: { operationId: request!.operationId, remoteDataDirectory: "/isolated/environment" } }),
    issueSshPairingCredential: async () => ({ kind: "pairing", token: "one-time-fixture-grant" }),
    claimSshConnection: async () => undefined,
    cancelSshConnection: async () => "released",
    ...overrides,
  } as DesktopBridge;
}
