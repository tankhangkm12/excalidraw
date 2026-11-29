import type { CloudDrawingData, DrawingMeta, WorkspaceMeta } from "./cloudApi";

const memoryDrawings = new Map<string, CloudDrawingData>();
const MAX_LOCAL_ENTRIES = 20;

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
): CloudDrawingData | null {
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  const mem = memoryDrawings.get(key);
  if (mem) {
    return mem;
  }
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as CloudDrawingData;
    memoryDrawings.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function setCachedDrawing(
  userId: string,
  workspaceId: string,
  drawingId: string,
  data: CloudDrawingData,
): void {
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  memoryDrawings.set(key, data);

  try {
    // Only persist lightweight scenes or trim old entries if needed
    const prefix = `exc_cloud_v1_${userId}_dwg_`;
    const serialized = JSON.stringify(data);
    try {
      localStorage.setItem(key, serialized);
    } catch {
      // Evict oldest drawing cache entries for this user and retry once
      const keysToEvict: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix) && k !== key) {
          keysToEvict.push(k);
        }
      }
      for (const oldKey of keysToEvict.slice(
        0,
        Math.max(1, keysToEvict.length - MAX_LOCAL_ENTRIES + 5),
      )) {
        localStorage.removeItem(oldKey);
      }
      try {
        localStorage.setItem(key, serialized);
      } catch {
        // ignore if single drawing exceeds localStorage quota
      }
    }
  } catch {
    // ignore
  }
}

export function deleteCachedDrawing(
  userId: string,
  workspaceId: string,
  drawingId: string,
): void {
  const key = drawingCacheKey(userId, workspaceId, drawingId);
  memoryDrawings.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function clearMemoryCache(): void {
  memoryDrawings.clear();
}
