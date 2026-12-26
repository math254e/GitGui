import type { ChildProcessWithoutNullStreams } from "node:child_process";

const readyPrefix = "GITGUI_SERVER_READY=";

export function waitForServerUrl(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => finish(new Error("Isolated server readiness timed out.")), timeoutMs);
    const finish = (result: string | Error) => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      child.off("error", finish);
      // Keep draining the pipe once the one-shot readiness reader is gone.
      child.stdout.resume();
      if (typeof result === "string") resolve(result);
      else reject(result);
    };
    const onExit = () => finish(new Error("Isolated server exited before readiness."));
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith(readyPrefix)) continue;
        try {
          const ready = JSON.parse(line.slice(readyPrefix.length));
          if (typeof ready?.address === "string" && ready.address) return finish(`http://${ready.address}`);
        } catch { /* Do not echo server output on a malformed readiness line. */ }
        return finish(new Error("Invalid isolated server readiness message."));
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", finish);
  });
}
