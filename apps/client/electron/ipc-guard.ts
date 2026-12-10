import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  ipcMain,
  shell,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";

function isWithinDir(filePath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isAppUrl(
  url: string | undefined,
  devServerUrl = process.env.VITE_DEV_SERVER_URL,
): boolean {
  if (!url) return false;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (!devServerUrl) {
    if (target.protocol !== "file:") return false;
    try {
      const resolvedPath = path.resolve(fileURLToPath(target));
      return isWithinDir(resolvedPath, path.join(app.getAppPath(), "dist"));
    } catch {
      return false;
    }
  }
  try {
    return target.origin === new URL(devServerUrl).origin;
  } catch {
    return false;
  }
}

export function isTrustedSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
): boolean {
  return isAppUrl(event.senderFrame?.url);
}

export function isMainWindowSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
  getMainWindow: () => BrowserWindow | null,
): boolean {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return false;
  return (
    event.sender.id === win.webContents.id &&
    event.senderFrame === win.webContents.mainFrame
  );
}

export function handleTrusted(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
  allowSender: (event: IpcMainInvokeEvent) => boolean = () => true,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event) || !allowSender(event))
      throw new Error(`untrusted sender for ${channel}`);
    return handler(event, ...args);
  });
}

export function onTrusted(
  channel: string,
  listener: (event: IpcMainEvent, ...args: any[]) => void,
  allowSender: (event: IpcMainEvent) => boolean = () => true,
): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!isTrustedSender(event) || !allowSender(event)) {
      event.returnValue = null;
      return;
    }
    listener(event, ...args);
  });
}

function openIfWeb(url: string): void {
  if (url.startsWith("https:")) void shell.openExternal(url);
}

export function confineToApp(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    openIfWeb(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openIfWeb(url);
  });
  contents.on("will-frame-navigate", (details) => {
    if (isAppUrl(details.url)) return;
    details.preventDefault();
    openIfWeb(details.url);
  });
  contents.on("will-redirect", (event, url) => {
    const targetUrl =
      typeof url === "string" ? url : (event as { url?: string }).url;
    if (!isAppUrl(targetUrl)) event.preventDefault();
  });
}
