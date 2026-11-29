import { createStore, del, get, keys, set } from "idb-keyval";
import type { CloudDrawingData, DrawingMeta, WorkspaceMeta } from "./cloudApi";

const MAX_RAM_DRAWINGS = 15;
const MAX_IDB_DRAWINGS = 60;

export interface CachedDrawingEntry extends CloudDrawingData {
  dirty?: boolean;
  cachedAt?: number;
}

const memoryDrawings = new Map<string, CachedDrawingEntry>();

const idbDrawingStore =
  typeof indexedDB !== "undefined"
    ? createStore("excalidraw-cloud-cache-v1", "drawings")
    : null;

const cacheChannel =
  typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("excalidraw-cloud-cache")
    : null;

if (cacheChannel) {
  cacheChannel.addEventListener("message", (ev) => {
    const msg = ev.data as { type?: string; key?: string; prefix?: string };
    if (msg?.type === "invalidate" && msg.key) {
      memoryDrawings.delete(msg.key);
    } else if (msg?.type === "invalidatePrefix" && msg.prefix) {
      for (const k of memoryDrawings.keys()) {
        if (k.startsWith(msg.prefix)) {
          memoryDrawings.delete(k);
        }
      }
    }
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => {
    if (ev.key && ev.key.startsWith("exc_cloud_v1_")) {
      memoryDrawings.delete(ev.key);
    }
  });
}

function setMemoryLru(key: string, entry: CachedDrawingEntry): void {
  if (memoryDrawings.has(key)) {
    memoryDrawings.delete(key);
  }
  memoryDrawings.set(key, entry);
  while (memoryDrawings.size > MAX_RAM_DRAWINGS) {
    const oldestKey = memoryDrawings.keys().next().value;
    if (!oldestKey) break;
    memoryDrawings.delete(oldestKey);
  }
}

function drawingCacheKey(
  userId: string,
  workspaceId: string,
  drawingId: string,
): string {
  return `exc_cloud_v1_${userId}_dwg_${workspaceId}_${drawingId}`;
}

function workspacesCacheKey(userId: string): string {
  return `exc_cloud_v1_${userId}_workspaces`;
}

function drawingsListCacheKey(userId: string, workspaceId: string): string {
  return `exc_cloud_v1_${userId}_dwglist_${workspaceId}`;
}

export function getCachedWorkspaces(userId: string): {
  activeWorkspaceId: string;
  workspaces: WorkspaceMeta[];
} | null {
  try {
    const raw = localStorage.getItem(workspacesCacheKey(userId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setCachedWorkspaces(
  userId: string,
  data: { activeWorkspaceId: string; workspaces: WorkspaceMeta[] },
): void {
  try {
    localStorage.setItem(workspacesCacheKey(userId), JSON.stringify(data));
  } catch {
    // ignore quota errors
  }
}

export function getCachedDrawingsList(
  userId: string,
  workspaceId: string,
): DrawingMeta[] | null {
  try {
    const raw = localStorage.getItem(drawingsListCacheKey(userId, workspaceId));
    return raw ? (JSON.parse(raw) as DrawingMeta[]) : null;
  } catch {
    return null;
  }
}

export function setCachedDrawingsList(
  userId: string,
  workspaceId: string,
  drawings: DrawingMeta[],
): void {
  try {
    localStorage.setItem(
      drawingsListCacheKey(userId, workspaceId),
      JSON.stringify(drawings),
    );
  } catch {
    // ignore quota errors
  }
}

export function getCachedDrawing(
  userId: string,
  workspaceId: string,
  drawingId: string,
): CachedDrawingEntry | null {
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  const mem = memoryDrawings.get(key);
  if (mem) {
    // Refresh LRU position
    memoryDrawings.delete(key);
    memoryDrawings.set(key, mem);
    return mem;
  }
  return null;
}

export async function getCachedDrawingFromIdb(
  userId: string,
  workspaceId: string,
  drawingId: string,
): Promise<CachedDrawingEntry | null> {
  const mem = getCachedDrawing(userId, workspaceId, drawingId);
  if (mem) {
    return mem;
  }
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  if (idbDrawingStore) {
    try {
      const fromIdb = await get<CachedDrawingEntry>(key, idbDrawingStore);
      if (fromIdb) {
        setMemoryLru(key, fromIdb);
        return fromIdb;
      }
    } catch {
      // ignore IndexedDB errors
    }
  }
  // One-time cleanup read for any legacy localStorage entry
  try {
    const legacy = localStorage.getItem(key);
    if (legacy) {
      localStorage.removeItem(key);
      const parsed = JSON.parse(legacy) as CachedDrawingEntry;
      setMemoryLru(key, parsed);
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

async function pruneOldIdbEntries(
  userPrefix: string,
  keepKey: string,
): Promise<void> {
  if (!idbDrawingStore) return;
  try {
    const allKeys = (await keys(idbDrawingStore)) as string[];
    const userKeys = allKeys.filter(
      (k) => typeof k === "string" && k.startsWith(userPrefix) && k !== keepKey,
    );
    if (userKeys.length <= MAX_IDB_DRAWINGS) return;

    const metaList: Array<{ key: string; cachedAt: number; dirty: boolean }> =
      [];
    for (const k of userKeys) {
      const entry = await get<CachedDrawingEntry>(k, idbDrawingStore);
      metaList.push({
        key: k,
        cachedAt: entry?.cachedAt ?? 0,
        dirty: Boolean(entry?.dirty),
      });
    }
    // Never evict dirty drafts first; evict oldest non-dirty entries
    const cleanOldestFirst = metaList
      .filter((m) => !m.dirty)
      .sort((a, b) => a.cachedAt - b.cachedAt);
    const excess = userKeys.length - MAX_IDB_DRAWINGS;
    for (const item of cleanOldestFirst.slice(0, excess)) {
      await del(item.key, idbDrawingStore);
    }
  } catch {
    // ignore IDB prune failures
  }
}

export function setCachedDrawing(
  userId: string,
  workspaceId: string,
  drawingId: string,
  data: CloudDrawingData,
  opts?: { dirty?: boolean },
): void {
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  const entry: CachedDrawingEntry = {
    ...data,
    dirty: opts?.dirty ?? false,
    cachedAt: Date.now(),
  };
  setMemoryLru(key, entry);
  cacheChannel?.postMessage({ type: "invalidate", key });

  // Clean up any legacy localStorage drawing copy so quota stays healthy
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }

  if (idbDrawingStore) {
    void set(key, entry, idbDrawingStore)
      .then(() =>
        pruneOldIdbEntries(`exc_cloud_v1_${userId}_dwg_`, key),
      )
      .catch(() => {});
  }
}

export function deleteCachedDrawing(
  userId: string,
  workspaceId: string,
  drawingId: string,
): void {
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  memoryDrawings.delete(key);
  cacheChannel?.postMessage({ type: "invalidate", key });
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
  if (idbDrawingStore) {
    void del(key, idbDrawingStore).catch(() => {});
  }
}

export function deleteWorkspaceCache(
  userId: string,
  workspaceId: string,
): void {
  const prefix = `exc_cloud_v1_${userId}_dwg_${workspaceId}_`;
  for (const k of memoryDrawings.keys()) {
    if (k.startsWith(prefix)) {
      memoryDrawings.delete(k);
    }
  }
  cacheChannel?.postMessage({ type: "invalidatePrefix", prefix });
  try {
    localStorage.removeItem(drawingsListCacheKey(userId, workspaceId));
    localStorage.removeItem(`exc_cloud_${userId}_dwg_${workspaceId}`);
  } catch {
    // ignore
  }
  if (idbDrawingStore) {
    void keys(idbDrawingStore)
      .then(async (allKeys) => {
        for (const k of allKeys) {
          if (typeof k === "string" && k.startsWith(prefix)) {
            await del(k, idbDrawingStore);
          }
        }
      })
      .catch(() => {});
  }
}

export function clearUserLocalCache(userId: string): void {
  memoryDrawings.clear();
  const prefixes = [`exc_cloud_v1_${userId}_`, `exc_cloud_${userId}_`];
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && prefixes.some((p) => k.startsWith(p))) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    // ignore
  }
  if (idbDrawingStore) {
    void keys(idbDrawingStore)
      .then(async (allKeys) => {
        for (const k of allKeys) {
          if (
            typeof k === "string" &&
            prefixes.some((p) => k.startsWith(p))
          ) {
            await del(k, idbDrawingStore);
          }
        }
      })
      .catch(() => {});
  }
}

export function clearMemoryCache(): void {
  memoryDrawings.clear();
}
