import type { ConnectionCredential } from "../connection/catalog.ts";
import type { EnvironmentCatalogBackend } from "./catalog.ts";
import type { PersistedEnvironmentCatalog } from "./records.ts";

// Keep receiver-dependent methods, like the real platform backends.
export class Backend implements EnvironmentCatalogBackend {
  catalog: PersistedEnvironmentCatalog = { schemaVersion: 1, environments: [] };
  credentials = new Map<string, ConnectionCredential>();
  failWrite = false;
  failSecret = false;
  failRead = false;

  async read() {
    if (this.failRead) throw new Error("read unavailable");
    return this.catalog;
  }
  async write(catalog: PersistedEnvironmentCatalog) {
    if (this.failWrite) throw new Error("disk unavailable");
    this.catalog = catalog;
  }
  async readCredential(id: string) { return this.credentials.get(id); }
  async writeCredential(id: string, credential: ConnectionCredential) { this.credentials.set(id, credential); }
  async removeCredential(id: string) {
    if (this.failSecret) throw new Error("credential unavailable");
    this.credentials.delete(id);
  }
}
