import { vi } from "vitest";
import {
  DesktopUpdates, type DesktopUpdatesOptions, type UpdateEngine, type UpdateEngineEvents, type UpdateLifecycle,
} from "../src/updates/desktop-updates.js";

export function updateHarness(
  overrides: Partial<UpdateEngine> = {},
  lifecycleOverrides: Partial<UpdateLifecycle> = {},
  options: Pick<DesktopUpdatesOptions, "disabledReason" | "diagnostics"> = {},
) {
  let events!: UpdateEngineEvents;
  const unsubscribe = vi.fn();
  const engine: UpdateEngine = {
    configure: vi.fn(), subscribe: (callbacks) => { events = callbacks; return unsubscribe; },
    check: vi.fn(async () => { events.available({ version: "1.2.0", releaseNotes: "<p>A useful fix</p>" }); }),
    download: vi.fn(async () => { events.progress(42.9); events.downloaded({ version: "1.2.0" }); }),
    install: vi.fn(), cancelDownload: vi.fn(), ...overrides,
  };
  const lifecycle: UpdateLifecycle = {
    stopForInstall: vi.fn(async () => {}), recoverFromInstall: vi.fn(async () => {}), ...lifecycleOverrides,
  };
  const updates = new DesktopUpdates(engine, lifecycle, {
    currentVersion: "1.1.0", releaseBaseUrl: "https://github.com/math254e/GitGui/releases", ...options,
  });
  updates.start();
  return { updates, engine, lifecycle, unsubscribe, get events() { return events; } };
}
