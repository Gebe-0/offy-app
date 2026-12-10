# snap-preview (Windows native add-on)

The drag-to-top "maximize" preview and window morph animation, rendered using a `Windows.UI.Composition` visual tree in DWM. The blur uses `HostBackdropBrush` (live DWM blur behind the window on Windows 11) and compositor animations drive the rounded clip so the app does no per-frame work.

Pure N-API: one compiled binary works across Electron and Node.js versions without rebuilding per Electron upgrade.

## Build (Windows)

Requires Visual Studio 2022 (or Build Tools) with **Desktop development with C++** and a Windows 10/11 SDK.

```bash
pnpm native:build
node scripts/verify-native-addon.cjs
```

Output: `native/snap-preview/build/Release/snap_preview.node`. If missing or unloadable at runtime, OFFY falls back to a simpler preview (see `electron/snap-native.ts`).

Without the C++ toolchain locally, `pnpm native:build` warns and continues. In CI (`CI` set on GitHub Actions), a failed build or missing export stops the release.

## Exported N-API Contract

### Required symbols (16 — verified by `scripts/verify-native-addon.cjs`)

| Symbol                 | Purpose                                                 |
| ---------------------- | ------------------------------------------------------- |
| `init`                 | Initializes DWM composition visual tree and popup host  |
| `placeOnCursorMonitor` | Positions the overlay host on the cursor's monitor      |
| `placeOnWindowMonitor` | Positions the overlay host on a target window's monitor |
| `windowRect`           | Reads native Win32 bounding edges for an `HWND`         |
| `animate`              | Starts a compositor cubic-bezier bounds animation       |
| `setTarget`            | Updates the in-flight animation target edges            |
| `show`                 | Displays the composition host ordered after an `HWND`   |
| `hide`                 | Hides the composition host                              |
| `beginMorph`           | Captures/starts a window-to-overlay morph transition    |
| `runMorph`             | Drives the morph bounds/opacity compositor animation    |
| `endMorph`             | Completes and cleans up the active morph transition     |
| `setMorphTarget`       | Retargets an active morph animation                     |
| `revealMorph`          | Reveals the morph surface after preparation             |
| `cloak`                | Applies/clears `DWMWA_CLOAK` on a target `HWND`         |
| `transform`            | Runs a cross-window transform animation between `HWND`s |
| `endTransform`         | Cleans up an active cross-window transform              |

### Additional / optional symbols (8 — typed in `electron/snap-native.ts`)

`hasBackdrop`, `setArea`, `setStyle`, `destroy`, `setTransitionsDisabled?`, `minimizeKeepingPreview?`, `armRestoreTrap?`, `takeRestoredCloaked?`.
