import { app, clipboard, dialog, globalShortcut, ipcMain, Notification, shell } from "electron";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { CH } from "../shared/channels.js";
import { createFx } from "./fx.js";
import { createHistory } from "./history.js";
import { createInstances, summarise } from "./instances.js";
import { computeBounds } from "./placement.js";
import { busyReason, CLOSE_CHOICES, closePrompt, quitPrompt } from "./closeGuard.js";
import { createExternalTails } from "./external.js";
import { readRegistry, watchRegistry } from "./registry.js";
import { scanReference } from "./scanner.js";
import { listConversations } from "./conversations.js";
import { createDataDir, migrateLegacyFiles } from "./dataDir.js";
import { endOutsideSession } from "./endOutside.js";
import { DEVICE_FILE, createFleet, hostDir, migrateLegacyState, readDevice, writeDevice } from "./fleet.js";
import { createHubClient, pairWithHub } from "./hubClient.js";
import { claudeHome } from "./claudeConfig.js";
import { MIRROR_DIR, MIRROR_INTERVAL_MS, clearMirror, syncMirror } from "./memoryMirror.js";
import { createSessionManager } from "./sessions.js";
import { attentionFor } from "./state.js";
import { createStore } from "./store.js";
import { TILE_LAYOUTS } from "./tiling.js";
import { startTelemetryServer } from "./telemetry.js";
import { createTray } from "./tray.js";
import { createUsage } from "./usage.js";
import { claudeBinary, iconPath, relaunchCommand, setLaunchAtLogin } from "./platform.js";
import { createUpdater } from "./updater.js";
import { createWindowManager } from "./windows.js";

// xterm's ConPTY quirk handling is keyed on the Windows build number.
const OS_BUILD = Number(os.release().split(".")[2]) || 0;
// Long enough for hidden windows to leave the screen before the installer
// starts and the main thread stops answering.
const INSTALL_AFTER_HIDE_MS = 300;

function argValue(flag) {
  const prefix = `--${flag}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

// A second launch just raises the Bridge of the running instance.
if (!app.requestSingleInstanceLock()) app.quit();

const windows = createWindowManager({
  onSessionBounds: (id) => {
    recordInstance(id);
    broadcast();
  },
  onBridgeBounds: (bounds) => instances?.setBridgeBounds(bounds),
  // With the tray off the Bridge is the main window: closing it quits Hekaton,
  // which records the open sessions (flushForQuit) so the next launch reopens
  // them. With the tray on, closing the Bridge keeps running in the tray.
  onBridgeClose: () => {
    if (store && !store.settings().keepInTray && !quitting) quitNow();
  },
  // Asked while the Bridge is still on screen, so "Cancel" leaves it there.
  onBridgeClosing: () => {
    if (!store || store.settings().keepInTray || quitting) return true;
    return confirmQuit();
  },
  onSessionClosing: confirmSessionClose,
  onHotkey: () => showBridge(),
  onCompositorStatus: () => broadcast(),
});
let sessions = null;
let device = null;
let dataDir = null;
let fleet = null;
let hub = null;
let store = null;
let history = null;
let instances = null;
let fx = null;
let usage = null;
let tray = null;
let updater = null;
let quitting = false;
// Windows and a quit that are waiting for their sessions to finish a turn.
const closeWhenIdle = new Set();
let quitWhenIdle = false;
let registry = [];
let externalTails = null;
// Where the windows were before the last tile, for its undo.
let untile = null;
const recorded = new Set();
const lastState = new Map();

// Interrupt only for what matters, and only when the window is not in front.
function notifyIfNeeded(session) {
  const { id, profile, telemetry } = session;
  const kind = attentionFor(lastState.get(id), telemetry.state);
  lastState.set(id, telemetry.state);
  if (!kind || windows.isSessionFocused(id)) return;
  const settings = store.settings();
  if (kind === "approval" && !settings.notifyApproval) return;
  if (kind === "finished" && !settings.notifyFinished) return;
  windows.flashSession(id);
  if (!Notification.isSupported()) return;
  const name =
    telemetry.sessionName && telemetry.sessionName !== profile.name
      ? `${profile.name} · ${telemetry.sessionName}`
      : profile.name;
  const notification = new Notification({
    title: kind === "approval" ? `${name} needs an approval` : `${name} has finished`,
    body: telemetry.lastPrompt ?? "",
    silent: true,
  });
  notification.on("click", () => windows.focusSession(id));
  notification.show();
}

function showBridge() {
  windows.createBridgeWindow(instances?.bridgeBounds());
}

function applyTray(enabled) {
  if (enabled && !tray) {
    tray = createTray({
      iconPath: iconPath(),
      onShowBridge: showBridge,
      onQuit: () => {
        if (confirmQuit()) quitNow();
      },
    });
  } else if (!enabled && tray) {
    tray.destroy();
    tray = null;
  }
}

let mirrorTimer = null;

function deviceFile() {
  return path.join(app.getPath("userData"), DEVICE_FILE);
}

function hubState() {
  if (!device.hub) return null;
  const { status, error } = hub?.status() ?? { status: "offline", error: null };
  return { url: device.hub.url, status, error };
}

// Connects to the paired hub, if there is one, with a client that speaks
// for the fleet; called again whenever the pairing changes.
function applyHub() {
  hub?.stop();
  hub = null;
  fleet.attachHub(null);
  if (!device.hub) return;
  hub = createHubClient({
    url: device.hub.url,
    token: device.hub.token,
    device: { id: device.id, name: device.name, platform: process.platform, app: app.getVersion() },
    presence: fleet.presencePayload,
    onHosts: fleet.setHubHosts,
    onCommand: handleFleetCommand,
    onResult: ({ id, ok, error }) => fleet.settle(id, ok, error),
    onStatus: broadcast,
  });
  fleet.attachHub(hub);
  hub.start();
}

// While the setting is on, Claude's memory notes are copied into this
// machine's host folder every few minutes for the other machines to read;
// turning it off takes the copies out again.
function applyMemoryMirror() {
  clearInterval(mirrorTimer);
  mirrorTimer = null;
  const out = path.join(fleet.dir, MIRROR_DIR);
  if (!store.settings().shareMemory) {
    clearMirror(out);
    return;
  }
  const run = () => {
    try {
      syncMirror(claudeHome(), out);
    } catch (error) {
      console.error(`memory mirror not updated: ${error.message}`);
    }
  };
  run();
  mirrorTimer = setInterval(run, MIRROR_INTERVAL_MS);
}

// The Bridge keeps a card for every session it has launched, running or not;
// the live ones are refreshed on every change so a relaunch can bring them
// back as dormant cards at their last position.
function instanceSummary(session) {
  const chrome = windows.sessionChrome(session.id);
  return summarise(session, {
    bounds: windows.sessionBounds(session.id) ?? instances.get(session.id)?.bounds ?? null,
    pinned: chrome?.pinned ?? false,
    trayOpen: session.trayOpen === true,
  });
}

function recordInstance(id) {
  const session = sessions?.get(id);
  if (session) instances.record(instanceSummary(session));
}

// Sessions Claude Code knows about that this app did not launch.
function externalRows() {
  const own = new Set();
  for (const session of sessions.list()) {
    own.add(session.sessionId);
    if (session.telemetry.claudeSessionId) own.add(session.telemetry.claudeSessionId);
  }
  return registry.filter((row) => !own.has(row.sessionId));
}

function externalSessions() {
  return externalRows().map((row) => externalTails.view(row));
}

// A saved card whose conversation is still running somewhere (a crash left
// it behind, or it was started by hand) must not be resumed on top.
function annotateOrphans(dormant) {
  const running = new Map(registry.map((row) => [row.sessionId, row.pid]));
  const host = os.hostname();
  return dormant.map((entry) => ({
    ...entry,
    runningPid: running.get(entry.claudeSessionId) ?? null,
    // Recorded on another machine through a shared data folder: its transcript is not here.
    foreignHost: entry.host && entry.host !== host ? entry.host : null,
  }));
}

function ownSessionIds() {
  const ids = new Set();
  for (const entry of instances.list()) if (entry.claudeSessionId) ids.add(entry.claudeSessionId);
  for (const session of sessions.list()) {
    ids.add(session.sessionId);
    if (session.telemetry.claudeSessionId) ids.add(session.telemetry.claudeSessionId);
  }
  return ids;
}

// Bring a conversation Claude ran on its own onto the Bridge as a saved card.
function adoptConversation(sessionId, profileId) {
  const conversation = listConversations({ exclude: new Set() }).find((row) => row.sessionId === sessionId);
  const profile = store.findProfile(profileId);
  if (!conversation || !profile) return null;
  const entry = instances.addDormant({
    id: randomUUID(),
    profileId: profile.id,
    profileName: profile.name,
    accent: profile.accent ?? null,
    colorScope: profile.colorScope ?? "border+title",
    cwd: conversation.cwd ?? profile.cwd,
    recordedCwd: conversation.cwd ?? profile.cwd,
    claudeSessionId: conversation.sessionId,
    transcriptPath: conversation.file,
    title: conversation.title,
    model: null,
    firstPrompt: conversation.firstPrompt,
    lastPrompt: conversation.firstPrompt,
    totalCostUsd: 0,
    startedAt: conversation.modifiedAt,
    lastSeenAt: conversation.modifiedAt,
    exitCode: null,
    bounds: null,
    pinned: false,
    trayOpen: false,
    host: os.hostname(),
  });
  broadcast();
  return entry;
}

function snapshot() {
  return {
    version: app.getVersion(),
    platform: process.platform,
    fx: fx.current(),
    usage: usage.current(),
    displays: windows.listDisplays(),
    windowManager: windows.windowManager,
    settings: store.settings(),
    dataFolder: { path: dataDir.dir, isDefault: dataDir.isDefault },
    device,
    profiles: store.profiles(),
    sessions: sessions.list().map((session) => ({
      ...session,
      bounds: windows.sessionBounds(session.id),
      closingWhenFinished: closeWhenIdle.has(session.id),
      tool: instances.get(session.id)?.tool ?? false,
    })),
    quitWhenFinished: quitWhenIdle,
    dormant: annotateOrphans(instances.dormant()),
    order: instances.order(),
    external: externalSessions(),
    // Every other machine sharing the data folder, with what it is running,
    // and what this machine has asked of them that is still in flight.
    hosts: fleet.hosts(),
    pending: fleet.pending(),
    hub: hubState(),
    canUndoTile: untile !== null,
    update: updater?.state() ?? null,
    extension: windows.extensionStatus(),
  };
}

function broadcast() {
  windows.sendToBridge(CH.bridgeState, snapshot());
  // Other machines follow the same changes through the presence file.
  fleet?.publish();
}

// One history line per session, written when its Claude exits or it is
// terminated while still running.
function recordHistory(session) {
  if (recorded.has(session.id)) return;
  recorded.add(session.id);
  const { profile, telemetry } = session;
  history.record({
    endedAt: Date.now(),
    startedAt: session.startedAt,
    profileId: profile.id ?? null,
    profileName: profile.name,
    accent: profile.accent ?? null,
    cwd: profile.cwd,
    firstPrompt: telemetry.firstPrompt,
    totalCostUsd: telemetry.totalCostUsd,
    claudeSessionId: telemetry.claudeSessionId,
    transcriptPath: telemetry.transcriptPath,
    exitCode: session.exitCode,
  });
}

function logUpdate({ profile, telemetry }) {
  const tool = telemetry.currentTool ? ` tool=${telemetry.currentTool}` : "";
  const ctx = telemetry.contextPct === null ? "" : ` ctx=${telemetry.contextPct}%`;
  console.log(`[${profile.name}] ${telemetry.state}${tool} cost=$${telemetry.totalCostUsd.toFixed(4)}${ctx}`);
}

function onSessionEvent(event, id, payload) {
  if (event === "data") windows.sendToSession(id, CH.ptyData, payload);
  if (event === "exit") {
    windows.sendToSession(id, CH.ptyExit, payload);
    recordHistory(sessions.get(id));
    recordInstance(id);
    broadcast();
    closeFinished(id);
  }
  if (event === "update") {
    logUpdate(payload);
    windows.sendToSession(id, CH.sessionUpdate, { ...payload, fx: fx.current(), settings: store.settings() });
    const name = payload.telemetry.sessionName;
    windows.setSessionTitle(
      id,
      name && name !== payload.profile.name ? `${payload.profile.name} · ${name}` : payload.profile.name,
    );
    notifyIfNeeded(payload);
    recordInstance(id);
    broadcast();
    closeFinished(id);
  }
  if (event === "activity") windows.sendToSession(id, CH.sessionActivity, payload);
}

// A session that ends, by any route, stays on the Bridge as a dormant card
// until it is dismissed.
function forgetSession(id) {
  const session = sessions.get(id);
  if (session) {
    recordHistory(session);
    instances.markDormant(id, instanceSummary(session));
  }
  sessions.remove(id);
  recorded.delete(id);
  lastState.delete(id);
}

// The global hotkey raises the Bridge from anywhere; an invalid accelerator
// is reported back to Settings rather than silently ignored. On Wayland
// Electron's shortcuts register but never fire, so under Hyprland or Sway
// the compositor binds the keys to relaunch Hekaton, which raises the Bridge.
function applyHotkey(accelerator) {
  globalShortcut.unregisterAll();
  if (windows.compositor) return windows.compositor.setHotkey(accelerator, relaunchCommand());
  if (!accelerator) return true;
  try {
    return globalShortcut.register(accelerator, () => windows.createBridgeWindow(instances?.bridgeBounds()));
  } catch {
    return false;
  }
}

// A spawn that fails throws before any window exists, so a dialog is the only
// way the user learns why nothing opened.
function reportLaunchFailure(profile, error) {
  console.error(`launch failed for "${profile.name}":`, error);
  const bridge = windows.bridgeWindow();
  const options = {
    type: "error",
    title: "Couldn't start the session",
    message: `Hekaton couldn't start "${profile.name ?? "the session"}".`,
    detail: error.message,
    buttons: ["OK"],
  };
  if (bridge) dialog.showMessageBox(bridge, options);
  else dialog.showMessageBox(options);
}

function launchProfile(profile, { id, bounds, pinned, trayOpen } = {}) {
  let session;
  try {
    session = sessions.launch(profile, { binary: store.settings().claudeBinary, id, trayOpen });
  } catch (error) {
    reportLaunchFailure(profile, error);
    return null;
  }
  const placement = windows.boundsOnScreen(bounds) ?? computeBounds(profile, windows.listDisplays());
  const win = windows.createSessionWindow(session, placement, { pinned });
  win.on("closed", () => {
    forgetSession(session.id);
    broadcast();
  });
  recordInstance(session.id);
  broadcast();
  return session;
}

// A dormant card comes back as the same card: same id, last window position,
// pin and tray state, on the conversation it was running.
function resumeInstance(id) {
  const entry = instances.get(id);
  if (!entry || entry.live || !entry.claudeSessionId) return null;
  const saved = store.findProfile(entry.profileId);
  const profile = saved ?? {
    name: entry.profileName,
    cwd: entry.cwd,
    accent: entry.accent ?? undefined,
    colorScope: entry.colorScope ?? "border+title",
  };
  // Resume by id keeps Claude's own name for the conversation; the bare id
  // only resolves from the folder it was recorded in, so a card moved to
  // another folder resumes by transcript path and carries its saved name.
  const cwd = entry.cwd || profile.cwd;
  const moved = entry.recordedCwd && entry.recordedCwd !== cwd;
  const byPath = moved && entry.transcriptPath && existsSync(entry.transcriptPath);
  return launchProfile(
    {
      ...profile,
      cwd,
      resume: byPath ? entry.transcriptPath : entry.claudeSessionId,
      sessionName: byPath ? entry.title : null,
    },
    { id, bounds: entry.bounds, pinned: entry.pinned, trayOpen: entry.trayOpen },
  );
}

// On start, bring back the sessions that were open at the last quit, each as
// the same card it was — id, window position, pin and tray state — on its
// conversation. The cards are already on the Bridge dormant; this resumes them
// without the user clicking each one.
function restoreSessions() {
  for (const id of instances.resumeOnStart()) resumeInstance(id);
}

// Moving a card re-labels it under another profile; a running session keeps
// its folder until it is next resumed, when the transcript path carries it over.
function moveInstance(id, profileId) {
  const profile = store.findProfile(profileId);
  if (!profile) return null;
  const live = sessions.get(id);
  if (live) {
    sessions.setProfile(id, {
      id: profile.id,
      name: profile.name,
      accent: profile.accent,
      colorScope: profile.colorScope,
      cwd: profile.cwd,
    });
    recordInstance(id);
    return instances.get(id);
  }
  return instances.move(id, profile);
}

// Everything still running is written out dormant before the ptys die, so a
// quit, or a Windows shutdown, never loses the cards.
function flushForQuit() {
  if (!sessions || !instances) return;
  const live = sessions.list();
  for (const session of live) {
    recordHistory(session);
    instances.markDormant(session.id, instanceSummary(session));
  }
  // Whatever was open at this quit is what reopens on the next start.
  instances.setResumeOnStart(live.map((session) => session.id));
  // Quitting cannot wait for a later retry; a failure here is only logged,
  // and the cards keep their state from the last save that went through.
  try {
    instances.saveNow();
  } catch (error) {
    console.error(`state.json not saved on quit: ${error.message}`);
  }
  hub?.stop();
  fleet?.stop();
}

function terminateSession(id) {
  closeWhenIdle.delete(id);
  forgetSession(id);
  windows.closeSessionWindow(id);
  broadcast();
}

// Close protection: a window or a quit that would cut a turn short asks
// first, and can wait for the turn instead. Off in Settings, nothing asks.
function busySessions() {
  if (store.settings().closeProtection === false) return [];
  return sessions.list().filter((session) => busyReason(session) !== null);
}

// Answers a session window's close: undefined when nothing is in flight (the
// window's own rules then apply), true to close, false to keep it open.
function confirmSessionClose(id) {
  const session = sessions.get(id);
  if (quitting || !session || !busySessions().some((busy) => busy.id === id)) return undefined;
  const choice = dialog.showMessageBoxSync(windows.sessionWindow(id), closePrompt(session));
  if (choice === CLOSE_CHOICES.now) return true;
  if (choice === CLOSE_CHOICES.whenFinished) closeWhenIdle.add(id);
  else closeWhenIdle.delete(id);
  broadcast();
  return false;
}

// True when the quit may go ahead now. "Quit when finished" and "Cancel"
// both hold it back; asking again is how a pending quit is called off.
function confirmQuit() {
  const busy = busySessions();
  if (busy.length === 0) return true;
  const choice = dialog.showMessageBoxSync(windows.bridgeWindow() ?? undefined, quitPrompt(busy));
  if (choice === CLOSE_CHOICES.now) return true;
  quitWhenIdle = choice === CLOSE_CHOICES.whenFinished;
  broadcast();
  return false;
}

function quitNow() {
  quitting = true;
  app.quit();
}

// Carries out what was put off once the session concerned has gone idle.
function closeFinished(id) {
  const session = sessions.get(id);
  if (closeWhenIdle.has(id) && session && busyReason(session) === null) terminateSession(id);
  if (quitWhenIdle && sessions.list().every((live) => busyReason(live) === null)) quitNow();
}

// What another machine may ask of this one, through its inbox: end one of
// the sessions running here, or bring one of the cards saved here back.
// Each answers for a card that is this machine's own, and only for the
// states the Bridge here would allow too.
function handleFleetCommand({ type, cardId }) {
  if (type === "terminate") {
    if (!sessions.get(cardId)) return { ok: false, error: "Not running here" };
    terminateSession(cardId);
    return { ok: true };
  }
  if (type === "resume") {
    const entry = instances.get(cardId);
    if (!entry) return { ok: false, error: "No such card here" };
    if (entry.live) return { ok: true };
    if (annotateOrphans([entry])[0].runningPid) {
      return { ok: false, error: "That conversation is running outside Hekaton there" };
    }
    return resumeInstance(cardId) ? { ok: true } : { ok: false, error: "Could not start the session there" };
  }
  return { ok: false, error: "Unknown command" };
}

// Resume picks the saved profile back up when it still exists, otherwise a
// stand-in built from what the history line remembers.
function resumeFromHistory(entry) {
  if (!entry?.claudeSessionId) return null;
  const saved = store.findProfile(entry.profileId);
  const profile = saved ?? {
    name: entry.profileName,
    cwd: entry.cwd,
    accent: entry.accent ?? undefined,
    colorScope: "border+title",
  };
  return launchProfile({ ...profile, cwd: entry.cwd || profile.cwd, resume: entry.claudeSessionId });
}

// A session renderer may only drive the session its own window was created
// for; Bridge-only channels are accepted from the Bridge alone.
function ownsInstance(event, id) {
  return windows.sessionWindow(id)?.webContents.id === event.sender.id;
}

function fromBridge(event) {
  return windows.bridgeWindow()?.webContents.id === event.sender.id;
}

ipcMain.handle(CH.sessionGet, (event, id) =>
  ownsInstance(event, id)
    ? {
        ...sessions.get(id),
        osBuild: OS_BUILD,
        platform: process.platform,
        windowManager: windows.windowManager,
        chrome: windows.sessionChrome(id),
        fx: fx.current(),
        settings: store.settings(),
      }
    : null,
);
ipcMain.handle(CH.ptyAttach, (event, id) => (ownsInstance(event, id) ? sessions.attach(id) : null));
ipcMain.on(CH.ptyWrite, (event, id, data) => {
  if (ownsInstance(event, id)) sessions.write(id, data);
});
ipcMain.on(CH.ptyResize, (event, id, cols, rows) => {
  if (ownsInstance(event, id)) sessions.resize(id, cols, rows);
});
ipcMain.on(CH.windowPin, (event, id, pinned) => {
  if (ownsInstance(event, id)) windows.pinSession(id, pinned === true);
});
ipcMain.on(CH.windowCloseLock, (event, id, locked) => {
  if (ownsInstance(event, id)) windows.lockSession(id, locked === true);
});
ipcMain.on(CH.windowControl, (event, action) => windows.controlWindow(event.sender, action));
// Links clicked in a terminal open in the default browser; only web and mail
// schemes are allowed through.
ipcMain.on(CH.linkOpen, (event, url) => {
  if (typeof url === "string" && /^(https?|mailto):/i.test(url)) shell.openExternal(url);
});
// The renderer's async clipboard API rejects silently unless its window holds
// OS focus and does not reach the Windows clipboard history, so a terminal copy
// (our Ctrl+C and Claude's own OSC 52) writes through the native clipboard here.
ipcMain.on(CH.clipboardWrite, (event, text) => {
  // Skip an identical write: Claude may put the same text on the clipboard
  // natively as well as through OSC 52, and a second write adds a duplicate
  // entry to the Windows clipboard history.
  if (typeof text === "string" && text.length > 0 && text !== clipboard.readText()) {
    clipboard.writeText(text);
  }
});
// Paste reads go through the native clipboard; hasImage lets the terminal leave
// an image paste to Claude instead of pasting the (empty) text.
ipcMain.handle(CH.clipboardRead, () => ({
  text: clipboard.readText(),
  hasImage: !clipboard.readImage().isEmpty(),
}));
ipcMain.on(CH.windowTray, (event, id, open) => {
  if (ownsInstance(event, id)) sessions.setTray(id, open === true);
});

ipcMain.handle(CH.bridgeGetState, (event) => (fromBridge(event) ? snapshot() : null));
ipcMain.handle(CH.profileSave, (event, profile) => {
  if (!fromBridge(event)) return null;
  const saved = store.saveProfile(profile);
  broadcast();
  return saved;
});
ipcMain.handle(CH.profileDelete, (event, id) => {
  if (!fromBridge(event)) return;
  store.deleteProfile(id);
  broadcast();
});
ipcMain.handle(CH.sessionLaunch, (event, profileId) => {
  if (!fromBridge(event)) return null;
  const profile = store.findProfile(profileId);
  if (!profile) throw new Error("Unknown profile");
  return launchProfile(profile);
});
ipcMain.on(CH.sessionFocus, (event, id) => {
  if (fromBridge(event)) windows.focusSession(id);
});
ipcMain.on(CH.sessionCenter, (event, id) => {
  if (fromBridge(event)) windows.centerSession(id);
});
ipcMain.on(CH.sessionBringHere, (event, id) => {
  if (fromBridge(event)) windows.bringSessionHere(id);
});
ipcMain.on(CH.sessionTerminate, (event, id) => {
  if (fromBridge(event)) terminateSession(id);
});
ipcMain.on(CH.sessionMoveTo, (event, id, x, y) => {
  if (fromBridge(event)) windows.moveSession(id, x, y);
});
// The Bridge sends the live cards it is showing, in its own order, so a
// tile follows the sort and profile filter on screen.
ipcMain.on(CH.sessionsTile, (event, { ids, displayId = null, layout } = {}) => {
  if (!fromBridge(event) || !Array.isArray(ids)) return;
  const live = new Set(sessions.list().map((session) => session.id));
  const tiled = ids.filter((id) => live.has(id));
  if (tiled.length === 0) return;
  const { tiling } = store.settings();
  untile = windows.tileSessions(tiled, displayId, {
    layout: TILE_LAYOUTS.includes(layout) ? layout : tiling.layout,
    gap: tiling.gap,
  });
  broadcast();
});
ipcMain.on(CH.sessionsUndoTile, (event) => {
  if (!fromBridge(event) || !untile) return;
  windows.restoreSessions(untile);
  untile = null;
  broadcast();
});

ipcMain.on(CH.updateCheck, (event) => {
  if (fromBridge(event)) updater?.check();
});

ipcMain.on(CH.extensionInstall, (event) => {
  if (!fromBridge(event)) return;
  Promise.resolve(windows.installExtension()).catch((error) => {
    console.error(`extension install failed: ${error.message}`);
    dialog.showMessageBox(windows.bridgeWindow(), {
      type: "error",
      title: "Couldn't install the GNOME extension",
      message: "Hekaton couldn't install its GNOME Shell extension.",
      detail: error.message,
    });
  });
});

// Installing restarts Hekaton, which ends every live session. They come back
// as saved cards, but the user is asked first.
ipcMain.on(CH.updateInstall, async (event) => {
  if (!fromBridge(event) || updater?.state().status !== "ready") return;
  const live = sessions.list().length;
  if (live > 0) {
    const { response } = await dialog.showMessageBox(windows.bridgeWindow(), {
      type: "question",
      buttons: ["Restart and update", "Later"],
      defaultId: 1,
      cancelId: 1,
      message: `Restart Hekaton to update to ${updater.state().version}?`,
      detail:
        live === 1
          ? "1 Claude session is running. It will close and come back as a saved card you can resume."
          : `${live} Claude sessions are running. They will close and come back as saved cards you can resume.`,
    });
    if (response !== 0) return;
  }
  quitting = true;
  // Starting the installer holds the main thread while antivirus vets an
  // unfamiliar, unsigned program, which can take most of a minute and which
  // Windows shows as a frozen, "not responding" window. So the windows go
  // first, and a notification says the wait is expected.
  windows.hideAll();
  if (Notification.isSupported()) {
    new Notification({
      title: `Updating Hekaton to ${updater.state().version}`,
      body: "It will reopen by itself when the update is installed, which can take a minute or two.",
      silent: true,
    }).show();
  }
  setTimeout(() => updater.install(), INSTALL_AFTER_HIDE_MS);
});

const MAX_LAYOUT_NAME = 60;

// A named layout remembers where every live card's window sits. Cards keep
// their id across a relaunch and resume, so applying it later moves
// whichever of them are live again; saving under an existing name replaces it.
function saveLayout(name) {
  const trimmed = String(name ?? "")
    .trim()
    .slice(0, MAX_LAYOUT_NAME);
  const ids = sessions.list().map((session) => session.id);
  if (!trimmed || ids.length === 0) return null;
  const layout = { id: randomUUID(), name: trimmed, savedAt: Date.now(), placements: windows.captureSessions(ids) };
  const others = store.settings().layouts.filter((existing) => existing.name !== trimmed);
  store.saveSettings({ layouts: [...others, layout] });
  broadcast();
  return layout;
}

// A position on a display that has since gone is skipped, not applied.
function applyLayout(id) {
  const layout = store.settings().layouts.find((candidate) => candidate.id === id);
  if (!layout) return;
  const placements = Object.fromEntries(
    Object.entries(layout.placements).filter(
      ([cardId, placement]) => windows.sessionWindow(cardId) && windows.boundsOnScreen(placement.bounds),
    ),
  );
  if (Object.keys(placements).length === 0) return;
  untile = windows.captureSessions(Object.keys(placements));
  windows.restoreSessions(placements);
  broadcast();
}

ipcMain.handle(CH.layoutSave, (event, name) => (fromBridge(event) ? saveLayout(name) : null));
ipcMain.on(CH.layoutApply, (event, id) => {
  if (fromBridge(event)) applyLayout(id);
});
ipcMain.on(CH.layoutDelete, (event, id) => {
  if (!fromBridge(event)) return;
  store.saveSettings({ layouts: store.settings().layouts.filter((layout) => layout.id !== id) });
  broadcast();
});
ipcMain.handle(CH.instanceResume, (event, id) => (fromBridge(event) ? resumeInstance(id) : null));
ipcMain.handle(CH.instanceDismiss, (event, id) => {
  if (!fromBridge(event)) return false;
  const removed = instances.dismiss(id);
  if (removed) broadcast();
  return removed;
});
ipcMain.handle(CH.instanceMove, (event, id, profileId) => {
  if (!fromBridge(event)) return null;
  const moved = moveInstance(id, profileId);
  if (moved) broadcast();
  return moved;
});
ipcMain.handle(CH.instanceSetTool, (event, id, on) => {
  if (!fromBridge(event)) return false;
  instances.setTool(id, Boolean(on));
  broadcast();
  return true;
});
ipcMain.handle(CH.conversationsList, (event) =>
  fromBridge(event) ? listConversations({ exclude: ownSessionIds() }) : [],
);
ipcMain.handle(CH.conversationsAdopt, (event, sessionId, profileId) =>
  fromBridge(event) ? adoptConversation(sessionId, profileId) : null,
);
// End the Claude process running a saved card's conversation outside
// Hekaton, so the card can be resumed here.
ipcMain.handle(CH.instanceEndOrphan, async (event, id) => {
  if (!fromBridge(event)) return false;
  const pid = annotateOrphans([instances.get(id)].filter(Boolean))[0]?.runningPid;
  if (!pid) return false;
  const { ended } = await endOutsideSession(pid);
  registry = readRegistry();
  broadcast();
  return ended;
});
// Ask another machine to end one of its sessions or resume one of its cards.
ipcMain.handle(CH.fleetCommand, (event, hostId, type, cardId) => {
  if (!fromBridge(event) || typeof hostId !== "string" || typeof cardId !== "string") return null;
  return fleet.send(hostId, type, cardId);
});
// Pair this machine with a hub: the code is shown once and never kept; the
// token the hub issues goes into the local device file.
ipcMain.handle(CH.hubPair, async (event, url, code) => {
  if (!fromBridge(event) || typeof url !== "string" || typeof code !== "string")
    return { ok: false, error: "Bad request" };
  const address = url.trim();
  if (!/^wss?:\/\//i.test(address)) return { ok: false, error: "The hub address must start with ws:// or wss://" };
  try {
    const token = await pairWithHub(address, code, {
      id: device.id,
      name: device.name,
      platform: process.platform,
      app: app.getVersion(),
    });
    device = { ...device, hub: { url: address, token } };
    writeDevice(deviceFile(), device);
    applyHub();
    broadcast();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});
ipcMain.handle(CH.hubUnpair, (event) => {
  if (!fromBridge(event)) return false;
  hub?.unpair();
  hub = null;
  device = { ...device, hub: null };
  writeDevice(deviceFile(), device);
  fleet.attachHub(null);
  broadcast();
  return true;
});
ipcMain.handle(CH.instanceOrder, (event, ids) => {
  if (!fromBridge(event) || !Array.isArray(ids)) return null;
  instances.setOrder(ids.filter((id) => typeof id === "string"));
  broadcast();
  return instances.order();
});
ipcMain.handle(CH.historyList, (event) => (fromBridge(event) ? history.list() : []));
ipcMain.handle(CH.referenceList, (event) =>
  fromBridge(event)
    ? scanReference({
        projectDirs: store.profiles().map((profile) => profile.cwd),
        customRoots: store.settings().referenceRoots,
        // Memory notes: this machine's own, then whatever each other machine has chosen to share.
        memory: [
          { dir: claudeHome(), source: `${device.name} (here)` },
          ...fleet
            .hosts()
            .map((host) => ({ dir: path.join(hostDir(dataDir.dir, host.id), MIRROR_DIR), source: host.name })),
        ],
      })
    : [],
);
// Only Markdown files may be opened, which is everything the scanner lists.
ipcMain.handle(CH.referenceOpen, (event, file) =>
  fromBridge(event) && typeof file === "string" && file.endsWith(".md") ? shell.openPath(file) : null,
);
ipcMain.handle(CH.settingsSave, (event, patch) => {
  if (!fromBridge(event) || !patch || typeof patch !== "object") return null;
  const saved = store.saveSettings(patch);
  const hotkeyOk = "hotkey" in patch ? applyHotkey(saved.hotkey) : true;
  if ("keepInTray" in patch) applyTray(saved.keepInTray);
  if ("launchAtLogin" in patch) setLaunchAtLogin(saved.launchAtLogin);
  if ("shareMemory" in patch) applyMemoryMirror();
  broadcast();
  // Session windows restyle live: fonts, status colours and theme all come from here.
  for (const session of sessions.list()) {
    windows.sendToSession(session.id, CH.sessionUpdate, { ...session, fx: fx.current(), settings: saved });
  }
  return { ...saved, hotkeyOk };
});
ipcMain.handle(CH.historyResume, (event, entry) => (fromBridge(event) ? resumeFromHistory(entry) : null));
ipcMain.handle(CH.dialogPickFolder, async (event) => {
  if (!fromBridge(event)) return null;
  const result = await dialog.showOpenDialog(windows.bridgeWindow(), { properties: ["openDirectory"] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle(CH.dialogPickFile, async (event) => {
  if (!fromBridge(event)) return null;
  const result = await dialog.showOpenDialog(windows.bridgeWindow(), { properties: ["openFile"] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle(CH.appOpenDataFolder, (event) => (fromBridge(event) ? shell.openPath(dataDir.dir) : null));
// Every store is bound to a path at start-up, so switching folders restarts
// the app. The pointer moves after before-quit has flushed the cards, so the
// seed copy carries them.
ipcMain.handle(CH.appSetDataFolder, (event, folder) => {
  if (!fromBridge(event)) return false;
  const next = typeof folder === "string" && folder ? folder : null;
  app.once("will-quit", () => dataDir.set(next));
  quitting = true;
  app.relaunch();
  app.quit();
  return true;
});

app.on("second-instance", () => windows.createBridgeWindow(instances?.bridgeBounds()));

app.whenReady().then(async () => {
  const telemetryServer = await startTelemetryServer((kind, id, payload, meta) => {
    if (kind === "hook") return sessions.applyHook(id, payload);
    usage.update(payload);
    return sessions.applyStatus(id, payload, meta);
  });
  console.log(`telemetry receiver on 127.0.0.1:${telemetryServer.port}`);
  // The device id stays in the local user-data folder even when the data
  // folder is shared: it is what tells this machine's files from the others'.
  device = readDevice(path.join(app.getPath("userData"), DEVICE_FILE));
  dataDir = createDataDir({ deviceId: device.id });
  fleet = createFleet({
    dataDir: dataDir.dir,
    device,
    appVersion: app.getVersion(),
    liveSessions: () => sessions.list(),
    dormantCards: () => instances.dormant(),
    onCommand: handleFleetCommand,
    onChange: broadcast,
  });
  migrateLegacyFiles({ dir: dataDir.dir, deviceId: device.id });
  store = createStore({ dir: fleet.dir });
  history = createHistory({ dir: fleet.dir });
  migrateLegacyState({
    legacyFile: path.join(dataDir.dir, "state.json"),
    hostFile: fleet.stateFile,
    hostname: os.hostname(),
  });
  instances = createInstances({ file: fleet.stateFile });
  fx = createFx();
  usage = createUsage();
  sessions = createSessionManager(onSessionEvent, telemetryServer);
  fleet.start();
  applyMemoryMirror();
  applyHub();
  externalTails = createExternalTails(broadcast);
  watchRegistry(
    (rows) => {
      registry = rows;
      externalTails.sync(externalRows());
      broadcast();
    },
    () => claudeBinary(store.settings().claudeBinary),
  );
  applyTray(store.settings().keepInTray);
  // `--hidden` (the launch-at-login argument) starts in the tray only.
  if (!(process.argv.includes("--hidden") && tray)) showBridge();
  applyHotkey(store.settings().hotkey);
  updater = createUpdater({ onChange: broadcast, enabled: () => store.settings().autoUpdate });
  updater.start();

  // A silent login start (--hidden) stays in the tray, so it does not spawn the
  // last set of sessions; the user reopens them from the Bridge when they want.
  if (store.settings().restoreSessions && !process.argv.includes("--hidden")) restoreSessions();

  // `hekaton --launch=<profile name or id>` opens a session straight away.
  const launch = argValue("launch");
  if (launch) {
    const profile = store.findProfile(launch);
    if (profile) launchProfile(profile);
    else console.error(`--launch: no profile named "${launch}"`);
  }
});

// With a tray the app lives on after its last window; without one it ends.
app.on("window-all-closed", () => {
  if (!tray || quitting) app.quit();
});
app.on("will-quit", () => globalShortcut.unregisterAll());
app.on("session-end", flushForQuit);
// Every route out that has not already asked (the macOS menu, a second
// app.quit) is stopped here once; `quitting` marks a quit that may proceed.
app.on("before-quit", (event) => {
  if (!quitting && sessions && !confirmQuit()) {
    event.preventDefault();
    return;
  }
  quitting = true;
  flushForQuit();
  sessions?.killAll();
});
