// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import { readProjectsLocationPreference, writeProjectsLocationPreference } from "$lib/preferences";
import type { DesktopUiContext } from "$lib/updates/context.svelte";
import GeneralSettingsPanel from "./GeneralSettingsPanel.svelte";

const fixture = vi.hoisted(() => ({ isDesktop: false, ui: { updates: null, pickFolder: null } as DesktopUiContext }));
vi.mock("$lib/connection/runtime", () => ({ useWebApplicationRuntime: () => fixture }));
vi.mock("$lib/updates/context.svelte", () => ({ getDesktopUi: () => fixture.ui }));
vi.mock("@lucide/svelte", () => ({ Info: () => {} }));

let component: ReturnType<typeof mount> | undefined;

function setup(isDesktop: boolean, ui: DesktopUiContext = { updates: null, pickFolder: null }) {
  fixture.isDesktop = isDesktop;
  fixture.ui = ui;
  component = mount(GeneralSettingsPanel, { target: document.body });
  flushSync();
}

afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  document.body.replaceChildren();
  writeProjectsLocationPreference("");
});

describe("general settings", () => {
  it("omits the local project path in hosted web while keeping branch preferences available", () => {
    writeProjectsLocationPreference("/private/local/projects");
    setup(false);
    expect(document.querySelector("#general-project-location")).toBeNull();
    expect(document.querySelector("#projects-location")).toBeNull();
    expect(document.querySelector("#branch-switch-mode")).not.toBeNull();
    expect(readProjectsLocationPreference()).toBe("/private/local/projects");
  });

  it("loads the desktop default synchronously and preserves it on picker cancellation and errors", async () => {
    const pickFolder = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Cannot open picker")).mockResolvedValueOnce("/new");
    writeProjectsLocationPreference("/original");
    setup(true, { pickFolder, updates: null });
    const input = document.querySelector<HTMLInputElement>("#projects-location")!;
    const browse = document.querySelector<HTMLButtonElement>('[aria-labelledby="general-project-location"] button')!;
    expect(input.value).toBe("/original");
    expect(document.body.textContent).toContain("on this computer");
    browse.click(); await tick();
    expect(input.value).toBe("/original");
    browse.click(); await tick();
    expect(document.body.textContent).toContain("could not be selected");
    expect(readProjectsLocationPreference()).toBe("/original");
    browse.click(); await tick();
    expect(input.value).toBe("/new");
    expect(readProjectsLocationPreference()).toBe("/new");
    expect(document.body.textContent).not.toContain("could not be selected");
  });

  it("supports manual entry without a picker and releases its update subscription", async () => {
    const unsubscribe = vi.fn();
    const check = vi.fn().mockResolvedValue(undefined);
    setup(true, { pickFolder: null, updates: {
      getSnapshot: () => ({ status: { phase: "idle" }, pendingAction: null }),
      subscribe: () => unsubscribe,
      check, download: vi.fn(), install: vi.fn(), start: vi.fn(), stop: vi.fn(),
    } });
    expect(document.querySelector<HTMLButtonElement>('[aria-labelledby="general-project-location"] button')!.disabled).toBe(true);
    const input = document.querySelector<HTMLInputElement>("#projects-location")!;
    input.value = "/manual";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(readProjectsLocationPreference()).toBe("/manual");
    document.querySelector<HTMLButtonElement>('[aria-labelledby="general-updates"] button')!.click();
    expect(check).toHaveBeenCalledOnce();
    await unmount(component!);
    component = undefined;
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
