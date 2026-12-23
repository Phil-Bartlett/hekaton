import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app } from "electron";
import { HOSTS_DIR } from "./fleet.js";
import { writeJsonAtomic } from "./jsonFile.js";

// Where profiles, settings, cards and history live. By default the user-data
// folder; a pointer file there can send them to a folder a sync tool
// (OneDrive, Syncthing) carries between machines. Inside it they sit in this
// machine's own folder, hosts/<deviceId>/, so no two machines ever write the
// same file. Per-session launch files stay local: they hold loopback URLs
// that mean nothing to another process.

const PROFILES_FILE = "profiles.json";
export const DATA_FILES = Object.freeze([PROFILES_FILE, "settings.json", "state.json", "history.jsonl"]);
const POINTER = "data-folder.json";

// This machine's files, the ones that follow the data folder.
export function dataFiles(deviceId) {
  return DATA_FILES.map((name) => path.join(HOSTS_DIR, deviceId, name));
}

export function readPointer(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed?.path === "string" && parsed.path ? parsed.path : null;
  } catch {
    return null;
  }
}

// A pointer to a folder that is gone (an unmounted drive) falls back to the
// default rather than starting from nothing on a stray path.
export function resolveDataDir({ pointer, defaultDir, exists }) {
  return pointer && exists(pointer) ? pointer : defaultDir;
}

// Profiles, settings and history used to be single files at the top of the
// data folder, rewritten whole by every machine sharing it, each undoing the
// others' changes. The first run after the change copies them into this
// machine's folder; the originals stay for machines still on the old version.
// (Cards have their own migration in fleet.js, which picks this machine's out
// of the shared file.) profiles.json goes last and is written even when there
// was none to copy: it marks the copy as done, so a machine that joins a
// shared folder later arrives with its own and does not take up the files
// another machine left at the top.
export function migrateLegacyFiles({ dir, deviceId }) {
  const own = path.join(dir, HOSTS_DIR, deviceId);
  const marker = path.join(own, PROFILES_FILE);
  if (existsSync(marker)) return false;
  mkdirSync(own, { recursive: true });
  for (const name of ["settings.json", "history.jsonl", PROFILES_FILE]) {
    const legacy = path.join(dir, name);
    if (existsSync(legacy)) copyFileSync(legacy, path.join(own, name));
  }
  if (!existsSync(marker)) writeJsonAtomic(marker, []);
  return true;
}

// Carry this machine's files into a folder that lacks them. Only its own
// host folder is touched, so there is nothing of another machine's to
// overwrite; a file the folder already holds for this machine wins.
export function seedDataDir(from, to, { deviceId, exists = existsSync, copy = copyFileSync, mkdir = mkdirSync }) {
  if (path.resolve(from) === path.resolve(to)) return false;
  let copied = false;
  for (const name of dataFiles(deviceId)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    if (!exists(source) || exists(target)) continue;
    mkdir(path.dirname(target), { recursive: true });
    copy(source, target);
    copied = true;
  }
  return copied;
}

export function createDataDir({ deviceId }) {
  const defaultDir = app.getPath("userData");
  const pointerFile = path.join(defaultDir, POINTER);
  const dir = resolveDataDir({ pointer: readPointer(pointerFile), defaultDir, exists: existsSync });
  mkdirSync(dir, { recursive: true });

  // Takes effect on the next start; the caller relaunches.
  function set(next) {
    if (!next || path.resolve(next) === path.resolve(defaultDir)) {
      try {
        unlinkSync(pointerFile);
      } catch {
        // Already on the default.
      }
      return defaultDir;
    }
    mkdirSync(next, { recursive: true });
    seedDataDir(dir, next, { deviceId });
    writeFileSync(pointerFile, JSON.stringify({ path: next }, null, 2));
    return next;
  }

  return { dir, defaultDir, isDefault: path.resolve(dir) === path.resolve(defaultDir), set };
}
