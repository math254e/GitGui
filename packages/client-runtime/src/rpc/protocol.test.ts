import { STASH_FEATURE_METHOD_NAMES } from "@gitgui/contracts";
import { describe, expect, it } from "@effect/vitest";

import { WS_METHOD_NAMES, WS_METHODS } from "./protocol.ts";

describe("the GitGui RPC protocol", () => {
  it("includes exactly the seven stash feature methods in the accepted registry", () => {
    expect(STASH_FEATURE_METHOD_NAMES).toEqual([
      "git.stash.push_selected", "git.stash.apply", "git.stash.pop_target", "git.stash.drop",
      "git.stash.branch", "git.stash.files", "git.stash.file_diff",
    ]);
    for (const method of STASH_FEATURE_METHOD_NAMES) expect(WS_METHOD_NAMES).toContain(method);
  });

  it("names every method once", () => {
    const named = Object.values(WS_METHODS);
    expect(new Set(named).size).toBe(named.length);
    expect(named.sort()).toEqual([...WS_METHOD_NAMES].sort());
  });
});
