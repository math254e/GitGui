import type { LayoutStorage } from "./types";

const layoutStorageKey = "gitgui.workspaceLayout.v1";
const branchGraphVisibilityStoragePrefix = "gitgui.branchGraphVisibility.v1";

export function readLayoutPreferences(): LayoutStorage {
  try {
    const stored = localStorage.getItem(layoutStorageKey);
    if (!stored) return {};
    try {
      const parsed = JSON.parse(stored) as LayoutStorage;
      return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
      localStorage.removeItem(layoutStorageKey);
      return {};
    }
  } catch {
    // Both reading the preference and removing a corrupt value can be denied.
    return {};
  }
}

export function persistLayoutPreferences(value: LayoutStorage): void {
  try {
    localStorage.setItem(layoutStorageKey, JSON.stringify(value));
  } catch {
    // Resizing still works when the browser cannot save the layout.
  }
}

function branchVisibilityStorageKey(key: string): string {
  return `${branchGraphVisibilityStoragePrefix}:${encodeURIComponent(key)}`;
}

export function readHiddenGraphRefKeys(key: string | null): Set<string> {
  if (!key) return new Set();
  try {
    const stored = localStorage.getItem(branchVisibilityStorageKey(key));
    if (!stored) {
      return new Set<string>();
    }

    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) {
      return new Set<string>();
    }

    return new Set(parsed.filter((value): value is string => typeof value === "string"));
  } catch {
    return new Set<string>();
  }
}

export function persistHiddenGraphRefKeys(key: string | null, hiddenKeys: ReadonlySet<string>): void {
  if (!key) {
    return;
  }

  try {
    localStorage.setItem(branchVisibilityStorageKey(key), JSON.stringify([...hiddenKeys]));
  } catch {
    // Graph visibility is a best-effort client preference.
  }
}
