import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_FILES, dataFiles, migrateLegacyFiles, resolveDataDir, seedDataDir } from "../src/main/dataDir.js";

describe("resolveDataDir", () => {
  it("uses the pointer only while its folder exists", () => {
    const exists = (p) => p === "/sync/hekaton";
    expect(resolveDataDir({ pointer: "/sync/hekaton", defaultDir: "/home/me/.config/hekaton", exists })).toBe(
      "/sync/hekaton",
    );
    expect(resolveDataDir({ pointer: "/gone", defaultDir: "/d", exists })).toBe("/d");
    expect(resolveDataDir({ pointer: null, defaultDir: "/d", exists })).toBe("/d");
  });
});

describe("dataFiles", () => {
  it("names the four files in this machine's host folder", () => {
    expect(DATA_FILES).toEqual(["profiles.json", "settings.json", "state.json", "history.jsonl"]);
    expect(dataFiles("dev-1")).toEqual(DATA_FILES.map((name) => path.join("hosts", "dev-1", name)));
  });
});

describe("migrateLegacyFiles", () => {
  let dir;
  const own = (name) => path.join(dir, "hosts", "dev-1", name);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hekaton-data-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("copies the shared profiles, settings and history into the host folder and leaves the originals", () => {
    writeFileSync(path.join(dir, "profiles.json"), '[{"id":"p1"}]');
    writeFileSync(path.join(dir, "settings.json"), '{"theme":"dark"}');
    writeFileSync(path.join(dir, "history.jsonl"), '{"a":1}\n');
    writeFileSync(path.join(dir, "state.json"), '{"version":1,"instances":[]}');
    expect(migrateLegacyFiles({ dir, deviceId: "dev-1" })).toBe(true);
    expect(readFileSync(own("profiles.json"), "utf8")).toBe('[{"id":"p1"}]');
    expect(readFileSync(own("settings.json"), "utf8")).toBe('{"theme":"dark"}');
    expect(readFileSync(own("history.jsonl"), "utf8")).toBe('{"a":1}\n');
    expect(existsSync(own("state.json"))).toBe(false);
    expect(readFileSync(path.join(dir, "profiles.json"), "utf8")).toBe('[{"id":"p1"}]');
  });

  it("runs once: later changes to the shared files are another machine's", () => {
    writeFileSync(path.join(dir, "profiles.json"), '[{"id":"p1"}]');
    migrateLegacyFiles({ dir, deviceId: "dev-1" });
    writeFileSync(path.join(dir, "profiles.json"), '[{"id":"theirs"}]');
    writeFileSync(path.join(dir, "settings.json"), '{"theme":"light"}');
    expect(migrateLegacyFiles({ dir, deviceId: "dev-1" })).toBe(false);
    expect(readFileSync(own("profiles.json"), "utf8")).toBe('[{"id":"p1"}]');
    expect(existsSync(own("settings.json"))).toBe(false);
  });

  it("marks a machine with nothing to copy, so it never adopts files that turn up later", () => {
    expect(migrateLegacyFiles({ dir, deviceId: "dev-1" })).toBe(true);
    expect(JSON.parse(readFileSync(own("profiles.json"), "utf8"))).toEqual([]);
    writeFileSync(path.join(dir, "profiles.json"), '[{"id":"theirs"}]');
    expect(migrateLegacyFiles({ dir, deviceId: "dev-1" })).toBe(false);
    expect(JSON.parse(readFileSync(own("profiles.json"), "utf8"))).toEqual([]);
  });

  it("finishes a copy that was cut short before the profiles arrived", () => {
    mkdirSync(path.dirname(own("settings.json")), { recursive: true });
    writeFileSync(own("settings.json"), '{"theme":"half"}');
    writeFileSync(path.join(dir, "settings.json"), '{"theme":"dark"}');
    writeFileSync(path.join(dir, "profiles.json"), '[{"id":"p1"}]');
    expect(migrateLegacyFiles({ dir, deviceId: "dev-1" })).toBe(true);
    expect(readFileSync(own("settings.json"), "utf8")).toBe('{"theme":"dark"}');
    expect(readFileSync(own("profiles.json"), "utf8")).toBe('[{"id":"p1"}]');
  });
});

describe("seedDataDir", () => {
  const host = (root, name) => path.join(root, "hosts", "dev-1", name);

  it("carries this machine's files into a folder that has none of them", () => {
    const have = new Set([host("/old", "profiles.json"), host("/old", "state.json")]);
    const copy = vi.fn();
    const mkdir = vi.fn();
    expect(seedDataDir("/old", "/new", { deviceId: "dev-1", exists: (p) => have.has(p), copy, mkdir })).toBe(true);
    expect(copy.mock.calls).toEqual([
      [host("/old", "profiles.json"), host("/new", "profiles.json")],
      [host("/old", "state.json"), host("/new", "state.json")],
    ]);
    expect(mkdir).toHaveBeenCalledWith(path.join("/new", "hosts", "dev-1"), { recursive: true });
  });

  it("joins a folder other machines already use, leaving their files and the shared ones alone", () => {
    const have = new Set([
      host("/old", "profiles.json"),
      host("/old", "settings.json"),
      path.join("/old", "profiles.json"),
      path.join("/new", "profiles.json"),
      path.join("/new", "hosts", "dev-2", "profiles.json"),
    ]);
    const copy = vi.fn();
    expect(seedDataDir("/old", "/new", { deviceId: "dev-1", exists: (p) => have.has(p), copy, mkdir: vi.fn() })).toBe(
      true,
    );
    expect(copy.mock.calls).toEqual([
      [host("/old", "profiles.json"), host("/new", "profiles.json")],
      [host("/old", "settings.json"), host("/new", "settings.json")],
    ]);
  });

  it("keeps what the folder already holds for this machine", () => {
    const have = new Set([host("/old", "profiles.json"), host("/old", "state.json"), host("/new", "state.json")]);
    const copy = vi.fn();
    expect(seedDataDir("/old", "/new", { deviceId: "dev-1", exists: (p) => have.has(p), copy, mkdir: vi.fn() })).toBe(
      true,
    );
    expect(copy.mock.calls).toEqual([[host("/old", "profiles.json"), host("/new", "profiles.json")]]);
  });

  it("does nothing when old and new are the same folder", () => {
    const copy = vi.fn();
    expect(seedDataDir("/same", "/same", { deviceId: "dev-1", exists: () => true, copy, mkdir: vi.fn() })).toBe(false);
    expect(copy).not.toHaveBeenCalled();
  });
});
