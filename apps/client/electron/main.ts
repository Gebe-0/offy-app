import {
  app,
  BaseWindow,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  session,
  nativeImage,
  powerSaveBlocker,
} from "electron";
import type {
  Display,
  IpcMainEvent,
  IpcMainInvokeEvent,
  Rectangle,
} from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import {
  execFile as nodeExecFile,
  type ChildProcess,
} from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  signCoverUrl,
  signRequest,
  signMonitorRequest,
  signRawPayload,
  setDevSigningSecret,
  syncServerTime,
  getServerTimeOffset,
  type SignRequestInput,
} from "./crypto.js";
import {
  DEEP_LINK_SCHEME,
  findDeeplinkArg,
  parseDeeplink,
  type DeeplinkTarget,
} from "./deeplink.js";
import { TouchBarManager, type TouchBarStatePayload } from "./touchbar.js";
import { registerAuthSessionIpc } from "./auth-session-ipc.js";
import { registerSpotifyIpc } from "./spotify-ipc.js";
import { ThumbarController } from "./thumbar.js";
import { OverlayManager } from "./overlay.js";
import { detectCompositor } from "./compositor/index.js";
import { createSleepBlocker } from "./sleep-blocker.js";
import { keepsOwnCors, needsOpenCors, withOpenCors } from "./cors.js";
import { createShutdown } from "./shutdown.js";
import {
  clampResizeToArea,
  computeDragBounds,
  isInTopSnapZone,
  minimumSizeFor,
  restoreUnderCursor,
} from "./window-drag.js";
import {
  isWindows11,
  loadSnapPreviewAddon,
  NativeSnapPreview,
} from "./snap-native.js";
import { DiscordRpcManager } from "./discord.js";
import { PoTokenService } from "./youtube/potoken.js";
import { setupLocalTracks } from "./local-tracks/ipc.js";
import {
  createSavedTrackLibrary,
  setupSavedTracks,
} from "./saved-tracks/ipc.js";
import { createDiskAudioCache } from "./audio-cache/store.js";
import { setupAudioCacheIpc } from "./audio-cache/ipc.js";
import { registerStorageIpc } from "./storage-ipc.js";
import { registerNetDiagIpc } from "./netdiag-ipc.js";
import { registerUpdaterIpc } from "./updater-ipc.js";
import { setupNetProbe } from "./netprobe/ipc.js";
import {
  installNetSimulation,
  simulatedResponseStatus,
} from "./netsim/install.js";
import { registerLocalTrackScheme } from "./local-tracks/protocol.js";
import { attachZoomControls } from "./zoom.js";
import { confineToApp, handleTrusted, onTrusted } from "./ipc-guard.js";
import {
  getDeviceFingerprint,
  warmupDeviceFingerprint,
} from "./device-fingerprint.js";
import {
  YOUTUBE_REQUEST_URLS,
  youtubeOriginFor,
} from "./youtube/request-origin.js";
import { contentSecurityPolicy } from "../vite.csp.js";

let fatalExitTriggered = false;
process.on("uncaughtException", (error) => {
  console.error("\x1b[41;37m main error \x1b[0m uncaught exception:", error);
  if (!fatalExitTriggered) {
    fatalExitTriggered = true;
    setTimeout(() => app.exit(1), 500).unref();
    try {
      shutdown.quit();
    } catch {
      app.exit(1);
    }
  }
});

process.on("unhandledRejection", (reason) => {
  console.error("\x1b[41;37m main error \x1b[0m unhandled rejection:", reason);
});

// Gate aggressive GPU switches behind a crash sentinel so blocklisted GPUs self-heal on restart.
const GPU_SAFE_MODE_FLAG = path.join(
  app.getPath("userData"),
  "gpu-safe-mode.flag",
);
if (!fs.existsSync(GPU_SAFE_MODE_FLAG)) {
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
  app.commandLine.appendSwitch("enable-native-gpu-memory-buffers");
}
if (detectCompositor() !== "none") {
  app.commandLine.appendSwitch("enable-features", "GlobalShortcutsPortal");
}
registerLocalTrackScheme();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

process.env.APP_ROOT = path.join(__dirname, "..");

export const MAIN_DIST = path.join(process.env.APP_ROOT, "dist-electron");
export const RENDERER_DIST = path.join(process.env.APP_ROOT, "dist");

process.env.VITE_PUBLIC = process.env.VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, "public")
  : RENDERER_DIST;

let mainWindow: BrowserWindow | null = null;
let touchBarManager: TouchBarManager | null = null;
let overlayManager: OverlayManager | null = null;
let thumbar: ThumbarController | null = null;
let discordRpcManager: DiscordRpcManager | null = null;
let poTokenService: PoTokenService | null = null;
let updaterController: {
  startBackgroundCheck: () => void;
  stop: () => void;
} | null = null;

const isHyprlandEnv = Boolean(
  process.env.HYPRLAND_INSTANCE_SIGNATURE ||
  process.env.XDG_CURRENT_DESKTOP?.toLowerCase().includes("hyprland") ||
  process.env.XDG_SESSION_DESKTOP?.toLowerCase().includes("hyprland"),
);

function sendToMain(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

// every helper process we spawn (tracert, icon cache refresh, ...) is tracked so
// quitting can kill whatever is still running instead of leaving orphans behind
const spawnedChildren = new Set<ChildProcess>();
const execFile = ((...args: Parameters<typeof nodeExecFile>) => {
  const child = nodeExecFile(...args);
  spawnedChildren.add(child);
  child.once("exit", () => spawnedChildren.delete(child));
  child.once("error", () => spawnedChildren.delete(child));
  return child;
}) as typeof nodeExecFile;

// translucent "drop to maximize" preview shown while dragging to the top edge
let snapPreview: BaseWindow | null = null;
// compositor-driven preview (native add-on); preferred over snapPreview when built
let nativeSnap: NativeSnapPreview | null = null;

let isWindowFullScreen = false;

function syncResizable() {
  if (process.platform !== "win32" || !mainWindow || mainWindow.isDestroyed())
    return;
  const locked =
    mainWindow.isMaximized() || isWindowFullScreen || mainWindow.isFullScreen();
  if (mainWindow.isResizable() === locked) mainWindow.setResizable(!locked);
}

// maximize / restore: on windows 11 with the native add-on, a vsync-paced morph of a
// live thumbnail (see NativeSnapPreview.morph); otherwise instant
function maximizeWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const resize = () => {
    mainWindow?.maximize();
    syncResizable();
  };
  if (nativeSnap) nativeSnap.morph(resize);
  else resize();
}

function unmaximizeWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const resize = () => {
    mainWindow?.unmaximize();
    syncResizable();
  };
  if (nativeSnap) nativeSnap.morph(resize);
  else resize();
}

// single owner of "the app is going away": releases the overlay, shortcuts,
// helper processes and every window, then quits and force-exits if that stalls
const shutdown = createShutdown({
  cleanup: [
    () => overlayManager?.dispose(),
    () => {
      // drop the discord ipc socket so presence clears and nothing keeps the process alive
      discordRpcManager?.destroy();
      discordRpcManager = null;
    },
    () => {
      if (snapPreview && !snapPreview.isDestroyed()) snapPreview.destroy();
      snapPreview = null;
      nativeSnap?.destroy();
      nativeSnap = null;
    },
    () => {
      updaterController?.stop();
      updaterController = null;
      poTokenService?.destroy();
      poTokenService = null;
    },
    () => globalShortcut.unregisterAll(),
    () => {
      for (const child of spawnedChildren) {
        try {
          child.kill();
        } catch {}
      }
      spawnedChildren.clear();
    },
    () => {
      if (mainWindow && !mainWindow.isDestroyed())
        persistWindowBounds(mainWindow);
      // destroy() skips close handlers, so a hidden or stuck window cannot veto the quit
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.destroy();
      }
    },
  ],
  quit: () => app.quit(),
  forceExit: () => app.exit(0),
  watchdogMs: 4000,
});

// offy:// deeplink support

// cold-start url arrives before the window exists, stash it until renderer is ready
let pendingDeeplink: DeeplinkTarget | null = findDeeplinkArg(process.argv)
  ? parseDeeplink(findDeeplinkArg(process.argv)!)
  : null;

function deliverDeeplink(target: DeeplinkTarget | null) {
  if (!target) return;
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isLoading()
  ) {
    mainWindow.webContents.send("deeplink:open", target);
  } else {
    pendingDeeplink = target;
  }
}

function flushPendingDeeplink() {
  if (pendingDeeplink && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("deeplink:open", pendingDeeplink);
    pendingDeeplink = null;
  }
}

const DEFAULT_WINDOW_WIDTH = 1200;
const DEFAULT_WINDOW_HEIGHT = 780;
const MIN_WINDOW_WIDTH = 1100;
const MIN_WINDOW_HEIGHT = 705;

type WindowBoundsPreference = { enabled: boolean; bounds?: Rectangle };

let windowBoundsPreference: WindowBoundsPreference | undefined;

function windowBoundsPath() {
  return path.join(app.getPath("userData"), "window-bounds.json");
}

function getWindowBoundsPreference(): WindowBoundsPreference {
  if (windowBoundsPreference) return windowBoundsPreference;
  try {
    const saved = JSON.parse(fs.readFileSync(windowBoundsPath(), "utf8"));
    if (saved?.enabled === true) {
      const bounds = saved.bounds;
      const valid =
        bounds &&
        [bounds.x, bounds.y, bounds.width, bounds.height].every(
          Number.isSafeInteger,
        ) &&
        bounds.width > 0 &&
        bounds.height > 0;
      return (windowBoundsPreference = valid
        ? { enabled: true, bounds }
        : { enabled: true });
    }
  } catch {
    // Missing or unreadable state falls back to the default window geometry.
  }
  return (windowBoundsPreference = { enabled: false });
}

function saveWindowBoundsPreference(enabled: boolean, win: BrowserWindow) {
  const next = enabled
    ? { enabled, bounds: win.getNormalBounds() }
    : { enabled };
  const target = windowBoundsPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(next));
  fs.renameSync(`${target}.tmp`, target);
  windowBoundsPreference = next;
}

function persistWindowBounds(win: BrowserWindow) {
  if (!getWindowBoundsPreference().enabled) return;
  try {
    saveWindowBoundsPreference(true, win);
  } catch (error) {
    console.warn("Could not save window bounds", error);
  }
}

function isMainWindowFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const win = mainWindow;
  return Boolean(
    win &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame,
  );
}

function createWindow() {
  const saved = getWindowBoundsPreference().bounds;
  const area = saved && screen.getDisplayMatching(saved).workArea;
  const min =
    area &&
    minimumSizeFor(
      { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT },
      area,
    );
  let bounds: Rectangle | undefined;
  if (saved && area && min) {
    const width = Math.min(area.width, Math.max(min.width, saved.width));
    const height = Math.min(area.height, Math.max(min.height, saved.height));
    bounds = {
      width,
      height,
      x: Math.max(area.x, Math.min(saved.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(saved.y, area.y + area.height - height)),
    };
  }
  const devOrigin = (() => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (!devUrl) return undefined;
    try {
      return new URL(devUrl).origin;
    } catch {
      return undefined;
    }
  })();

  mainWindow = new BrowserWindow({
    title: "OFFY",
    icon: path.join(process.env.VITE_PUBLIC!, "icon.png"),
    show: false,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    ...bounds,
    minWidth: min ? min.width : MIN_WINDOW_WIDTH,
    minHeight: min ? min.height : MIN_WINDOW_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    fullscreenable: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      additionalArguments: [
        ...(isHyprlandEnv ? ["--offy-hyprland=1"] : []),
        ...(devOrigin ? [`--offy-dev-origin=${devOrigin}`] : []),
      ],
      devTools: !app.isPackaged,
      backgroundThrottling: false, // keeps audio timer and playback ticks running when app is in background or another workspace
      webSecurity: true,
    },
  });

  const win = mainWindow;
  win.on("close", () => persistWindowBounds(win));

  // sync window state changes to renderer
  const broadcastWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("window:state-changed", {
      isMaximized: mainWindow.isMaximized(),
      isFullScreen: isWindowFullScreen || mainWindow.isFullScreen(),
      isVisible: mainWindow.isVisible() && !mainWindow.isMinimized(),
    });
  };

  // no edge resizing while maximized / fullscreen: the top edge would otherwise show the
  // resize cursor and grabbing it to drag the window down resizes it instead
  const onMaximizeStateChanged = () => {
    syncResizable();
    broadcastWindowState();
  };
  mainWindow.on("maximize", onMaximizeStateChanged);
  mainWindow.on("unmaximize", onMaximizeStateChanged);
  mainWindow.on("enter-full-screen", () => {
    isWindowFullScreen = true;
    onMaximizeStateChanged();
  });
  mainWindow.on("leave-full-screen", () => {
    isWindowFullScreen = false;
    onMaximizeStateChanged();
    // On Windows with frameless windows, when leaving fullscreen after being maximized,
    // ensure the window bounds re-dock strictly to the display's workArea so the taskbar is visible.
    if (
      process.platform === "win32" &&
      mainWindow &&
      !mainWindow.isDestroyed()
    ) {
      if (mainWindow.isMaximized()) {
        const display = screen.getDisplayMatching(mainWindow.getBounds());
        const bounds = mainWindow.getBounds();
        if (bounds.height >= display.bounds.height) {
          mainWindow.setBounds(display.workArea);
        }
      }
    }
  });
  // transparent windows "maximize" by filling the work area, so catch it on resize too
  mainWindow.on("resize", syncResizable);

  const fitMinimumToDisplay = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const area = screen.getDisplayMatching(mainWindow.getBounds()).workArea;
    const min = minimumSizeFor(
      { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT },
      area,
    );
    const [width, height] = mainWindow.getMinimumSize();
    if (width !== min.width || height !== min.height) {
      mainWindow.setMinimumSize(min.width, min.height);
    }
  };

  const keepInsideWorkArea = () => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      mainWindow.isMaximized() ||
      mainWindow.isFullScreen()
    ) {
      return;
    }
    fitMinimumToDisplay();
    const bounds = mainWindow.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const next = clampResizeToArea(bounds, area);
    if (
      next.x !== bounds.x ||
      next.y !== bounds.y ||
      next.width !== bounds.width ||
      next.height !== bounds.height
    ) {
      mainWindow.setBounds(next);
    }
  };

  mainWindow.on("resized", keepInsideWorkArea);
  mainWindow.on("moved", fitMinimumToDisplay);
  screen.on("display-metrics-changed", fitMinimumToDisplay);
  screen.on("display-added", fitMinimumToDisplay);
  screen.on("display-removed", fitMinimumToDisplay);
  mainWindow.once("closed", () => {
    screen.off("display-metrics-changed", fitMinimumToDisplay);
    screen.off("display-added", fitMinimumToDisplay);
    screen.off("display-removed", fitMinimumToDisplay);
  });
  keepInsideWorkArea();
  mainWindow.on("minimize", () => {
    broadcastWindowState();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("window:minimized");
  });
  mainWindow.on("restore", () => {
    broadcastWindowState();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("window:restored");
  });
  mainWindow.on("hide", broadcastWindowState);
  mainWindow.on("show", broadcastWindowState);

  confineToApp(mainWindow.webContents);

  const rendererCrashTimestamps: number[] = [];
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error(
      `\x1b[41;37m crash \x1b[0m renderer process gone (reason: ${details.reason}, exitCode: ${details.exitCode})`,
    );
    if (details.reason === "clean-exit" || shutdown.isQuitting()) return;
    if (details.reason === "crashed" || details.reason === "oom") {
      try {
        fs.writeFileSync(GPU_SAFE_MODE_FLAG, `${Date.now()}\n`, "utf8");
      } catch {}
    }
    const now = Date.now();
    rendererCrashTimestamps.push(now);
    while (
      rendererCrashTimestamps.length > 0 &&
      now - rendererCrashTimestamps[0]! > 60_000
    ) {
      rendererCrashTimestamps.shift();
    }
    if (
      rendererCrashTimestamps.length <= 2 &&
      mainWindow &&
      !mainWindow.isDestroyed()
    ) {
      mainWindow.webContents.reload();
    }
  });

  mainWindow.webContents.on("unresponsive", () => {
    console.warn(
      "\x1b[43;30m window \x1b[0m window is temporarily unresponsive",
    );
  });

  mainWindow.webContents.on("responsive", () => {
    console.log("\x1b[42;30m window \x1b[0m window became responsive");
  });

  mainWindow.webContents.on("console-message", (_event, level, message) => {
    const cleanMsg = message.replace(/%c/g, "").trim();
    if (level >= 3) {
      console.error(`\x1b[41;37m renderer error \x1b[0m ${cleanMsg}`);
    } else if (level === 2) {
      console.warn(`\x1b[43;30m renderer warn \x1b[0m ${cleanMsg}`);
    } else if (process.env.VITE_DEV_SERVER_URL) {
      console.log(`\x1b[44;37m renderer \x1b[0m ${cleanMsg}`);
    }
  });

  mainWindow.webContents.on("before-input-event", (_event, input) => {
    if (!app.isPackaged && input.type === "keyDown") {
      if (
        input.key === "F12" ||
        ((input.control || input.meta) &&
          input.shift &&
          input.key.toLowerCase() === "i")
      ) {
        mainWindow?.webContents.toggleDevTools();
      }
    }
  });
  attachZoomControls(mainWindow, MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);

  if (process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void mainWindow.loadFile(path.join(RENDERER_DIST, "index.html"));
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  // renderer ready, deliver any cold-start deeplink waiting in the queue
  mainWindow.webContents.on("did-finish-load", () => {
    flushPendingDeeplink();
  });

  mainWindow.on("closed", () => {
    // a hidden drag-snap preview would otherwise keep window-all-closed from firing
    if (snapPreview && !snapPreview.isDestroyed()) snapPreview.destroy();
    snapPreview = null;
    nativeSnap?.destroy();
    nativeSnap = null;
    poTokenService?.destroy();
    mainWindow = null;
    if (process.platform === "darwin") {
      // macOS keeps the app alive without windows; the overlay can be rebuilt on activate
      overlayManager?.destroy();
    } else {
      // closing the main window (title bar button, taskbar, alt+f4) ends the whole app
      shutdown.quit();
    }
  });

  touchBarManager?.setMainWindow(mainWindow);
  overlayManager?.setMainWindow(mainWindow);
  mainWindow.on("show", () => thumbar?.refresh());
  mainWindow.on("restore", () => thumbar?.refresh());
}

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.warn(
    "\n\x1b[33m[OFFY]\x1b[0m Another instance of OFFY is already running in the background. Exiting development instance.\nTo run in development mode, please close the running OFFY application first.\n",
  );
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    // running instance gets here when xdg-open / os launches offy:// again
    const raw = findDeeplinkArg(argv);
    if (shutdown.isQuitting()) {
      // this process is on its way out and can no longer show a window; the new
      // launch already handed over to us and exited, so start a fresh instance
      // once we are gone instead of swallowing the launch
      const relaunchArgs = process.argv
        .slice(1)
        .filter((a) => !a.startsWith("--inspect"));
      if (raw && !relaunchArgs.includes(raw)) relaunchArgs.push(raw);
      app.relaunch({ args: relaunchArgs });
      app.exit(0);
      return;
    }
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    if (raw) deliverDeeplink(parseDeeplink(raw));
  });

  // macos cold-start / running deeplink delivery
  app.on("open-url", (event, url) => {
    event.preventDefault();
    deliverDeeplink(parseDeeplink(url));
  });

  app.whenReady().then(() => {
    if (!app.isPackaged && process.env.OFFY_DEV_SIGNING_SECRET) {
      setDevSigningSecret(process.env.OFFY_DEV_SIGNING_SECRET);
      console.log(
        "\x1b[43;30m signer \x1b[0m dev signing secret active (unpackaged build only)",
      );
    }

    // register offy:// so browsers / xdg-open route share links to us
    // (on linux the packaged .desktop carries the mime handler too)
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [
        path.resolve(process.argv[1]!),
      ]);
    } else {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
    }
    const savedTracks = createSavedTrackLibrary();
    const diskAudioCache = createDiskAudioCache(
      path.join(app.getPath("userData"), "audio-cache"),
    );
    setupLocalTracks(savedTracks, diskAudioCache, isMainWindowFrame);
    setupSavedTracks(savedTracks, isMainWindowFrame);
    setupAudioCacheIpc(diskAudioCache, isMainWindowFrame);
    installNetSimulation(session.defaultSession);
    setupNetProbe();
    if (process.platform === "darwin") {
      touchBarManager = new TouchBarManager();
    }

    const updateSleepBlocker = createSleepBlocker(powerSaveBlocker);
    thumbar = new ThumbarController(
      () => mainWindow,
      (type) => {
        if (mainWindow && !mainWindow.isDestroyed())
          mainWindow.webContents.send("overlay:action", { type });
      },
    );
    const handlePlaybackState = (state: TouchBarStatePayload) => {
      updateSleepBlocker(state.status);
      thumbar?.update(state);
      touchBarManager?.updateState(state);
      poTokenService?.setPlaybackActive(
        state.status === "playing" ||
          state.status === "loading" ||
          state.status === "buffering",
      );
    };
    onTrusted(
      "playback:state-changed",
      (_event, state: TouchBarStatePayload) => handlePlaybackState(state),
      isMainWindowFrame,
    );
    onTrusted(
      "touchbar:update-state",
      (_event, state: TouchBarStatePayload) => handlePlaybackState(state),
      isMainWindowFrame,
    );

    overlayManager = new OverlayManager(
      path.join(__dirname, "preload.cjs"),
      RENDERER_DIST,
    );
    overlayManager.setMainWindow(mainWindow);
    // F in the overlay: the window grows back out of the pill (windows 11 + add-on)
    overlayManager.setFocusMainHandler((restore) => {
      const overlay = overlayManager;
      if (nativeSnap && overlay) {
        overlay.holdForTransition(); // it is closed (hidden) once the transform lands
        void nativeSnap.fromOverlay(overlay.getWindow(), restore, () =>
          overlay.closeOverlay(),
        );
      } else restore();
    });
    overlayManager.setRestoreInterceptor(() => {
      const overlay = overlayManager;
      if (!nativeSnap || !overlay || !nativeSnap.takeRestoredCloaked())
        return false;
      void nativeSnap.fromOverlay(
        overlay.getWindow(),
        () => {},
        () => overlay.closeOverlay(),
        true,
      );
      return true;
    });
    overlayManager.registerShortcut();
    overlayManager.registerMediaShortcuts();

    discordRpcManager = new DiscordRpcManager();
    poTokenService = new PoTokenService(
      path.join(__dirname, "potoken-preload.cjs"),
    );

    // window controls (all guarded to trusted app senders)
    handleTrusted(
      "window:minimize",
      () => {
        // cannot minimize a native fullscreen window or under hyprland tiling wm
        if (
          !mainWindow ||
          mainWindow.isDestroyed() ||
          mainWindow.isFullScreen() ||
          isHyprlandEnv
        )
          return;
        // windows 11 + add-on: the window flies into the overlay pill it is about to become
        if (
          nativeSnap &&
          overlayManager?.willShowOnMinimize() &&
          overlayManager.isReadyForTransition()
        ) {
          const overlay = overlayManager;
          void nativeSnap.toOverlay(
            (beforeShow) => overlay.openForTransition(beforeShow),
            () => {
              if (mainWindow && !mainWindow.isDestroyed())
                mainWindow.minimize();
            },
          );
          return;
        }
        mainWindow.minimize();
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:toggle-maximize",
      () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        // on macos, frameless windows enter native fullscreen mode
        if (process.platform === "darwin") {
          mainWindow.setFullScreen(!mainWindow.isFullScreen());
        } else {
          if (isWindowFullScreen || mainWindow.isFullScreen()) {
            isWindowFullScreen = false;
            mainWindow.setFullScreen(false);
          } else if (mainWindow.isMaximized()) {
            unmaximizeWindow();
          } else {
            maximizeWindow();
          }
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:toggle-fullscreen",
      () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        isWindowFullScreen = !isWindowFullScreen;
        mainWindow.setFullScreen(isWindowFullScreen);
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:set-fullscreen",
      (_event, flag: boolean) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (typeof flag === "boolean") {
          isWindowFullScreen = flag;
          mainWindow.setFullScreen(flag);
        } else {
          isWindowFullScreen = !isWindowFullScreen;
          mainWindow.setFullScreen(isWindowFullScreen);
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:close",
      () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:is-maximized",
      () => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        return mainWindow.isMaximized();
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:is-fullscreen",
      () => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        return isWindowFullScreen || mainWindow.isFullScreen();
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "window:get-remember-bounds",
      () => getWindowBoundsPreference().enabled,
      isMainWindowFrame,
    );
    handleTrusted(
      "window:set-remember-bounds",
      (_event, enabled: unknown) => {
        if (!mainWindow || typeof enabled !== "boolean") {
          throw new Error("Invalid window bounds preference request");
        }
        saveWindowBoundsPreference(enabled, mainWindow);
        return enabled;
      },
      isMainWindowFrame,
    );

    handleTrusted("app:get-version", () => app.getVersion());

    handleTrusted(
      "device:get-fingerprint",
      () => getDeviceFingerprint(),
      isMainWindowFrame,
    );
    warmupDeviceFingerprint();

    let lastIconBytes: Buffer | null = null;
    // serialize fs work on the icon theme so rapid accent switches cannot
    // leave an install and a remove interleaved
    let linuxIconTask: Promise<void> = Promise.resolve();

    // linux dash/taskbar/launcher icons come from the freedesktop icon theme,
    // not from the window (wayland has no window-icon protocol at all, and
    // gnome ignores _NET_WM_ICON), so persist the rendered branding icon into
    // the user-level hicolor theme and refresh caches best-effort.
    //
    // sizes mirror every one the .deb ships in /usr/share/icons/hicolor so the
    // dock keeps exact-match resolution across the whole range (an
    // exact 48px hit beats a themed lookup into our 512px icon).
    const HICON_SIZES = [16, 32, 48, 64, 128, 256, 512] as const;

    const linuxDataHome = () =>
      process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
        ? process.env.XDG_DATA_HOME
        : path.join(os.homedir(), ".local", "share");

    const appIconPaths = (iconName: string) =>
      HICON_SIZES.map((size) => {
        const dir = path.join(
          linuxDataHome(),
          "icons",
          "hicolor",
          `${size}x${size}`,
          "apps",
        );
        return { size, dir, file: path.join(dir, `${iconName}.png`) };
      });

    const refreshLinuxIconCaches = () => {
      const dataHome = linuxDataHome();
      const tryOnce = (cmd: string, args: string[]) => {
        try {
          // missing binaries (and their output) are ignored quietly
          execFile(cmd, args, { timeout: 5000 }, () => {});
        } catch {}
      };
      // gtk's icon cache is the only one our injected files affect;
      // update-desktop-database rebuilds the MIME cache and never touches
      // icons
      tryOnce("gtk-update-icon-cache", [
        "-f",
        "-t",
        path.join(dataHome, "icons", "hicolor"),
      ]);
    };

    // electron-builder writes `desktopName` into the packaged package.json
    // (syncDesktopName) and uses it for /usr/share/applications/<name>.desktop
    // and the Icon= key; app.getDesktopFileName() doesn't exist in this
    // Electron, so read the field Electron would.
    const resolveLinuxDesktopIconName = async (): Promise<string> => {
      try {
        const raw = await fs.promises.readFile(
          path.join(app.getAppPath(), "package.json"),
          "utf8",
        );
        const desktopName = JSON.parse(raw)?.desktopName as unknown;
        if (typeof desktopName === "string" && desktopName.trim()) {
          return desktopName.trim();
        }
      } catch {}
      return "offy";
    };

    const installLinuxAppIcon = async (iconName: string, png: Buffer) => {
      const source = nativeImage.createFromBuffer(png);
      if (source.isEmpty()) return;
      for (const { size, dir, file } of appIconPaths(iconName)) {
        await fs.promises.mkdir(dir, { recursive: true });
        // the incoming bitmap IS 512px; keep its exact bytes there and
        // downscale for every other directory in the theme
        if (size === 512) {
          await fs.promises.writeFile(file, png);
        } else {
          await fs.promises.writeFile(
            file,
            source
              .resize({ width: size, height: size, quality: "best" })
              .toPNG(),
          );
        }
      }
      refreshLinuxIconCaches();
    };

    const removeLinuxAppIcon = async (iconName: string) => {
      let removedAny = false;
      for (const { file } of appIconPaths(iconName)) {
        try {
          // only real removals (and the cache refresh) matter; force keeps
          // an already-missing file silent
          await fs.promises.access(file);
          removedAny = true;
          await fs.promises.rm(file, { force: true });
        } catch {}
      }
      if (removedAny) refreshLinuxIconCaches();
    };

    handleTrusted(
      "app:set-icon",
      async (_event, dataUrl: string, options?: { isDefault?: boolean }) => {
        if (!mainWindow || !dataUrl) return;
        try {
          const icon = nativeImage.createFromDataURL(dataUrl);
          if (!icon.isEmpty()) {
            mainWindow.setIcon(icon);
            if (process.platform === "darwin" && app.dock) {
              app.dock.setIcon(icon);
            }
            // linux: apply to the icon dash/taskbar actually shows. only in the
            // packaged app so dev runs do not pollute the user's icon theme.
            if (process.platform === "linux" && app.isPackaged) {
              const png = /^data:image\/png;base64,(.+)$/.exec(dataUrl)?.[1];
              if (png) {
                const bytes = Buffer.from(png, "base64");
                // chain onto the previous icon task so a fast accent switch
                // (e.g. spotify then default) cannot interleave install/remove
                const runIconTask = async () => {
                  try {
                    if (options?.isDefault) {
                      // branding back to stock: drop the injected icon and let the
                      // packaged system icon win again
                      lastIconBytes = null;
                      await removeLinuxAppIcon(
                        await resolveLinuxDesktopIconName(),
                      );
                    } else if (!lastIconBytes || !lastIconBytes.equals(bytes)) {
                      lastIconBytes = bytes;
                      await installLinuxAppIcon(
                        await resolveLinuxDesktopIconName(),
                        bytes,
                      );
                    }
                  } catch (err) {
                    console.error(
                      "\x1b[41;37m icon \x1b[0m set-icon error:",
                      err,
                    );
                  }
                };
                linuxIconTask = linuxIconTask.then(runIconTask);
              }
            }
          }
        } catch (err) {
          console.error("\x1b[41;37m icon \x1b[0m set-icon error:", err);
        }
      },
      isMainWindowFrame,
    );

    const isAppWebContents = (webContentsId?: number): boolean => {
      if (webContentsId == null) return false;
      if (
        mainWindow &&
        !mainWindow.isDestroyed() &&
        webContentsId === mainWindow.webContents.id
      ) {
        return true;
      }
      const overlayWin = overlayManager?.getWindow();
      if (
        overlayWin &&
        !overlayWin.isDestroyed() &&
        webContentsId === overlayWin.webContents.id
      ) {
        return true;
      }
      return false;
    };

    session.defaultSession.webRequest.onBeforeSendHeaders(
      {
        urls: [
          ...YOUTUBE_REQUEST_URLS,
          "*://api.music.apple.com/*",
          "*://amp-api.music.apple.com/*",
        ],
      },
      (details, callback) => {
        if (!isAppWebContents(details.webContentsId)) {
          callback({ requestHeaders: details.requestHeaders });
          return;
        }
        const requestHeaders: Record<string, string> = {};
        let userAgentOverride: string | undefined;
        for (const [name, value] of Object.entries(details.requestHeaders)) {
          const lower = name.toLowerCase();
          if (lower === "x-liner-user-agent" || lower === "x-offy-user-agent") {
            userAgentOverride = value;
          } else if (lower !== "origin" && lower !== "referer") {
            requestHeaders[name] = value;
          }
        }
        const origin = details.url.includes("music.apple.com/")
          ? "https://music.apple.com"
          : youtubeOriginFor(details.url);
        requestHeaders["Origin"] = origin;
        requestHeaders["Referer"] = `${origin}/`;
        if (userAgentOverride) {
          for (const name of Object.keys(requestHeaders)) {
            if (name.toLowerCase() === "user-agent")
              delete requestHeaders[name];
          }
          requestHeaders["User-Agent"] = userAgentOverride;
        }
        callback({ requestHeaders });
      },
    );

    // Scope CORS relaxation strictly to trusted app windows and enforce CSP on app documents.
    const appCspHeader = contentSecurityPolicy(!app.isPackaged);
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (!isAppWebContents(details.webContentsId)) {
        callback({});
        return;
      }
      const cors: { responseHeaders?: Record<string, string[]> } =
        needsOpenCors(details.url, !app.isPackaged)
          ? withOpenCors(
              details.responseHeaders,
              details.method,
              keepsOwnCors(details.url, !app.isPackaged),
            )
          : {};
      const statusLine = simulatedResponseStatus(details.url, details.method);
      const isAppDoc =
        details.resourceType === "mainFrame" &&
        (details.url.startsWith("file:") ||
          (process.env.VITE_DEV_SERVER_URL &&
            details.url.startsWith(process.env.VITE_DEV_SERVER_URL)));
      const responseHeaders = isAppDoc
        ? {
            ...(cors.responseHeaders ?? details.responseHeaders),
            "Content-Security-Policy": [appCspHeader],
          }
        : cors.responseHeaders;
      callback(
        statusLine
          ? {
              responseHeaders: responseHeaders ?? details.responseHeaders,
              statusLine,
            }
          : responseHeaders
            ? { responseHeaders }
            : {},
      );
    });

    let lastSavedExportPath: string | null = null;

    session.defaultSession.on("will-download", (_event, item) => {
      item.once("done", (_e, state) => {
        if (state === "completed") {
          lastSavedExportPath = item.getSavePath();
        }
      });
    });

    registerStorageIpc(isMainWindowFrame, () => lastSavedExportPath);

    // manual window move for windows/macos, anchored on the system cursor.
    // linux uses css app-region instead (see useWindowDrag): wayland ignores setPosition.
    // moves go through setBounds with the size locked at drag start: setPosition
    // on scaled / mixed-dpi windows displays rounds the size and grows the window
    // (see window-drag.ts)
    let dragStartCursor: { x: number; y: number } | null = null;
    let dragging = false; // between the renderer's drag-start and drag-end
    let dragStartBounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    } | null = null;

    const beginDrag = () => {
      if (!mainWindow) return;
      dragStartCursor = screen.getCursorScreenPoint();
      dragStartBounds = mainWindow.getBounds();
    };

    // drag-to-top snap (windows only). the custom drag bypasses aero snap, so we
    // mirror it: touching the top edge shows windows' own acrylic blur over the work
    // area (over every other app, under ours); pulling away hides it; dropping
    // maximizes instantly.
    //
    // why there is no js animation: a backdrop window resized from js can't be smooth
    // (dwm recomputes the acrylic per resize and main-process timers aren't vsync), so
    // the preview is placed at its final size once and shown / hidden; windows itself
    // draws the transition. nothing runs per frame, so nothing can stutter.
    // the drag never pays for it either: no screen capture, the preview is a bare
    // native window created (and primed) in the background after startup, and per
    // drag move only a couple of cheap checks run.
    // a windows 11 exclusive (elsewhere dragging to the top just moves the window)
    const snapEnabled = isWindows11();
    // acrylic needs windows 11 22h2 (build 22621)+; older builds get a flat tint
    const acrylicSupported =
      snapEnabled && Number(os.release().split(".")[2] ?? 0) >= 22621;
    const SNAP_RELEASE_PX = 24; // armed snap holds until the cursor is this far below the edge
    const SNAP_INSET = 8; // gap between the preview and the work area edges

    let snapReady = false;
    let snapArmed = false;
    let snapDisplay: Display | null = null;
    let previewVisible = false;
    let mainRaised = false;
    let mainWasOnTop = false;
    let previewHideTimer: ReturnType<typeof setTimeout> | null = null;

    const previewRectFor = (display: Display): Rectangle => {
      const area = display.workArea;
      return {
        x: area.x + SNAP_INSET,
        y: area.y + SNAP_INSET,
        width: area.width - SNAP_INSET * 2,
        height: area.height - SNAP_INSET * 2,
      };
    };

    const createSnapPreview = () => {
      if (snapPreview && !snapPreview.isDestroyed()) return;
      // a bare native window (no web contents); the tint is its background colour
      // (#AARRGGBB) over the acrylic. it is NOT always-on-top: shown, it lands at the
      // top of the normal band (above every other app) while ours is raised above it,
      // so it can never cover us, not even for a frame
      const preview = new BaseWindow({
        show: false,
        frame: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        ...(acrylicSupported
          ? {
              backgroundMaterial: "acrylic" as const,
              backgroundColor: "#29808080",
            }
          : { transparent: true, backgroundColor: "#9a767676" }),
      });
      snapPreview = preview;
      preview.setIgnoreMouseEvents(true);
      preview.on("closed", () => {
        snapReady = false;
        previewVisible = false;
      });
      // prime: show it once off-screen at full size so dwm sets up the backdrop now,
      // not on the first real snap
      const primary = screen.getPrimaryDisplay();
      const rect = previewRectFor(primary);
      preview.setBounds({
        x: -32000,
        y: -32000,
        width: rect.width,
        height: rect.height,
      });
      preview.showInactive();
      setTimeout(() => {
        if (preview.isDestroyed()) return;
        preview.hide();
        snapReady = true;
      }, 300);
    };

    // one-time cost (creating + priming the window), paid in the background, never in a drag
    if (snapEnabled) {
      const warmUp = () => {
        if (dragStartCursor) {
          setTimeout(warmUp, 1000);
          return;
        }
        // preferred: the compositor-driven native preview (smooth, no per-frame work)
        const addon = loadSnapPreviewAddon(
          process.env.APP_ROOT ?? path.join(__dirname, ".."),
        );
        if (addon) {
          nativeSnap = NativeSnapPreview.create(addon, () => mainWindow, {
            insetDip: SNAP_INSET,
            tuckInsetDip: 20,
            radiusDip: 8,
            growMs: 220,
            collapseMs: 240,
            tint: 0x29808080,
            tintNoBlur: 0x9a767676,
          });
          if (nativeSnap) {
            nativeSnap.prime(screen.getPrimaryDisplay());
            overlayManager?.enablePrewarm(); // the first hand-off to the overlay starts at once
            return;
          }
        }
        if (!addon)
          console.warn(
            "[snap-preview] native add-on not available (using the plain preview)",
          );
        // fallback: a plain acrylic window, shown / hidden without animation
        try {
          createSnapPreview();
        } catch {
          // no preview: drop-to-maximize still works
        }
      };
      app.whenReady().then(() => setTimeout(warmUp, 2500));
    }

    const raiseMain = () => {
      if (!mainWindow || mainWindow.isDestroyed() || mainRaised) return;
      mainRaised = true;
      mainWasOnTop = mainWindow.isAlwaysOnTop();
      mainWindow.setAlwaysOnTop(true, "pop-up-menu");
    };

    const lowerMain = () => {
      if (!mainRaised) return;
      mainRaised = false;
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.setAlwaysOnTop(mainWasOnTop);
    };

    const hidePreview = () => {
      if (previewHideTimer) {
        clearTimeout(previewHideTimer);
        previewHideTimer = null;
      }
      if (previewVisible && snapPreview && !snapPreview.isDestroyed())
        snapPreview.hide();
      previewVisible = false;
      lowerMain();
    };

    const armSnap = (display: Display) => {
      snapArmed = true;
      snapDisplay = display;
      if (nativeSnap) {
        nativeSnap.arm(display);
        return;
      }
      const preview = snapPreview;
      // not ready yet: still armed for drop-to-maximize, just no preview this time
      if (!snapReady || !preview || preview.isDestroyed()) return;
      if (previewHideTimer) {
        clearTimeout(previewHideTimer);
        previewHideTimer = null;
      }
      raiseMain(); // first, so the preview can only ever appear below us
      preview.setBounds(previewRectFor(display));
      if (!previewVisible) {
        preview.showInactive();
        // top of the normal band: above every other app, still below our raised window
        preview.moveTop();
        previewVisible = true;
      }
    };

    const disarmSnap = () => {
      snapArmed = false;
      snapDisplay = null;
      if (nativeSnap) {
        nativeSnap.collapse();
        return;
      }
      hidePreview();
    };

    const settleSnap = () => {
      const display = snapEnabled && snapArmed ? snapDisplay : null;
      if (
        !display ||
        !mainWindow ||
        mainWindow.isDestroyed() ||
        mainWindow.isMaximized()
      ) {
        if (snapArmed || previewVisible) disarmSnap();
        else nativeSnap?.follow();
        return;
      }
      snapArmed = false;
      snapDisplay = null;
      const area = display.workArea;
      const from = mainWindow.getBounds();
      // park the window inside the target display first (same size, no resize) so
      // electron maximizes onto the display under the cursor
      const parked = {
        ...from,
        x:
          from.width >= area.width
            ? area.x
            : Math.min(
                Math.max(from.x, area.x),
                area.x + area.width - from.width,
              ),
        y: Math.max(from.y, area.y),
      };
      if (parked.x !== from.x || parked.y !== from.y)
        mainWindow.setBounds(parked);
      // the window morphs into the screen over the blur (native add-on), or fills it at
      // once with the plain fallback preview
      if (nativeSnap) {
        nativeSnap.morph(() => {
          mainWindow?.maximize();
          syncResizable();
        });
        return;
      }
      mainWindow.maximize();
      syncResizable();
      if (previewVisible) previewHideTimer = setTimeout(hidePreview, 120);
      else lowerMain();
    };

    const trackSnap = (cursor: { x: number; y: number }) => {
      const display = screen.getDisplayNearestPoint(cursor);
      // arms on the very top edge; once armed it holds until the cursor clearly
      // leaves (like windows), so a small wobble doesn't flicker it away
      const holding =
        snapArmed &&
        snapDisplay?.id === display.id &&
        isInTopSnapZone(cursor, display.bounds, SNAP_RELEASE_PX);
      if (holding || isInTopSnapZone(cursor, display.bounds)) {
        if (!snapArmed || snapDisplay?.id !== display.id) armSnap(display);
      } else if (snapArmed) {
        disarmSnap();
      } else {
        nativeSnap?.follow(); // collapsing: keep the box on the window
      }
    };

    // dragging a maximized window out: restore it under the cursor instead of
    // jumping back to wherever it was before maximize (instant, like windows)
    const restoreForDrag = () => {
      if (!mainWindow) return;
      const maximized = mainWindow.getBounds();
      const normal = mainWindow.getNormalBounds();
      const restoredSize =
        normal.width > 0 &&
        normal.height > 0 &&
        (normal.width < maximized.width || normal.height < maximized.height)
          ? normal
          : null;
      const targetUnderCursor = (size: { width: number; height: number }) =>
        restoreUnderCursor(maximized, size, screen.getCursorScreenPoint());
      const resize = () => {
        if (!mainWindow) return;
        mainWindow.unmaximize();
        mainWindow.setBounds(
          targetUnderCursor(restoredSize ?? mainWindow.getBounds()),
        );
        syncResizable();
        // the drag continues from where the window landed
        if (dragging) beginDrag();
      };
      // windows 11 + add-on: the window shrinks down into place under the cursor and
      // keeps following it (see followMorph in drag-move)
      if (nativeSnap) nativeSnap.morphDragOut(resize);
      else resize();
    };

    ipcMain.on("window:drag-start", () => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFullScreen())
        return;
      dragging = true;
      if (mainWindow.isMaximized()) restoreForDrag();
      beginDrag();
    });

    ipcMain.on("window:drag-end", () => {
      dragging = false;
      dragStartCursor = null;
      dragStartBounds = null;
      if (snapEnabled) settleSnap();
    });

    ipcMain.on("window:drag-move", () => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFullScreen())
        return;
      if (mainWindow.isMaximized()) {
        restoreForDrag();
        beginDrag();
      }
      if (!dragStartCursor || !dragStartBounds) beginDrag();
      if (!dragStartCursor || !dragStartBounds) return;

      const cursor = screen.getCursorScreenPoint();
      const next = computeDragBounds(dragStartBounds, dragStartCursor, cursor);
      const cur = mainWindow.getBounds();
      if (
        next.x !== cur.x ||
        next.y !== cur.y ||
        next.width !== cur.width ||
        next.height !== cur.height
      ) {
        mainWindow.setBounds(next);
      }
      nativeSnap?.followMorph(); // restoring from maximize: keep the morph on the window
      if (snapEnabled) trackSnap(cursor);
    });

    // signing ipc handlers (confined strictly to mainWindow main frame)
    handleTrusted(
      "signer:sign-cover-url",
      (_event, payload: string) => {
        try {
          return signCoverUrl(payload);
        } catch (err: any) {
          console.error("\x1b[41;37m signer \x1b[0m signCoverUrl error:", err);
          return payload;
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "signer:sign-request",
      (_event, request: SignRequestInput) => {
        try {
          return signRequest(request);
        } catch (err: any) {
          console.error("\x1b[41;37m signer \x1b[0m signRequest error:", err);
          return { error: String(err?.message || err) };
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "signer:sign-monitor-request",
      (_event, request: SignRequestInput) => {
        try {
          return signMonitorRequest(request);
        } catch (err: any) {
          console.error(
            "\x1b[41;37m signer \x1b[0m signMonitorRequest error:",
            err,
          );
          return { error: String(err?.message || err) };
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "signer:sign-raw-payload",
      (_event, payload: number[] | Uint8Array) => {
        try {
          const buf = Buffer.from(payload);
          return signRawPayload(buf);
        } catch (err) {
          console.error(
            "\x1b[41;37m signer \x1b[0m signRawPayload error:",
            err,
          );
          return "";
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "signer:sync-time",
      (_event, dateHeaderOrMs: string | number) => {
        try {
          return syncServerTime(dateHeaderOrMs);
        } catch (err) {
          console.error(
            "\x1b[41;37m signer \x1b[0m syncServerTime error:",
            err,
          );
          return 0;
        }
      },
      isMainWindowFrame,
    );

    handleTrusted(
      "signer:get-time-offset",
      () => getServerTimeOffset(),
      isMainWindowFrame,
    );

    const authSessions = registerAuthSessionIpc(isMainWindowFrame);
    registerSpotifyIpc();
    overlayManager?.bindAuthSource(
      () => Boolean(authSessions.get()),
      (listener) => authSessions.onChange(() => listener()),
    );

    createWindow();

    registerNetDiagIpc(execFile, isMainWindowFrame);
    updaterController = registerUpdaterIpc(sendToMain, isMainWindowFrame);
    updaterController.startBackgroundCheck();

    app.on("activate", () => {
      if (
        !shutdown.isQuitting() &&
        BrowserWindow.getAllWindows().length === 0
      ) {
        createWindow();
      }
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    shutdown.quit();
  }
});

// covers every other way out: cmd+q, the updater's quitAndInstall, os shutdown
app.on("before-quit", () => shutdown.begin());
app.on("will-quit", () => shutdown.begin());
