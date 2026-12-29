import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const shell = file => new URL(`../${file}`, import.meta.url);
const options = { context: 65536, maxTokens: 4096 };

// The developer's local inference server may already be listening on 8098.
async function unusedPort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = String(listener.address().port);
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function sandbox(t, name) {
  const root = await mkdtemp(join(tmpdir(), `rentgpu-${name}-`));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "stub"));
  return {
    root,
    env: { ...process.env, PATH: `${join(root, "stub")}:${process.env.PATH}` },
    async stub(command, body) {
      await writeFile(join(root, "stub", command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    },
    async script(file) {
      const path = join(root, basename(file));
      await writeFile(path, await readFile(shell(file)));
      return path;
    },
  };
}

async function setupSandbox(t, engine, weightsDir) {
  const { root, env, script, stub } = await sandbox(t, engine);
  env.RENTGPU_WEIGHTS_DIR = weightsDir ?? join(root, "shared");
  const prepare = await script(`${engine}/prepare-cloud.sh`);
  const setup = await script(`${engine}/setup-cloud.sh`);
  await script("shared-weights.sh");
  await stub("flock", "exit 0");
  await stub("timeout", 'shift\nexec "$@"');
  await stub("sha256sum", "exit 0");
  await stub("nvidia-smi", "printf '8.9\\n'");
  await stub("curl", `set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output) output=$2; shift ;;
    https:*) printf '%s\\n' "$1" >> downloads.log ;;
  esac
  shift
done
touch "$output"`);
  await stub("apt-get", "exit 77");
  return { root, env, prepare, setup, stub };
}

test("Seppia prepares shared weights with no draft and fetches the pinned draft only when enabled", async t => {
  const { root, env, prepare, stub } = await setupSandbox(t, "cloud");
  await writeFile(join(root, "shard-sizes.txt"), "10 20\n");
  await stub("python3", 'printf "%s\\n" "$2" >> downloads.log\ntouch "$3"');
  await stub("gzip", `printf '%s\\n' '#!/bin/sh' 'exit 0'`);
  await stub("ldd", "exit 0");
  execFileSync("bash", [prepare, "off"], { env });
  assert.equal(await readFile(join(root, ".ready"), "utf8"), "off\n");
  const offLog = await readFile(join(root, "downloads.log"), "utf8");
  assert.equal((offLog.match(/\.gguf/g) ?? []).length, 2);
  assert.doesNotMatch(offLog, /RadixArk/);
  execFileSync("bash", [prepare, "dflash2"], { env });
  assert.equal(await readFile(join(root, ".ready"), "utf8"), "dflash2\n");
  const onLog = (await readFile(join(root, "downloads.log"), "utf8")).slice(offLog.length);
  assert.doesNotMatch(onLog, /\.gguf/);
  assert.match(onLog, /RadixArk.+\/resolve\/[a-f0-9]{40}\/model\.safetensors/);
});

test("Astra upgrades old ready markers and dispatches SM86 without accepting multiple GPUs", async t => {
  const { root, env, prepare, stub } = await setupSandbox(t, "cloud");
  await writeFile(join(root, "runtime-compat.sh"), await readFile(shell("cloud/runtime-compat.sh")));
  await writeFile(join(root, ".ready"), "dflash2\n");
  await writeFile(join(root, "shard-sizes.txt"), "10 20\n");
  await stub("nvidia-smi", "echo 8.6");
  await stub("python3", 'touch "$3"');
  await stub("gzip", `printf '%s\\n' '#!/bin/sh' 'exit 0'`);
  await stub("ldd", "exit 0");
  await stub("getconf", 'echo "glibc 2.39"');
  execFileSync("bash", [prepare, "dflash2", "context"], { env });
  assert.equal(await readFile(join(root, ".ready"), "utf8"), "astra-s4\n");
  assert.match(await readFile(join(root, "downloads.log"), "utf8"), /seppia-sm86-linux-x86_64\.gz/);
  await stub("nvidia-smi", "printf '8.6\\n8.9\\n'");
  await rm(join(root, ".ready"));
  assert.throws(() => execFileSync("bash", [prepare, "dflash2", "context"], { env, stdio: "pipe" }));
});

test("the fixed Seppia profile verifies its runtime and isolates newer libraries on Ubuntu 22.04", async t => {
  const { root, env, prepare, stub } = await setupSandbox(t, "cloud");
  await writeFile(join(root, "runtime-compat.sh"), await readFile(shell("cloud/runtime-compat.sh")));
  await writeFile(join(root, "shard-sizes.txt"), "10 20\n");
  await stub("python3", 'touch "$3"');
  await stub("gzip", `printf '%s\\n' '#!/bin/sh' 'exit 0'`);
  await stub("sha256sum", 'case "$3" in runtime*.sha256) printf "%s\\n" "$3" >> manifests.log ;; esac');
  await stub("getconf", 'printf "%s\\n" "glibc 2.35"');
  await stub("dpkg", "exit 0");
  await stub("mv", 'if [ "$1" = -T ]; then shift; fi\nexec /bin/mv "$@"');
  await stub("dpkg-deb", `set -eu
lib="$3/usr/lib/x86_64-linux-gnu"
mkdir -p "$lib"
printf '%s\\n' '#!/bin/sh' 'exit 0' > "$lib/ld-linux-x86-64.so.2"
chmod 755 "$lib/ld-linux-x86-64.so.2"`);
  execFileSync("bash", [prepare, "dflash2", "context"], { env });
  const downloads = await readFile(join(root, "downloads.log"), "utf8");
  assert.match(downloads, /seppia-astra-s4-cuda128-v1\/seppia-sm89-linux-x86_64\.gz/);
  assert.equal((downloads.match(/archive\.ubuntu\.com/g) ?? []).length, 3);
  assert.equal(await readFile(join(root, "manifests.log"), "utf8"), "runtime-context.sha256\n");
  assert.match(await readFile(join(root, "bin", "seppia"), "utf8"), /noble-runtime[\s\S]*seppia\.elf/);
});

test("Strata waits for source extraction and builds without downloading or converting a draft pack", async t => {
  const { root, env, prepare, setup, stub } = await setupSandbox(t, "strata");
  const cuda = join(root, "cuda-12.8");
  await mkdir(join(cuda, "bin"), { recursive: true });
  await writeFile(join(cuda, "bin", "nvcc"), "", { mode: 0o755 });
  const script = await readFile(setup, "utf8");
  await writeFile(setup, script.replaceAll("/usr/local/cuda-12.8", cuda));
  for (const command of ["ninja", "g++", "git"]) await stub(command, "exit 0");
  await stub("tar", `set -eu
case "$4" in
  source)
    mkdir -p source/engine
    touch source/engine/CMakeLists.txt
    sleep 0.1
    touch source/extraction-finished ;;
  control)
    touch control/strata.py ;;
  *) exit 1 ;;
esac`);
  await stub("cmake", `set -eu
test -f source/extraction-finished
if [ "$1" = "--build" ]; then
  printf '%s\\n' '#!/bin/sh' 'exit 0' > build/strata
fi`);
  await stub("python3", 'printf "%s\\n" "$1" >> conversions.log');
  await stub("stat", "printf 18873957504");
  await stub("nproc", "printf 2");
  execFileSync("bash", [prepare, "off"], { env });
  assert.equal(await readFile(join(root, ".ready"), "utf8"), "off\n");
  assert.doesNotMatch(await readFile(join(root, "downloads.log"), "utf8"), /RadixArk/);
  const converts = await readFile(join(root, "conversions.log"), "utf8");
  assert.match(converts, /qwen4_split_gguf\.py/);
  assert.doesNotMatch(converts, /dflash2_pack/);

  const seppia = await setupSandbox(t, "cloud", env.RENTGPU_WEIGHTS_DIR);
  await writeFile(join(seppia.root, "shard-sizes.txt"), "10 20\n");
  await seppia.stub("python3", 'printf "%s\\n" "$2" >> downloads.log\ntouch "$3"');
  await seppia.stub("gzip", `printf '%s\\n' '#!/bin/sh' 'exit 0'`);
  await seppia.stub("ldd", "exit 0");
  execFileSync("bash", [seppia.prepare, "off"], { env: seppia.env });
  assert.doesNotMatch(await readFile(join(seppia.root, "downloads.log"), "utf8"), /\.gguf/);
  for (const suffix of ["00001", "00002"]) {
    const file = `model/UD-Q3_K_XL/Qwen4-35B-A3B-abliterated-UD-Q3_K_XL-${suffix}-of-00002.gguf`;
    const [strataFile, seppiaFile] = await Promise.all([stat(join(root, file)), stat(join(seppia.root, file))]);
    assert.equal(strataFile.ino, seppiaFile.ino);
    assert.equal(strataFile.dev, seppiaFile.dev);
  }

  await stub("cmake", "exit 12");
  assert.throws(() => execFileSync("bash", [prepare, "dflash2"], { env }));
  assert.match(await readFile(join(root, "setup.failed"), "utf8"), /Ошибка сборки Strata/);
  assert.equal(await readFile(join(root, ".ready"), "utf8"), "off\n");
});

test("publishes only validated weights and retries a corrupted shared file", async t => {
  const { root, env, script, stub } = await sandbox(t, "weights-checksum");
  const helper = await script("shared-weights.sh");
  await stub("flock", `exec python3 -c 'import fcntl, sys; fcntl.flock(int(sys.argv[1]), fcntl.LOCK_EX)' "$1"`);
  const hash = createHash("sha256").update("verified fixture").digest("hex");
  const cache = join(root, "shared");
  const weight = join(cache, hash, "model.gguf");
  const code = `set -Eeuo pipefail
source "$1"
weight_downloader=seppia
verify() { printf '%s  %s\\n' "$2" "$1" | shasum -a 256 -c --status; }
fetch() {
  printf '%s\\n' attempted >> requests.log
  sleep 0.1
  printf '%s' "$WEIGHT_FIXTURE" > "$2.part"
  verify "$2.part" "$3" && mv -- "$2.part" "$2"
}
fetch_weight https://example.invalid/model "$2" "$3"
`;
  const run = (target, payload) => promisify(execFile)("bash", ["-c", code, "test-weights", helper, target, hash],
    { cwd: root, env: { ...env, RENTGPU_WEIGHTS_DIR: cache, WEIGHT_FIXTURE: payload } });
  const first = "strata/model.gguf";
  const second = "seppia/model.gguf";
  await assert.rejects(run(first, "bad fixture"));
  await assert.rejects(stat(weight), { code: "ENOENT" });
  await assert.rejects(stat(join(root, first)), { code: "ENOENT" });
  await run(first, "verified fixture");
  await writeFile(weight, "corrupt shared file");
  await Promise.all([run(first, "verified fixture"), run(second, "verified fixture")]);
  assert.equal((await readFile(join(root, "requests.log"), "utf8")).trim().split("\n").length, 3);
  assert.equal(await readFile(weight, "utf8"), "verified fixture");
  assert.equal(await readFile(join(root, second), "utf8"), "verified fixture");
});

test("Seppia passes the selected context and no draft model when DFlash2 is off", async t => {
  const { root, env, script } = await sandbox(t, "seppia");
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".ready"), "");
  await writeFile(join(root, "stub", "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(root, "bin", "seppia"), '#!/bin/sh\nprintf "%s\\n" "$@" > captured.args\n', { mode: 0o755 });
  const path = await script("cloud/start-cloud.sh");
  execFileSync("bash", [path, await unusedPort(), String(options.context), "off"], { env });
  let captured = "";
  for (let i = 0; i < 150 && !captured; i++) {
    captured = await readFile(join(root, "captured.args"), "utf8").catch(() => "");
    if (!captured.includes("--max-queue")) { captured = ""; await sleep(20); }
  }
  assert.match(captured, /--ctx\n65536\n/);
  assert.match(captured, /--drafter\nnone\n/);
  assert.doesNotMatch(captured, /--drafter-path/);
});

test("Seppia keeps SealKV and DFlash2 with 400K and 1M windows", async t => {
  const { root, env, script, stub } = await sandbox(t, "seppia-long");
  await Promise.all(["bin", "draft"].map(dir => mkdir(join(root, dir))));
  for (const file of [".ready", "draft/config.json", "draft/model.safetensors"]) await writeFile(join(root, file), "");
  await stub("flock", "exit 0");
  await writeFile(join(root, "bin", "seppia"), '#!/bin/sh\nprintf "%s\\n" "$@" > "args.$8"\n', { mode: 0o755 });
  const path = await script("cloud/start-cloud.sh");
  await writeFile(join(root, ".ready"), "astra-s4\n");
  // Control memory availability even on macOS and small CI runners.
  const launcher = await readFile(path, "utf8");
  await writeFile(path, launcher.replace("/proc/meminfo /proc/self/cgroup /sys/fs/cgroup", "meminfo groups controllers"));
  await writeFile(join(root, "meminfo"), "MemAvailable: 8388608 kB\n");
  await writeFile(join(root, "groups"), "0::/\n");
  await stub("stat", "echo tmpfs");
  await stub("nvidia-smi", "echo 24564");
  await stub("mktemp", 'echo "$PWD/cache"');
  for (const context of [409600, 1048576]) {
    await stub("df", `printf 'header\\ntmpfs 0 0 ${context === 409600 ? 8000000 : 65536} 0 /dev/shm\\n'`);
    execFileSync("bash", [path, await unusedPort(), String(context), "dflash2"], { env });
    let captured = "";
    for (let i = 0; i < 150 && !captured.includes("--max-queue"); i++) {
      await sleep(20);
      captured = await readFile(join(root, `args.${context}`), "utf8").catch(() => "");
    }
    assert.match(captured, new RegExp(`--ctx\\n${context}\\n`));
    assert.match(captured, /--drafter\ndflash2\n/);
    assert.match(captured, /--quant\nkv=seal2,draft=int8\n/);
    if (context === 409600) {
      assert.match(captured, /--no-kv-grow/);
      assert.match(captured, /--kv-disk-budget\n4gb/);
    } else {
      assert.doesNotMatch(captured, /--no-kv-grow/);
      assert.match(captured, /--kv-disk\noff/);
    }
  }
});

test("Astra grows KV on demand when VRAM is tight and preserves the fixed plan on missing telemetry", async t => {
  const { root, env, script, stub } = await sandbox(t, "seppia-grow");
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".ready"), "astra-s4\n");
  await stub("flock", "exit 0");
  await stub("df", "exit 1");
  await stub("timeout", 'shift\nexec "$@"');
  await writeFile(join(root, "bin/seppia"), '#!/bin/sh\nprintf "%s\\n" "$@" > "args.$6"\n', { mode: 0o755 });
  const path = await script("cloud/start-cloud.sh");
  for (const [reading, grow] of [["22527", true], ["22528", false], ["N/A", false]]) {
    const port = await unusedPort();
    await stub("nvidia-smi", `echo ${reading}`);
    execFileSync("bash", [path, port, "409600", "off"], { env });
    let args = "";
    for (let i = 0; i < 150 && !args.includes("--max-queue"); i++) {
      await sleep(20);
      args = await readFile(join(root, "args." + port), "utf8").catch(() => "");
    }
    assert.match(args, /--ctx\n409600\n/);
    assert.equal(args.includes("--kv-grow\non\n"), grow);
    assert.equal(args.includes("--no-kv-grow\n"), !grow);
  }
});

test("Astra sizes tmpfs KV against free space, available RAM and parent cgroups", async t => {
  const { root } = await sandbox(t, "cache");
  const launcher = await readFile(shell("cloud/start-cloud.sh"), "utf8");
  const policy = launcher.slice(launcher.indexOf("host_memory()"), launcher.indexOf("\n}\n") + 3);
  const available = () => execFileSync("bash", ["-c",
    launcher.replace("/proc/meminfo /proc/self/cgroup /sys/fs/cgroup", "meminfo groups controllers"),
    "./start-cloud.sh", "--available-mib"], { cwd: root, encoding: "utf8" }).trim();
  const budget = shmGiB => execFileSync("bash", ["-c",
    policy.replace("/proc/meminfo /proc/self/cgroup /sys/fs/cgroup", "meminfo groups controllers")
      + `host_memory ${shmGiB * 1024 ** 2} || echo off`], { cwd: root, encoding: "utf8" }).trim();
  await writeFile(join(root, "meminfo"), "MemAvailable: 67108864 kB\n");
  await writeFile(join(root, "groups"), "0::/service/job\n");
  const base = join(root, "controllers");
  await mkdir(join(base, "service/job"), { recursive: true });
  await writeFile(join(base, "memory.max"), "max");
  assert.equal(available(), "65536");
  await assert.rejects(stat(join(root, "serve.lock")), { code: "ENOENT" });
  assert.equal(budget(64), "16");
  assert.equal(budget(11), "10");
  assert.equal(budget(4), "off");
  const gib = 1024 ** 3;
  await writeFile(join(base, "service/memory.max"), String(24 * gib));
  assert.equal(budget(64), "off");
  await writeFile(join(base, "service/memory.current"), String(6 * gib));
  assert.equal(available(), String(18 * 1024));
  await writeFile(join(base, "service/memory.stat"), `inactive_file ${2 * gib}\n`);
  assert.equal(available(), String(20 * 1024));
  assert.equal(budget(64), "9");
  await writeFile(join(base, "service/job/memory.max"), String(4 * gib));
  await writeFile(join(base, "service/job/memory.current"), String(5 * gib));
  assert.equal(available(), "0");
  await writeFile(join(root, "groups"), "4:cpu:/\n5:memory:/job\n");
  await mkdir(join(base, "memory"));
  await writeFile(join(base, "memory/memory.limit_in_bytes"), String(10 * gib));
  await writeFile(join(base, "memory/memory.usage_in_bytes"), String(3 * gib));
  await writeFile(join(base, "memory/memory.stat"), `total_inactive_file ${gib}\n`);
  assert.equal(available(), "8192");
  assert.equal(budget(64), "off");
});

test("Strata streams KV at 1M, starts without a draft pack and records a crashed control process", async t => {
  const { root, env, script } = await sandbox(t, "strata");
  for (const dir of ["bin", "control"]) await mkdir(join(root, dir));
  await writeFile(join(root, "stub", "curl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(join(root, "stub", "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(root, "bin", "strata"), "", { mode: 0o755 });
  await writeFile(join(root, "control", "strata.py"), "raise SystemExit(12)\n");
  const reference = await readFile(shell("strata/profile.json"), "utf8");
  await writeFile(join(root, "profile.json"), reference);
  const path = await script("strata/start-cloud.sh");
  execFileSync("bash", [path, "1048576", "off"], { env });
  const profile = JSON.parse(await readFile(join(root, "state", "active-profile.json"), "utf8"));
  assert.equal(profile.args[profile.args.indexOf("--max-context") + 1], "1048576");
  assert.equal(profile.args[profile.args.indexOf("--kv-resident") + 1], "65536");
  assert.equal(profile.exe, join(await realpath(root), "bin", "strata"));
  assert.match(profile.args[profile.args.indexOf("--pack") + 1], /rentgpu-strata-.+\/pack-q3-trunk40$/);
  assert.equal(profile.drafting, "off");
  assert.equal(await readFile(join(root, "profile.json"), "utf8"), reference);
  let failure = "";
  for (let i = 0; i < 20 && !failure; i++) {
    failure = await readFile(join(root, "serve.failed"), "utf8").catch(() => "");
    if (!failure) await sleep(20);
  }
  assert.match(failure, /код 12/);
});

test("syncs the Pi model and dedicated Freehand and OpenCode defaults", async t => {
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
  run(["--context", "1048576", "--max-tokens", String(options.maxTokens)]);
  assert.equal(JSON.parse(await readFile(piFile, "utf8")).providers["teraferma-qwen4"].models[0].contextWindow, 1048576);
  assert.equal(JSON.parse(await readFile(join(root, ".local", "share", "rentgpu-fast", "freehand", "data", "config.json"), "utf8")).context_window, 1048576);
  const opencode = JSON.parse(await readFile(join(root, ".local", "share", "rentgpu-fast", "opencode", "config", "opencode.json"), "utf8"));
  const model = JSON.parse(await readFile(piFile, "utf8")).providers["teraferma-qwen4"].models[0].id;
  assert.deepEqual(opencode.enabled_providers, ["rentgpu"]);
  assert.equal(opencode.model, `rentgpu/${model}`);
  assert.equal(opencode.provider.rentgpu.options.baseURL, "http://127.0.0.1:18098/v1");
  assert.deepEqual(opencode.provider.rentgpu.models[model].limit, { context: 1048576, output: options.maxTokens });
  const dedicated = JSON.parse(await readFile(piFile, "utf8")).providers["rentgpu-seppia-dflash2"];
  assert.equal(dedicated.baseUrl, "http://127.0.0.1:18098/seppia-dflash2/v1");
  assert.equal(dedicated.models[0].contextWindow, 204800);
  assert.equal(dedicated.models[0].id, model);
  for (const [context, label] of [[409600, "400K"], [1048576, "1M"], [204800, "200K"]]) {
    run(["--profile", "seppia-dflash2", "--context", String(context), "--max-tokens", "65536"]);
    const current = JSON.parse(await readFile(piFile, "utf8")).providers["rentgpu-seppia-dflash2"].models[0];
    assert.equal(current.contextWindow, context);
    assert.equal(current.maxTokens, 65536);
    assert.ok(current.name.endsWith(label));
  }
});

test("Rosetta registers a separate Pi provider and leaves Qwen clients unchanged", async t => {
  const { root, env } = await sandbox(t, "pi-rosetta");
  const pi = join(root, "pi");
  const run = args => execFileSync("python3", [fileURLToPath(shell("install-model.py")), ...args], { env: { ...env, HOME: root, PI_CODING_AGENT_DIR: pi } });
  run(["--profile", "seppia-dflash2", "--context", "409600", "--max-tokens", "98304"]);
  const snapshot = () => Promise.all([join(pi, "models.json"), ...["freehand/data/config.json", "opencode/config/opencode.json"]
    .map(file => join(root, ".local/share/rentgpu-fast", file))].map(file => readFile(file, "utf8")));
  const before = await snapshot();
  const provider = JSON.parse(before[0]).providers["rentgpu-rosetta"];
  assert.equal(provider.baseUrl, "http://127.0.0.1:18098/rosetta/v1");
  assert.equal(provider.models[0].contextWindow, 32768);
  run(["--profile", "rosetta", "--context", "32768", "--max-tokens", "8192"]);
  assert.deepEqual(await snapshot(), before);
});

test("Seppia waits for the previous listener on the selected port and only starts once", async t => {
  const { root, env, script, stub } = await sandbox(t, "seppia-wait");
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => listener.close());
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".ready"), "");
  await stub("flock", "exit 0");
  await writeFile(join(root, "bin", "seppia"), '#!/bin/sh\necho "$6" >> launches\n', { mode: 0o755 });
  const path = await script("cloud/start-cloud.sh");
  const port = String(listener.address().port);
  execFileSync("bash", [path, port, "65536", "off"], { env });
  await sleep(350);
  await assert.rejects(stat(join(root, "launches")), { code: "ENOENT" });
  listener.close();
  let launched = "";
  for (let i = 0; i < 80 && !launched; i++) {
    await sleep(50);
    launched = await readFile(join(root, "launches"), "utf8").catch(() => "");
  }
  assert.equal(launched, port + "\n");
});
