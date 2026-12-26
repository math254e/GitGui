// Adapted from T3 Code 70cd258d8aac43ea57494527b00bf36de3efa6c0 SSH config/auth/command tests; see docs/ssh-primitives.md.
// Includes the 46aa37b106 quoted Include regression and GitGui askpass refusal checks.
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverSshHosts, resolveSshConfigIncludePattern } from "./config.js";
import { baseSshArgs, buildSshHostSpec, parseSshResolveOutput, remoteStateKey } from "./command.js";
import { buildSshAskpassHelperDescriptor, ensureSshAskpassHelpers } from "./auth.js";
import { HostProcessPlatform } from "./platform.js";

describe("SSH primitives", () => {
  it("discovers multiple aliases through includes and ignores patterns and hashed hosts", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "gitgui-ssh-test-"));
    try {
      await fs.mkdir(path.join(home, ".ssh", "config.d"), { recursive: true });
      await fs.writeFile(path.join(home, ".ssh", "config"), "Host first second * !bad\nInclude config.d/*.conf\n");
      await fs.writeFile(path.join(home, ".ssh", "config.d", "a.conf"), "Host third\nInclude config\n");
      await fs.writeFile(path.join(home, ".ssh", "known_hosts"), "|1|hash|key ssh-ed25519 AAA\n[known]:2222 ssh-ed25519 AAA\n");
      const hosts = await Effect.runPromise(discoverSshHosts({ homeDir: home }).pipe(Effect.provide(NodeServices.layer)));
      expect(hosts.map(h => h.alias)).toEqual(["first", "known", "second", "third"]);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it("follows quoted and escaped Includes and resolves nested paths under the user's .ssh", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "gitgui-ssh-test-"));
    try {
      const ssh = path.join(home, ".ssh");
      const team = path.join(ssh, "team files");
      await fs.mkdir(team, { recursive: true });
      await fs.writeFile(path.join(ssh, "config"), [
        'Host=base "" * !excluded # ignored',
        'Include = "team files/work#1=a.conf" escaped\\ space.conf # ignored.conf',
        'Include "" missing/*.conf',
        'Host skipped "unterminated',
      ].join("\n"));
      await fs.writeFile(path.join(team, "work#1=a.conf"), "Host quoted\nInclude 'nested file.conf'\n");
      await fs.writeFile(path.join(ssh, "escaped space.conf"), "Host escaped\n");
      await fs.writeFile(path.join(ssh, "nested file.conf"), "Host nested\n");
      await fs.writeFile(path.join(ssh, "ignored.conf"), "Host ignored\n");
      const hosts = await Effect.runPromise(discoverSshHosts({ homeDir: home }).pipe(Effect.provide(NodeServices.layer)));
      expect(hosts.map(h => h.alias)).toEqual(["base", "escaped", "nested", "quoted"]);
      const pattern = resolveSshConfigIncludePattern("nested file.conf", team, home);
      expect(await Effect.runPromise(pattern.pipe(Effect.provide(NodeServices.layer)))).toBe(path.join(ssh, "nested file.conf"));
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === "win32")("does not normalize away a missing directory in a literal POSIX Include", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "gitgui-ssh-test-"));
    try {
      await fs.mkdir(path.join(home, ".ssh"));
      await fs.writeFile(path.join(home, "hidden.conf"), "Host hidden\n");
      await fs.writeFile(path.join(home, ".ssh", "config"), `Include "${home}/missing/../hidden.conf"\n`);
      const hosts = await Effect.runPromise(discoverSshHosts({ homeDir: home }).pipe(Effect.provide(NodeServices.layer)));
      expect(hosts).toEqual([]);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it("preserves the alias and identity override, and hashes the full key", () => {
    const target = { ...parseSshResolveOutput("jump-alias", "hostname actual.example\nuser alice\nport 2222\n"), identityFile: "C:/my keys/id" };
    expect(buildSshHostSpec(target)).toBe("alice@jump-alias");
    expect(baseSshArgs(target)).toContain("C:/my keys/id");
    expect(remoteStateKey(target)).toHaveLength(64);
    expect(remoteStateKey(target)).not.toBe(remoteStateKey({ ...target, identityFile: "another" }));
    expect(() => buildSshHostSpec({ ...target, alias: "-oProxyCommand=bad" })).toThrow();
  });
  it("generates Windows and POSIX askpass helpers that refuse host trust questions", async () => {
    const descriptor = (directory: string, platform: NodeJS.Platform) => Effect.runPromise(
      buildSshAskpassHelperDescriptor({ directory }).pipe(Effect.provide(NodeServices.layer), Effect.provideService(HostProcessPlatform, platform)),
    );
    const windows = await descriptor("C:\\test\\", "win32");
    expect(windows.launcherPath).toBe("C:\\test\\ssh-askpass.cmd");
    expect(windows.files.find(file => file.path === windows.launcherPath)?.contents).toContain('"%~dp0ssh-askpass.ps1" %*');
    expect(windows.files.find(file => file.path === "C:\\test\\ssh-askpass.ps1")?.contents)
      .toContain('if ($args[0] -match "yes/no|fingerprint|authenticity of host") { exit 1 }');
    const posix = await descriptor("/test", "linux");
    expect(posix.files.find(file => file.path === posix.launcherPath)?.contents)
      .toContain('case "$1" in *"yes/no"*|*"fingerprint"*|*"authenticity of host"*) exit 1 ;; esac');
  });
  it.skipIf(process.platform === "win32")("sets owner-only permissions for new and existing POSIX askpass helpers", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gitgui-askpass-test-"));
    try {
      const install = () => Effect.runPromise(ensureSshAskpassHelpers({ directory }).pipe(Effect.provide(NodeServices.layer)));
      const launcher = await install();
      expect((await fs.stat(launcher)).mode & 0o777).toBe(0o700);
      await fs.chmod(launcher, 0o600);
      await install();
      expect((await fs.stat(launcher)).mode & 0o777).toBe(0o700);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
});
