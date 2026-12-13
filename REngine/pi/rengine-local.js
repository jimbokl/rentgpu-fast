// Pi on Windows. Only an explicit request for this profile can start the local server.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const model = "qwen4-35b-a3b-abliterated-q3-strata-1m";
const tools = join(process.env.SystemRoot || "C:\\Windows", "System32");
const base = "http://127.0.0.1:8098";
async function health() {
  let res;
  try {
    res = await fetch(base + "/health", {redirect: "error", signal: AbortSignal.timeout(1500)});
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return false;
    throw error;
  }
  if (res.status === 503) return false;
  const data = await res.json();
  if (data.model !== model || data.status !== "ok" || data.loaded !== true)
    throw Error("Unexpected model on port 8098");
  return true;
}

async function ensureLocal() {
  if (await health()) return;
  const {stdout} = await promisify(execFile)(join(tools, "nvidia-smi.exe"),
    ["--query-gpu=memory.free", "--format=csv,noheader,nounits"],
    {windowsHide:true, timeout:5000});
  // A concurrent request may already be loading Qwen. Never stop another GPU job.
  let child;
  if (Number(stdout.trim()) >= 21000) {
    child = spawn(join(tools, "wsl.exe"),
      ["-d","Ubuntu-24.04","--","bash","/opt/retest-qwen/active/start.sh"],
      {windowsHide:true, detached:true, stdio:"ignore"});
    let failure;
    child.once("error", err => {failure=err});
    child.unref();
    await sleep(500);
    if (failure) throw failure;
  }
  for (let i=0; i<90; i++) {
    if (await health()) return;
    if (i>=30 && (!child || child.exitCode !== null)) break;
    await sleep(1000);
  }
  throw Error("REngine could not start Qwen. Check free VRAM and the WSL launcher.");
}

export default function localQwen(pi) {
  let pending;
  pi.on("before_provider_request", async (event, ctx) => {
    if (process.platform !== "win32" || ctx.model?.provider !== "rengine-3090" ||
        ctx.model.id !== model || ctx.model.baseUrl !== base + "/v1") return;
    pending ??= ensureLocal().finally(() => {pending=undefined});
    await pending;
    return event.payload;
  });
}
