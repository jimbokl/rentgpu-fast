// Read-only audit. There is deliberately no field for prompts, replies, paths or tool input.
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { onlyThinking } from "../.pi/extensions/astra.ts";

export function emptyReport() {
  return {
    sessions: 0, outputs: 0, errors: 0, aborted: 0, malformed: 0,
    finish: {length: 0, toolUse: 0, stop: 0, other: 0},
    total: {output: 0, durationMs: 0},
    thinkingOnly: {count: 0, output: 0, durationMs: 0, afterTool: 0},
    cache: {
      afterThinkingOnly: {known: 0, zero: 0, missing: 0},
      afterOther: {known: 0, zero: 0, missing: 0}
    },
    recovery: {requested: 0, nextText: 0, nextTool: 0, nextOther: 0, missing: 0}
  };
}

export async function audit(lines, slot, report) {
  let prev, pending = false, contributed = false, lastRole;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { report.malformed++; continue; }
    const at = Date.parse(row?.timestamp);
    if (!Number.isFinite(at) || at < slot.readyAt || at > slot.stoppedAt) continue;
    if (row.type === "custom" && row.customType === "astra.recovery.v1") {
      if (pending) report.recovery.missing++;
      pending = true;
      report.recovery.requested++;
      continue;
    }
    const m = row.message;
    if (!m?.role) continue;
    const before = lastRole;
    lastRole = m.role;
    if (pending && m.role === "user") {
      report.recovery.missing++;
      pending = false;
    }
    if (m.role !== "assistant") continue;
    if (m.provider !== "rentgpu-seppia-dflash2") {
      prev = undefined;
      if (pending) report.recovery.missing++;
      pending = false;
      continue;
    }
    if (!contributed) { report.sessions++; contributed = true; }
    if (pending) {
      if (m.stopReason === "toolUse" && m.content?.some(c=>c.type === "toolCall")) report.recovery.nextTool++;
      else if (m.stopReason === "stop" && m.content?.some(c=>c.type === "text" && c.text?.trim())) report.recovery.nextText++;
      else report.recovery.nextOther++;
      pending = false;
    }
    if (m.stopReason === "error") { report.errors++; continue; }
    if (m.stopReason === "aborted") { report.aborted++; prev = undefined; continue; }
    if (!(m.usage?.output > 0)) continue;
    report.outputs++;
    const key = ["stop","length","toolUse"].includes(m.stopReason) ? m.stopReason : "other";
    report.finish[key]++;
    report.total.output += m.usage.output;
    report.total.durationMs += m.durationMs ?? 0;
    if (prev !== undefined) {
      const bucket = prev ? report.cache.afterThinkingOnly : report.cache.afterOther;
      if (Number.isFinite(m.usage.cacheRead)) {
        bucket.known++;
        if (m.usage.cacheRead === 0) bucket.zero++;
      } else bucket.missing++;
    }
    prev = onlyThinking(m);
    if (prev) {
      report.thinkingOnly.count++;
      report.thinkingOnly.output += m.usage.output;
      report.thinkingOnly.durationMs += m.durationMs ?? 0;
      if (before === "toolResult") report.thinkingOnly.afterTool++;
    }
  }
  if (pending) report.recovery.missing++;
}

async function main() {
  const id = process.argv[2];
  const slots = JSON.parse(execFileSync("bb", ["tera-qwen-slot","history"], {encoding:"utf8"}));
  const slot = slots.filter(s=>s.engine==="seppia-dflash2" && s.readyAt && s.stoppedAt &&
    (!id || String(s.id) === id)).sort((a,b)=>b.stoppedAt-a.stoppedAt)[0];
  if (!slot) throw Error("Нет завершённой аренды Seppia с таким ID в локальной истории BB.");
  const report = emptyReport();
  const root = join(homedir(),".bb/plugins/provider-pi/bridge-data/sessions");
  for (const entry of await readdir(root,{withFileTypes:true})) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const path = join(root,entry.name);
    if ((await stat(path)).mtimeMs < slot.readyAt) continue;
    await audit(createInterface({input:createReadStream(path),crlfDelay:Infinity}),slot,report);
  }
  console.log(JSON.stringify({slot:slot.id,...report},null,2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
