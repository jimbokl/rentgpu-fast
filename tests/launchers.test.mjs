import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const shell = file => new URL(`../${file}`, import.meta.url);
const options = { context: 65536, maxTokens: 4096 };

async function sandbox(t, name) {
  const root = await mkdtemp(join(tmpdir(), `rentgpu-${name}-`));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "stub"));
  return {
    root,
    env: { ...process.env, PATH: `${join(root, "stub")}:${process.env.PATH}` },
    async script(file) {
      const path = join(root, basename(file));
      await writeFile(path, await readFile(shell(file)));
      return path;
    },
  };
}

test("Seppia passes the selected context and no draft model when DFlash2 is off", async t => {
  const { root, env, script } = await sandbox(t, "seppia");
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".ready"), "");
  await writeFile(join(root, "stub", "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(root, "bin", "seppia"), '#!/bin/sh\nprintf "%s\\n" "$@" > captured.args\n', { mode: 0o755 });
  const path = await script("cloud/start-cloud.sh");
  execFileSync("bash", [path, "8098", String(options.context), "off"], { env });
  let captured = "";
  for (let i = 0; i < 20 && !captured; i++) {
    captured = await readFile(join(root, "captured.args"), "utf8").catch(() => "");
    if (!captured.includes("--max-queue")) { captured = ""; await sleep(20); }
  }
  assert.match(captured, /--ctx\n65536\n/);
  assert.match(captured, /--drafter\nnone\n/);
  assert.doesNotMatch(captured, /--drafter-path/);
});

test("Strata keeps the reference profile and starts with the selected context", async t => {
  const { root, env, script } = await sandbox(t, "strata");
  for (const dir of ["bin", "control", "dflash-trial"]) await mkdir(join(root, dir));
  await writeFile(join(root, "stub", "curl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(join(root, "bin", "strata"), "", { mode: 0o755 });
  await writeFile(join(root, "control", "strata.py"), "");
  await writeFile(join(root, "dflash-trial", "df2-qwen4.pack"), "");
  const reference = await readFile(shell("strata/profile.json"), "utf8");
  await writeFile(join(root, "profile.json"), reference);
  const path = await script("strata/start-cloud.sh");
  execFileSync("bash", [path, String(options.context), "off"], { env });
  const profile = JSON.parse(await readFile(join(root, "state", "active-profile.json"), "utf8"));
  assert.equal(profile.args[profile.args.indexOf("--max-context") + 1], String(options.context));
  assert.equal(profile.drafting, "off");
  assert.equal(await readFile(join(root, "profile.json"), "utf8"), reference);
});

test("syncs the Pi model and dedicated Freehand defaults", async t => {
  const { root, env } = await sandbox(t, "clients");
  const pi = join(root, "pi");
  const run = args => execFileSync("python3", [fileURLToPath(shell("install-model.py")), ...args], { env: { ...env, HOME: root, PI_CODING_AGENT_DIR: pi } });
  run([]);
  const piFile = join(pi, "models.json");
  const config = JSON.parse(await readFile(piFile, "utf8"));
  config.providers.other = { baseUrl: "http://localhost:9000/v1" };
  await writeFile(piFile, JSON.stringify(config));
  run(["--context", String(options.context), "--max-tokens", String(options.maxTokens)]);
  const synced = JSON.parse(await readFile(piFile, "utf8"));
  const freehand = JSON.parse(await readFile(join(root, ".local", "share", "rentgpu-fast", "freehand", "data", "config.json"), "utf8"));
  assert.deepEqual(synced.providers.other, config.providers.other);
  assert.equal(synced.providers["teraferma-qwen4"].models[0].contextWindow, options.context);
  assert.equal(synced.providers["teraferma-qwen4"].models[0].maxTokens, options.maxTokens);
  assert.equal(freehand.provider, "openai-chat");
  assert.equal(freehand.context_window, options.context);
  assert.equal(freehand.max_output_tokens, options.maxTokens);
});
