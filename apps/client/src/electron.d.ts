import type { OffyElectronApi } from "../electron/preload";

declare global {
  interface Window {
    offyElectron?: OffyElectronApi;
    linerElectron?: OffyElectronApi;
  }
}

export {};
