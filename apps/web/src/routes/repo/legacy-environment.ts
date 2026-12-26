/** Capture the pre-migration hint once, before the active environment can change. */
export function readLegacyRouteEnvironment(host: { readonly localStorage: Pick<Storage, "getItem"> }): string | undefined {
  try {
    return host.localStorage.getItem("gitgui.selectedEnvironment.v3")?.trim() || undefined;
  } catch {
    // Browsers can deny the localStorage getter as well as getItem.
    return undefined;
  }
}
