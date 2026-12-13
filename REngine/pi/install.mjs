// Add the local profile without changing Pi's preferred provider or existing models.
import {existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {randomUUID} from "node:crypto";

const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const path = join(dir, "models.json");
const read = () => existsSync(path) ? readFileSync(path, "utf8") : null;
const auto = process.argv.includes("--on-demand");
const extDir = join(dir, "extensions");
const ext = join(extDir, "rengine-local.js");
const source = readFileSync(new URL("./rengine-local.js", import.meta.url), "utf8");
if (auto && existsSync(ext) && readFileSync(ext, "utf8") !== source)
  throw Error("A different rengine-local.js already exists.");

const before = read();
let cfg;
try {
  cfg = JSON.parse((before ?? "{}").replace(/^\uFEFF/, ""));
} catch {
  throw Error("Invalid models.json. The file is unchanged.");
}
const obj = value => value && typeof value === "object" && !Array.isArray(value);
if (!obj(cfg) || (cfg.providers !== undefined && !obj(cfg.providers))) {
  throw Error("Expected an object with optional providers in models.json.");
}
const entry = JSON.parse(readFileSync(new URL("./provider.json", import.meta.url), "utf8"));
const key = "rengine-3090";
cfg.providers ??= {};
if (Object.hasOwn(cfg.providers, key)) {
  if (!isDeepStrictEqual(cfg.providers[key], entry[key])) {
    throw Error("An existing rengine-3090 profile differs. No changes written.");
  }
  console.log("REngine profile already installed.");
} else {
  mkdirSync(dir, {recursive:true, mode:0o700});
  const tmp = path + "." + randomUUID() + ".tmp";
  const backup = path + ".before-rengine-" + Date.now();
  cfg.providers[key] = entry[key];
  const options = {encoding:"utf8", mode:0o600, flag:"wx"};
  writeFileSync(tmp, JSON.stringify(cfg,null,2) + "\n", options);
  try {
    if (read() !== before) throw Error("Pi configuration changed concurrently.");
    if (before !== null) writeFileSync(backup, before, options);
    renameSync(tmp, path);
    if (before !== null) console.log("Previous Pi config saved as", backup);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  console.log("Installed", key + "/" + entry[key].models[0].id);
}

if (auto && !existsSync(ext)) {
  mkdirSync(extDir, {recursive:true, mode:0o700});
  writeFileSync(ext, source, {encoding:"utf8", mode:0o600, flag:"wx"});
  console.log("Installed on-demand startup for REngine on Windows.");
}
