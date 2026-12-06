const DB_NAME = "veil";
const DB_VERSION = 1;

export type StoreName = "meta" | "keys" | "contacts" | "inbox" | "outgoing" | "opks" | "acks";

const STORES: StoreName[] = ["meta", "keys", "contacts", "inbox", "outgoing", "opks", "acks"];

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (opening) {
    return opening;
  }
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name);
        }
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      opening = null;
      reject(request.error ?? new Error("indexeddb open failed"));
    };
    request.onblocked = () => {
      opening = null;
      reject(new Error("indexeddb open blocked"));
    };
  });
  return opening;
}

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexeddb request failed"));
  });
}

async function run<T>(store: StoreName, mode: IDBTransactionMode, action: (os: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  const tx = db.transaction(store, mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("indexeddb transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("indexeddb transaction aborted"));
  });
  const result = await wrap(action(tx.objectStore(store)));
  await done;
  return result;
}

export async function idbGet<T>(store: StoreName, key: string | number): Promise<T | undefined> {
  return (await run(store, "readonly", (os) => os.get(key))) as T | undefined;
}

export async function idbPut(store: StoreName, key: string | number, value: unknown): Promise<void> {
  await run(store, "readwrite", (os) => os.put(value, key));
}

export async function idbDelete(store: StoreName, key: string | number): Promise<void> {
  await run(store, "readwrite", (os) => os.delete(key));
}

export async function idbGetAll<T>(store: StoreName): Promise<T[]> {
  return (await run(store, "readonly", (os) => os.getAll())) as T[];
}

export async function idbCount(store: StoreName): Promise<number> {
  return run(store, "readonly", (os) => os.count());
}

export async function idbClear(store: StoreName): Promise<void> {
  await run(store, "readwrite", (os) => os.clear());
}

export async function wipeEverything(): Promise<void> {
  try {
    const db = await open();
    db.close();
  } catch {
    opening = null;
  }
  opening = null;
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    return;
  }
  if ("caches" in globalThis) {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
  }
}
