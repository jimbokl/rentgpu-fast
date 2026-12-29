// Linux/WSL entry point, under the same experiment.lock and CUDA supervisor as Seppia.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { modelProxy } from "../../model-proxy.ts";

const run = promisify(execFile);
const probe = fileURLToPath(new URL("../../cloud/start-cloud.sh", import.meta.url));

async function number(command, args) {
  try {
    const { stdout } = await run(command, args, { timeout: 3000, maxBuffer: 1024 });
    if (/^\d{1,10}$/.test(stdout.trim())) return Number(stdout.trim());
  } catch { /* Missing telemetry keeps the registered policy. */ }
}

export function selectKv(args, freeMiB) {
  const pos = args.indexOf("--no-kv-grow");
  if (pos < 0 || !Number.isSafeInteger(freeMiB) || freeMiB < 0 || freeMiB >= 22 * 1024) return args;
  const changed = args.slice();
  changed.splice(pos, 1, "--kv-grow", "on");
  return changed;
}

export async function bindGateway(port, internal) {
  // The old native listener can leave the public port in TIME_WAIT during an upgrade.
  // Bind it before spawning Seppia, with a fresh server for each failed listen.
  for (let attempt = 0; ; attempt++) {
    const proxy = modelProxy(port, internal, 120_000, "local");
    proxy.setUnavailable("REngine запускает Qwen.");
    proxy.setAgentLimit(3);
    try {
      await proxy.listen();
      return proxy;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || attempt >= 65) throw error;
      if (!attempt) console.warn(`[rengine] port ${port} in use, waiting up to 65 s`);
      await sleep(1000);
    }
  }
}

async function start() {
  const [binary, ...args] = process.argv.slice(2);
  const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const port = Number(flag("--port"));
  const model = flag("--model-id");
  if (!binary || args[0] !== "serve" || !model || flag("--host") !== "127.0.0.1" ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw Error("Expected a loopback Seppia launcher");

  const backend = createServer();
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const internal = backend.address().port;
  let proxy, free;
  try {
    proxy = await bindGateway(port, internal);
    free = await number("/usr/lib/wsl/lib/nvidia-smi", ["--query-gpu=memory.free", "--format=csv,noheader,nounits", "-i", "0"]);
  } finally {
    backend.close();
  }

  args[args.indexOf("--port") + 1] = String(internal);
  const launch = selectKv(args, free);
  console.log(`[rengine] gateway port=${port} agents=3 free_mib=${free ?? "unknown"} kv=${launch.includes("--no-kv-grow") ? "fixed" : "grow"}`);
  const child = spawn(binary, launch, { stdio: "inherit" });
  const done = new AbortController();
  const stop = () => {
    if (done.signal.aborted) return;
    done.abort();
    proxy.close();
  };
  const terminate = () => {
    stop();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, terminate);
  child.once("error", err => { console.error("[rengine] spawn:", err.message); stop(); process.exitCode = 1; });
  child.once("exit", (code, signal) => {
    stop();
    // Exit 86 is handled by rengine_supervise, including the ten-minute cooldown.
    process.exitCode = code ?? (signal === "SIGTERM" ? 143 : 1);
  });

  async function check() {
    const { signal } = done;
    const deadline = performance.now() + 180_000;
    while (!signal.aborted) {
      if (performance.now() > deadline) throw Error("Seppia did not become ready in 180 s");
      try {
        const res = await fetch(`http://127.0.0.1:${internal}/health`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]), redirect: "error",
        });
        const health = await res.json();
        if (res.ok && health.loaded && health.model === model && health.max_context === Number(flag("--ctx"))) break;
      } catch { /* The engine has not bound the socket yet. */ }
      await sleep(250, undefined, { signal });
    }
    let previous;
    while (!signal.aborted) {
      const mib = await number("/bin/bash", [probe, "--available-mib"]);
      if (signal.aborted) return;
      if (!previous) proxy.allow(true, "seppia");
      if (mib !== undefined) proxy.sampleMemory(mib);
      const mode = proxy.activity().memoryMode ?? "unknown";
      if (mode !== previous) console.log(`[rengine] memory=${mode} available_mib=${mib ?? "unknown"}`);
      previous = mode;
      await sleep(8000, undefined, { signal });
    }
  }
  try {
    await check();
  } catch (error) {
    if (!done.signal.aborted) { terminate(); throw error; }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  start().catch(error => { console.error("[rengine] gateway:", error.message); process.exitCode = 1; });
}
