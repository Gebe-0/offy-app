import path from "node:path";
import { BrowserWindow, app, dialog, type IpcMainInvokeEvent } from "electron";
import { handleTrusted } from "../ipc-guard.js";
import { LocalTrackLibrary } from "./library.js";
import { handleLocalTrackScheme } from "./protocol.js";
import type { SavedTrackLibrary } from "../saved-tracks/library.js";
import type { DiskAudioCache } from "../audio-cache/store.js";
import { LOCAL_AUDIO_EXTENSIONS } from "./types.js";

const MAX_IMPORT_BATCH = 500;

const stringList = (value: unknown, max = MAX_IMPORT_BATCH): string[] =>
  Array.isArray(value)
    ? value
        .filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
        .slice(0, max)
    : [];

export function setupLocalTracks(
  saved: SavedTrackLibrary,
  audioCache?: DiskAudioCache,
  isAllowed?: (event: IpcMainInvokeEvent) => boolean,
) {
  const library = new LocalTrackLibrary(
    path.join(app.getPath("userData"), "local-tracks"),
  );
  handleLocalTrackScheme(library, saved, audioCache);

  const allow = (event: IpcMainInvokeEvent): boolean =>
    isAllowed ? isAllowed(event) : true;

  handleTrusted("local-tracks:list", (event) =>
    allow(event) ? library.list() : [],
  );

  handleTrusted("local-tracks:import", (event, paths: unknown) =>
    allow(event)
      ? library.importFiles(stringList(paths))
      : { added: [], duplicates: 0, failed: [] },
  );

  handleTrusted("local-tracks:pick", async (event) => {
    if (!allow(event)) return null;
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Audio", extensions: [...LOCAL_AUDIO_EXTENSIONS] }],
    };
    const picked = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (picked.canceled || picked.filePaths.length === 0) return null;
    return library.importFiles(picked.filePaths);
  });

  handleTrusted("local-tracks:remove", (event, ids: unknown) => {
    if (!allow(event)) return;
    return library.remove(stringList(ids));
  });

  handleTrusted("local-tracks:remove-all", (event) =>
    allow(event) ? library.removeAll() : 0,
  );

  handleTrusted("local-tracks:usage", (event) =>
    allow(event) ? library.usage() : { count: 0, bytes: 0 },
  );
}
