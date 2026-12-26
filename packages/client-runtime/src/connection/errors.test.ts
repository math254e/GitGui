import { describe, expect, it } from "vitest";
import { EnvironmentAuthInvalidError, EnvironmentInternalError, EnvironmentOperationForbiddenError, EnvironmentRequestInvalidError, EnvironmentResourceNotFoundError, EnvironmentScopeRequiredError } from "@gitgui/contracts/environment";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthInvalidJsonError,
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";

describe("HTTP connection error classification", () => {
  it.each([
    [new EnvironmentAuthInvalidError({ message: "invalid" }), "ConnectionBlockedError", "authentication"],
    [new EnvironmentScopeRequiredError({ message: "scope", scope: "repository:operate" }), "ConnectionBlockedError", "permission"],
    [new EnvironmentOperationForbiddenError({ message: "forbidden" }), "ConnectionBlockedError", "permission"],
    [new EnvironmentRequestInvalidError({ message: "request" }), "ConnectionBlockedError", "configuration"],
    [new EnvironmentResourceNotFoundError({ message: "missing" }), "ConnectionBlockedError", "configuration"],
    [new EnvironmentInternalError({ message: "unavailable" }), "ConnectionTransientError", "remote-unavailable"],
    [new RemoteEnvironmentAuthFetchError({ message: "offline", cause: null }), "ConnectionTransientError", "network"],
    [new RemoteEnvironmentAuthInvalidJsonError({ message: "bad response", cause: null }), "ConnectionTransientError", "remote-unavailable"],
    [new RemoteEnvironmentAuthTimeoutError("https://test.invalid", 100), "ConnectionTransientError", "timeout"],
    [new RemoteEnvironmentAuthUndeclaredStatusError("https://test.invalid", 418), "ConnectionTransientError", "remote-unavailable"],
  ] as const)("classifies %s without a trace ID", (error, tag, reason) => {
    const mapped = mapRemoteEnvironmentError(error);
    expect(mapped).toMatchObject({ _tag: tag, reason, hop: "server", via: "direct" });
    expect(mapped).not.toHaveProperty("traceId");
  });
  it("retains a supplied trace ID", () => {
    expect(mapRemoteEnvironmentError(new EnvironmentAuthInvalidError({ message: "invalid", traceId: "trace-1" })).traceId).toBe("trace-1");
  });
});
