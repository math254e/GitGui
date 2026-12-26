import { describe, expect, it } from "vitest";
import type { CommitFile, RepositorySnapshot } from "@gitgui/contracts";
import { buildFileDiffRequestKey, buildFileDiffSelectionKey } from "./file-diff-request-key";

const snapshot = { status: { headOid: "head" } } as RepositorySnapshot;
const file = { path: "src/open.ts", status: " M" } as CommitFile;
const commit = { hash: "commit", parents: ["parent"], author: "A", timestamp: 0, message: "Selected commit" };
const moved = { ...snapshot, status: { ...snapshot.status, headOid: "changed" } };

describe("file diff request key", () => {
  it("changes when the selected file content revision changes", () => {
    const before = buildFileDiffRequestKey("repo", snapshot, "workingTree", null, file, 0);
    const after = buildFileDiffRequestKey("repo", snapshot, "workingTree", null, file, 1);
    expect(after).not.toBe(before);
    expect(buildFileDiffRequestKey("repo", structuredClone(snapshot), "workingTree", null, { ...file }, 1)).toBe(after);
  });

  it.each(["workingTree", "staged"] as const)("tracks HEAD and file status for %s", (source) => {
    const key = buildFileDiffRequestKey("repo", snapshot, source, null, file);
    expect(buildFileDiffRequestKey("repo", moved, source, null, file)).not.toBe(key);
    expect(buildFileDiffRequestKey("repo", snapshot, source, null, { ...file, status: "MM" })).not.toBe(key);
  });

  it("tracks the compared commit and working file independently of live HEAD", () => {
    const key = buildFileDiffRequestKey("repo", snapshot, "commitWorkingTree", commit, file);
    expect(buildFileDiffRequestKey("repo", moved, "commitWorkingTree", commit, file)).toBe(key);
    expect(buildFileDiffRequestKey("repo", snapshot, "commitWorkingTree", { ...commit, hash: "other" }, file)).not.toBe(key);
    expect(buildFileDiffRequestKey("repo", snapshot, "commitWorkingTree", commit, { ...file, status: "D" })).not.toBe(key);
    expect(buildFileDiffRequestKey("repo", snapshot, "commitWorkingTree", commit, file, 1)).not.toBe(key);
  });

  it("tracks the first parent and ignores live HEAD and revisions for immutable commit diffs", () => {
    const key = buildFileDiffRequestKey("repo", snapshot, "commit", commit, file);
    expect(buildFileDiffRequestKey("repo", moved, "commit", commit, file, 9)).toBe(key);
    expect(buildFileDiffRequestKey("repo", snapshot, "commit", { ...commit, parents: [] }, file)).not.toBe(key);
  });

  it("keeps the same document selected when its status changes, and isolates paths and diff sources", () => {
    const selected = buildFileDiffSelectionKey("repo", "workingTree", null, file);
    expect(buildFileDiffSelectionKey("repo", "workingTree", null, { ...file, status: "MM" })).toBe(selected);
    expect(buildFileDiffSelectionKey("repo", "staged", null, file)).not.toBe(selected);
    expect(buildFileDiffSelectionKey("other-repo", "workingTree", null, file)).not.toBe(selected);
    expect(buildFileDiffSelectionKey("repo", "workingTree", null, { ...file, path: "other.ts" })).not.toBe(selected);
  });
});

it.each(["workingTree", "staged", "commit", "commitWorkingTree"] as const)(
  "isolates %s content and reviews across hosts with matching repository IDs",
  (source) => {
    const selection = (env: string) => buildFileDiffSelectionKey("repo", source, null, file, null, env);
    const request = (env: string) => buildFileDiffRequestKey("repo", snapshot, source, null, file, 0, null, env);
    expect(selection("first")).not.toBe(selection("second"));
    expect(request("first")).not.toBe(request("second"));
  },
);
