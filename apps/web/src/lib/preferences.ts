const branchSwitchMergeStorageKey = "gitgui.branchSwitch.merge.v1";
const projectsLocationStorageKey = "gitgui.projectsLocation.v1";

export function readBranchSwitchMergePreference() {
  try {
    return localStorage.getItem(branchSwitchMergeStorageKey) === "true";
  } catch {
    return false;
  }
}

export function writeBranchSwitchMergePreference(enabled: boolean) {
  try {
    localStorage.setItem(branchSwitchMergeStorageKey, String(enabled));
  } catch {
    // Preferences are best-effort and must not affect repository operations.
  }
}

export function readProjectsLocationPreference(): string {
  try {
    return localStorage.getItem(projectsLocationStorageKey)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function writeProjectsLocationPreference(location: string) {
  try {
    const value = location.trim();
    if (value) {
      localStorage.setItem(projectsLocationStorageKey, value);
    } else {
      localStorage.removeItem(projectsLocationStorageKey);
    }
  } catch {
    // Preferences are best-effort and must not affect repository operations.
  }
}
