const LS_DONE_KEY = "offy_storage_migrated_v1";
const IDB_DONE_KEY = "offy_idb_migrated_v1";
const LEGACY_DB_NAME = "liner_db_v1";
const TARGET_DB_NAME = "offy_db_v1";
const LEGACY_SCREEN_DB = "liner_screen_cache_v1";
const LEGACY_COVERS_CACHE = "liner-covers-v2";
const STORES = ["tracks", "audio", "lyrics", "artists"] as const;

export function migrateLegacyStorageSync(): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (localStorage.getItem(LS_DONE_KEY) === "1") return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith("liner_") || k.startsWith("liner:"))) {
        keys.push(k);
      }
    }
    for (const oldKey of keys) {
      const newKey = oldKey.startsWith("liner_")
        ? `offy_${oldKey.slice(6)}`
        : `offy:${oldKey.slice(6)}`;
      const val = localStorage.getItem(oldKey);
      if (val !== null && localStorage.getItem(newKey) === null) {
        localStorage.setItem(newKey, val);
      }
      localStorage.removeItem(oldKey);
    }
    localStorage.setItem(LS_DONE_KEY, "1");
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

function openExistingDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function readAllFromStore(
  db: IDBDatabase,
  storeName: string,
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result ?? []);
    req.onerror = () => reject(req.error);
  });
}

function putMissingRecords(
  db: IDBDatabase,
  storeName: string,
  records: unknown[],
): Promise<void> {
  if (records.length === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    for (const rec of records) {
      try {
        // add() skips if key already exists in target, preserving newer writes
        store.add(rec);
      } catch {
        // ignore malformed record
      }
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve(); // ConstraintError on existing keys is expected
    tx.onabort = () => reject(tx.error);
  });
}

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function migrateLegacyIndexedDbInBackground(): Promise<void> {
  if (typeof indexedDB === "undefined" || typeof localStorage === "undefined") {
    return;
  }
  try {
    if (localStorage.getItem(IDB_DONE_KEY) === "1") return;

    const dbs =
      typeof indexedDB.databases === "function"
        ? await indexedDB.databases()
        : [];
    const hasLegacyMain = dbs.some((d) => d.name === LEGACY_DB_NAME);
    const hasLegacyScreen = dbs.some((d) => d.name === LEGACY_SCREEN_DB);

    if (hasLegacyMain) {
      // Ensure target DB schema is initialized via offyDb first
      const { offyDb } = await import("./offyDb");
      await offyDb.getTotalTrackBytes().catch(() => 0);

      const [srcDb, dstDb] = await Promise.all([
        openExistingDb(LEGACY_DB_NAME),
        openExistingDb(TARGET_DB_NAME),
      ]);
      try {
        for (const storeName of STORES) {
          if (
            !srcDb.objectStoreNames.contains(storeName) ||
            !dstDb.objectStoreNames.contains(storeName)
          ) {
            continue;
          }
          const records = await readAllFromStore(srcDb, storeName);
          await putMissingRecords(dstDb, storeName, records);
        }
      } finally {
        srcDb.close();
        dstDb.close();
      }
      await deleteDb(LEGACY_DB_NAME);
    }

    if (hasLegacyScreen) {
      await deleteDb(LEGACY_SCREEN_DB);
    }

    if (typeof window !== "undefined" && "caches" in window) {
      await window.caches.delete(LEGACY_COVERS_CACHE).catch(() => false);
    }

    localStorage.setItem(IDB_DONE_KEY, "1");
  } catch {
    // non-fatal: will retry on next boot
  }
}
