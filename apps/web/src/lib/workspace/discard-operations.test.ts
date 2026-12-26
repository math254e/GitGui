import { describe, expect, it } from "vitest";
import { discardFailureNotice } from "./discard-operations";

describe("discard rejection notices", () => {
  it.each([
    "unauthorized", "authentication_required", "forbidden", "invalid_request", "invalid_params",
    "method_not_found", "repository_not_configured", "repository_not_found", "server_busy",
  ])("recognizes %s before the mutation starts", (code) => {
    const error = { code, message: "Rejected" };
    for (const caught of [error, { error }]) {
      expect(discardFailureNotice(caught)).toEqual({ uncertain: false, title: "Discard failed", description: "Rejected" });
    }
  });

  it.each(["unsupported_method", "not_implemented", "stash_target_changed", "stale_stash", "future_error"])(
    "keeps %s uncertain for discard", (code) => {
      expect(discardFailureNotice({ error: { code, message: "No receipt" } })).toMatchObject({
        uncertain: true, title: "Discard completion is unknown", description: expect.stringContaining("Discard was not replayed"),
      });
    },
  );

  it("preserves a string diagnostic from an unrecognized envelope", () => {
    expect(discardFailureNotice({ error: "No receipt" })).toMatchObject({
      uncertain: true, description: expect.stringContaining("No receipt"),
    });
  });
});
