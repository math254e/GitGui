/**
 * Vendored from T3 Code (`packages/client-runtime/src/connection/routes.test.ts`).
 *
 * Upstream: t3code @ 1688f965682d331da16a8c39f049592361f69c8d
 * (`v0.1.2-nightly.20261021.3473`).
 *
 * Divergences from upstream:
 * - The T3 Connect route and the GitHub routing trust cases are gone: GitGui
 *   has no relay and no source-control routing.
 * - Verify transport eligibility against a shared grant, canonical origin
 *   matching, unusable advertisements, and changes to explicit network hints.
 */
import { EnvironmentId } from "@gitgui/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { BearerConnectionTarget } from "./model.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabel,
  credentialConnectionId,
  entryWithRoutes,
  findRouteToSameAddress,
  insertRoute,
  mergeLearnedRoutes,
  routeEntry,
  routesAfterRemoving,
  sendsTokenInClear,
  upsertRoute,
  usableRoutes,
} from "./routes.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const LAN = direct("lan", "http://192.168.1.10:3773/");
const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const PUBLIC = direct("public", "https://desk.example.com/");

function learned(id: string, httpBaseUrl: string): ConnectionRoute {
  const route = direct(id, httpBaseUrl);
  const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
  return {
    target: route.target,
    profile: Option.some(new BearerConnectionProfile({ ...profile, learned: true })),
  };
}

describe("connection routes", () => {
  it("classifies direct routes by address", () => {
    expect(connectionRouteKind(LAN)).toBe("lan");
    // Tailscale, Cloudflare WARP and Mesh, and other VPNs share 100.64.0.0/10.
    expect(connectionRouteKind(direct("ip", "http://100.101.102.103:3773/"))).toBe("vpn");
    expect(connectionRouteLabel(direct("mesh", "http://100.96.0.1:3773/"))).toBe("VPN");
    expect(connectionRouteKind(TAILNET)).toBe("tailnet");
    expect(connectionRouteKind(PUBLIC)).toBe("public");
    expect(connectionRouteKind(direct("lo", "http://127.0.0.1:3773/"))).toBe("loopback");
    expect(connectionRouteKind(direct("ts6", "http://[fd7a:115c:a1e0::1]:3773/"))).toBe("tailnet");
    expect(connectionRouteLabel(TAILNET)).toBe("Tailscale");
  });

  it("places a new route after faster kinds", () => {
    expect(insertRoute([TAILNET], LAN)).toEqual([LAN, TAILNET]);
    expect(insertRoute([LAN, TAILNET], PUBLIC)).toEqual([LAN, TAILNET, PUBLIC]);
  });

  it("keeps a user's order when a saved route is replaced", () => {
    const repaired = direct("lan", "http://192.168.1.11:3773/");
    expect(upsertRoute([TAILNET, LAN], repaired)).toEqual([TAILNET, repaired]);
  });

  it("uses the same canonical HTTP origin for pairing and learning", () => {
    const saved = direct("one", "https://Office:443/");
    const malformed = direct("broken", "not a URL");
    const same = direct("two", "https://office");
    expect(findRouteToSameAddress([malformed, saved], same)).toBe(saved);
    expect(findRouteToSameAddress([malformed], malformed)).toBeUndefined();
    expect(findRouteToSameAddress([saved], direct("port", "https://office:8443"))).toBeUndefined();
    expect(mergeLearnedRoutes({
      entry: { ...saved, alternateRoutes: [malformed], enabled: true },
      activeRoute: saved,
      reported: [{ httpBaseUrl: "https://office/" }, { httpBaseUrl: "invalid" }],
      allowInsecure: true,
    })).toBeNull();
  });
});

describe("learned routes", () => {
  const bearerOnly: ConnectionCatalogEntry = {
    target: LAN.target,
    profile: LAN.profile,
    enabled: true,
  };
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;
  const profileOf = (route: ConnectionRoute) => Option.getOrThrow(route.profile);

  it("learns a LAN address the server reports, borrowing the paired token", () => {
    const routes = mergeLearnedRoutes({
      entry: bearerOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "http://192.168.1.11:3773/" }],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual([
      "lan",
      `learned:${ENVIRONMENT_ID}:http://192.168.1.11:3773@lan`,
    ]);
    expect(profileOf(routes![1]!)).toMatchObject({
      learned: true,
      wsBaseUrl: "ws://192.168.1.11:3773/",
    });
  });

  it("labels a learned address Tailscale only while the server reports it as tailnet", () => {
    const routes = mergeLearnedRoutes({
      entry: bearerOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "http://desk.tail1234.ts.net:3773/", kind: "tailnet" }],
      allowInsecure: true,
    });
    const learnedRoute = routes!.find((route) =>
      connectionRouteId(route.target).startsWith("learned:"),
    );
    expect(profileOf(learnedRoute!)).toMatchObject({ network: "tailscale" });
    const reported = [{ httpBaseUrl: "http://desk.tail1234.ts.net:3773/" }];
    const corrected = mergeLearnedRoutes({
      entry: entryWithRoutes(bearerOnly, routes!),
      activeRoute: LAN,
      reported,
      allowInsecure: true,
    });
    expect(ids(corrected)).toEqual(ids(routes));
    const updated = corrected![1]!;
    expect(connectionRouteKind(updated)).toBe("tailnet");
    expect(profileOf(updated)).not.toHaveProperty("network");
    expect(profileOf(updated)).toMatchObject({ learned: true, wsBaseUrl: "ws://desk.tail1234.ts.net:3773/" });
    expect(mergeLearnedRoutes({
      entry: entryWithRoutes(bearerOnly, corrected!),
      activeRoute: LAN,
      reported,
      allowInsecure: true,
    })).toBeNull();
  });

  it("never learns loopback, IPv4-mapped loopback or wildcard bind addresses", () => {
    const routes = mergeLearnedRoutes({
      entry: bearerOnly,
      activeRoute: LAN,
      reported: [
        "http://127.0.0.1:3773/", "https://[::1]/", "http://localhost/",
        "http://0.0.0.0:3773/", "http://[::]/", "https://[::ffff:0.0.0.0]/",
        "https://[::ffff:7f00:1]/", "http://[::ffff:127.255.0.2]/",
      ].map((httpBaseUrl) => ({ httpBaseUrl })),
      allowInsecure: true,
    });
    expect(routes).toBeNull();
    const remote = mergeLearnedRoutes({
      entry: bearerOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://[::ffff:192.168.1.1]/" }],
      allowInsecure: true,
    });
    expect(ids(remote)).toEqual(["lan", `learned:${ENVIRONMENT_ID}:https://[::ffff:c0a8:101]@lan`]);
  });

  it("skips plain HTTP from an HTTPS page", () => {
    const routes = mergeLearnedRoutes({
      entry: bearerOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "http://192.168.1.12:3773/" }],
      allowInsecure: false,
    });
    expect(routes).toBeNull();
  });

  it("keeps a token paired over HTTPS off plain HTTP addresses outside the tailnet", () => {
    const httpsRoute = direct("secure", "https://desk.example.com/");
    const borrowed = learned("learned:x@secure", "http://192.168.1.13:3773/");
    expect(sendsTokenInClear([httpsRoute, borrowed], borrowed)).toBe(true);
    expect(
      usableRoutes({
        target: httpsRoute.target,
        profile: httpsRoute.profile,
        alternateRoutes: [borrowed],
        enabled: true,
      }),
    ).toEqual([httpsRoute]);
  });

  it("checks saved, learned and newly reported HTTP routes against the latest grant", () => {
    const previous = learned("learned:x@lan", "http://192.168.1.13:3773/");
    const saved = [LAN, previous, PUBLIC];
    const secure = entryWithRoutes({ ...bearerOnly, credentialSourceId: "public" }, saved);
    expect(usableRoutes(secure)).toEqual([PUBLIC]);
    expect(sendsTokenInClear(saved, LAN, undefined, secure.credentialSourceId)).toBe(true);
    expect(routeEntry(secure, LAN).credentialSourceId).toBe("public");
    const updated = mergeLearnedRoutes({
      entry: secure,
      activeRoute: PUBLIC,
      reported: [
        { httpBaseUrl: "http://192.168.1.13:3773/" },
        { httpBaseUrl: "http://192.168.1.14:3773/" },
        { httpBaseUrl: "http://100.64.1.1:3773/", kind: "tailnet" },
      ],
      allowInsecure: true,
    });
    expect(ids(updated)).toEqual(["lan", `learned:${ENVIRONMENT_ID}:http://100.64.1.1:3773@public`, "public"]);
    expect(ids(usableRoutes(entryWithRoutes(secure, updated!)))).toEqual([
      `learned:${ENVIRONMENT_ID}:http://100.64.1.1:3773@public`, "public",
    ]);
    expect(usableRoutes({ ...secure, credentialSourceId: "lan" })).toEqual(saved);
    expect(usableRoutes(entryWithRoutes(secure, [LAN, previous]))).toEqual([]);
    expect(usableRoutes(entryWithRoutes(bearerOnly, saved))).toEqual([PUBLIC]);
  });

  it("does not allow a loopback, tailnet or VPN pairing to authorize cleartext LAN routes", () => {
    for (const address of ["http://[::ffff:7f00:1]/", "http://desk.ts.net/", "http://100.96.0.1/"]) {
      const paired = direct("private", address);
      const entry = entryWithRoutes({ ...bearerOnly, credentialSourceId: "private" }, [LAN, paired]);
      expect(usableRoutes(entry)).toEqual([paired]);
      expect(mergeLearnedRoutes({
        entry,
        activeRoute: paired,
        reported: [{ httpBaseUrl: "http://192.168.1.15:3773/" }],
        allowInsecure: true,
      })).toBeNull();
    }
  });

  it("removes learned routes along with the route whose credential they borrow", () => {
    const learnedRoute = learned("learned:x@lan", "http://192.168.1.14:3773/");
    expect(credentialConnectionId("learned:x@lan")).toBe("lan");
    expect(credentialConnectionId("learned:legacy")).toBe("learned:legacy");
    expect(routesAfterRemoving([LAN, learnedRoute], "lan")).toEqual([]);
  });
});
