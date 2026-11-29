import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import type { DriveTokenData, WorkspaceStorage } from "./s3.js";

const DRIVE_FETCH_TIMEOUT_MS = 15_000;
const MAX_DRIVE_FILE_BYTES = 25 * 1024 * 1024;
const AUTH_REASONS = new Set([
  "authError",
  "invalidCredentials",
  "invalid_grant",
  "expiredToken",
]);

export class DriveApiError extends Error {
  status: number;
  reason?: string;

  constructor(message: string, status: number, reason?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

async function parseGoogleError(
  resp: Response,
): Promise<{ message: string; reason?: string }> {
  const raw = await resp.text().catch(() => "");
  try {
    const parsed = JSON.parse(raw) as {
      error?:
        | string
        | {
            message?: string;
            errors?: Array<{ reason?: string; message?: string }>;
          };
      error_description?: string;
    };
    if (typeof parsed.error === "string") {
      return {
        message: parsed.error_description || parsed.error,
        reason: parsed.error,
      };
    }
    const reason = parsed.error?.errors?.[0]?.reason;
    const message =
      parsed.error?.message || parsed.error?.errors?.[0]?.message || raw;
    return { message, reason };
  } catch {
    return { message: raw || `HTTP ${resp.status}` };
  }
}

export function isDriveAuthRevokedError(err: unknown): boolean {
  if (!(err instanceof DriveApiError)) {
    return false;
  }
  if (err.status === 401) {
    return true;
  }
  if (err.reason && AUTH_REASONS.has(err.reason)) {
    return true;
  }
  return false;
}

const inFlightRefreshes = new Map<string, Promise<string | null>>();

async function performDriveTokenRefresh(
  config: AppConfig,
  storage: WorkspaceStorage,
  userId: string,
  token: DriveTokenData,
): Promise<string | null> {
  if (!token.refreshToken) {
    return null;
  }
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      refresh_token: token.refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const parsed = await parseGoogleError(resp);
    if (
      resp.status === 400 ||
      resp.status === 401 ||
      parsed.reason === "invalid_grant"
    ) {
      await storage.deleteDriveToken(userId).catch(() => {});
    }
    return null;
  }

  const refreshed = (await resp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!refreshed.access_token) {
    return null;
  }

  const updated: DriveTokenData = {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token || token.refreshToken,
    expiresAt: Date.now() + (refreshed.expires_in ?? 3600) * 1000,
    scope: refreshed.scope ?? token.scope,
    updatedAt: new Date().toISOString(),
  };
  await storage.saveDriveToken(userId, updated);
  return updated.accessToken;
}

export async function ensureValidDriveAccessToken(
  config: AppConfig,
  storage: WorkspaceStorage,
  userId: string,
  forceRefresh = false,
): Promise<string | null> {
  const token = await storage.getDriveToken(userId);
  if (!token) {
    return null;
  }
  if (!forceRefresh && Date.now() < token.expiresAt - 60_000) {
    return token.accessToken;
  }
  if (!token.refreshToken) {
    return null;
  }

  const existingPromise = inFlightRefreshes.get(userId);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = performDriveTokenRefresh(config, storage, userId, token).finally(
    () => {
      inFlightRefreshes.delete(userId);
    },
  );
  inFlightRefreshes.set(userId, promise);
  return promise;
}

export async function revokeGoogleDriveToken(
  token: DriveTokenData,
): Promise<void> {
  const candidate = token.refreshToken || token.accessToken;
  if (!candidate) {
    return;
  }
  try {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: candidate }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Best-effort revocation on disconnect
  }
}

async function findOrCreateExcalidrawFolder(
  accessToken: string,
): Promise<string | null> {
  const q = encodeURIComponent(
    "name='Excalidraw' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false",
  );
  const searchResp = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    },
  );
  if (!searchResp.ok) {
    const errInfo = await parseGoogleError(searchResp);
    throw new DriveApiError(
      `Google Drive folder search failed (${searchResp.status}): ${errInfo.message}`,
      searchResp.status,
      errInfo.reason,
    );
  }

  const data = (await searchResp.json()) as {
    files?: Array<{ id: string }>;
  };
  if (data.files?.[0]?.id) {
    return data.files[0].id;
  }

  const createResp = await fetch("https://www.googleapis.com/drive/v3/files", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: "Excalidraw",
      mimeType: "application/vnd.google-apps.folder",
      parents: ["root"],
    }),
    signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
  });
  if (!createResp.ok) {
    const errInfo = await parseGoogleError(createResp);
    throw new DriveApiError(
      `Google Drive folder creation failed (${createResp.status}): ${errInfo.message}`,
      createResp.status,
      errInfo.reason,
    );
  }
  const folder = (await createResp.json()) as { id?: string };
  return folder.id ?? null;
}

export async function saveFileToGoogleDrive(
  accessToken: string,
  rawFileName: string,
  jsonContent: string,
): Promise<{ id: string; name: string; webViewLink: string }> {
  // Strip control chars/slashes so fileName stays safe in multipart metadata
  const sanitizedBase = rawFileName
    .replace(/[\r\n\x00-\x1f\\/]+/g, " ")
    .trim()
    .replace(/\.excalidraw$/i, "")
    .slice(0, 180);
  const baseName = sanitizedBase || "Untitled";
  const fileName = `${baseName}.excalidraw`;
  const folderId = await findOrCreateExcalidrawFolder(accessToken);

  const metadata: Record<string, unknown> = {
    name: fileName,
    mimeType: "application/vnd.excalidraw+json",
    ...(folderId ? { parents: [folderId] } : {}),
  };

  let boundary = `excalidraw_${crypto.randomBytes(16).toString("hex")}`;
  while (jsonContent.includes(boundary)) {
    boundary = `excalidraw_${crypto.randomBytes(16).toString("hex")}`;
  }

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `${jsonContent}\r\n` +
    `--${boundary}--`;

  const uploadResp = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
      signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    },
  );

  if (!uploadResp.ok) {
    const errInfo = await parseGoogleError(uploadResp);
    throw new DriveApiError(
      `Google Drive upload failed (${uploadResp.status}): ${errInfo.message}`,
      uploadResp.status,
      errInfo.reason,
    );
  }

  const uploaded = (await uploadResp.json()) as {
    id: string;
    name: string;
    webViewLink?: string;
  };
  return {
    id: uploaded.id,
    name: uploaded.name,
    webViewLink:
      uploaded.webViewLink ??
      `https://drive.google.com/file/d/${uploaded.id}/view`,
  };
}

export interface DriveFileMeta {
  id: string;
  name: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
}

export async function listGoogleDriveFiles(
  accessToken: string,
  pageToken?: string,
): Promise<{ files: DriveFileMeta[]; nextPageToken?: string }> {
  const q = encodeURIComponent(
    "trashed=false and (name contains '.excalidraw' or mimeType='application/vnd.excalidraw+json')",
  );
  const url =
    `https://www.googleapis.com/drive/v3/files?q=${q}` +
    `&fields=nextPageToken,files(id,name,modifiedTime,size,webViewLink)` +
    `&orderBy=modifiedTime desc&pageSize=50` +
    (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");

  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const errInfo = await parseGoogleError(resp);
    throw new DriveApiError(
      `Google Drive list failed (${resp.status}): ${errInfo.message}`,
      resp.status,
      errInfo.reason,
    );
  }
  const data = (await resp.json()) as {
    files?: DriveFileMeta[];
    nextPageToken?: string;
  };
  return {
    files: (data.files ?? []).filter(
      (f) => f.name.toLowerCase().endsWith(".excalidraw") || !f.name.includes("."),
    ),
    nextPageToken: data.nextPageToken,
  };
}

export async function readGoogleDriveFile(
  accessToken: string,
  fileId: string,
): Promise<{ id: string; name: string; content: string }> {
  const metaResp = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,size,mimeType`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    },
  );
  if (!metaResp.ok) {
    const errInfo = await parseGoogleError(metaResp);
    throw new DriveApiError(
      `Google Drive file metadata failed (${metaResp.status}): ${errInfo.message}`,
      metaResp.status,
      errInfo.reason,
    );
  }
  const meta = (await metaResp.json()) as {
    id: string;
    name: string;
    size?: string;
    mimeType?: string;
  };
  const declaredSize = meta.size ? Number(meta.size) : 0;
  if (Number.isFinite(declaredSize) && declaredSize > MAX_DRIVE_FILE_BYTES) {
    throw new DriveApiError(
      `Google Drive file exceeds ${MAX_DRIVE_FILE_BYTES / (1024 * 1024)} MB limit`,
      413,
      "fileTooLarge",
    );
  }

  const mediaResp = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!mediaResp.ok) {
    const errInfo = await parseGoogleError(mediaResp);
    throw new DriveApiError(
      `Google Drive file download failed (${mediaResp.status}): ${errInfo.message}`,
      mediaResp.status,
      errInfo.reason,
    );
  }

  if (!mediaResp.body) {
    return { id: meta.id, name: meta.name, content: "" };
  }

  // Stream with strict byte cap to avoid OOM
  const reader = mediaResp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DRIVE_FILE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new DriveApiError(
          `Google Drive file exceeds ${MAX_DRIVE_FILE_BYTES / (1024 * 1024)} MB limit`,
          413,
          "fileTooLarge",
        );
      }
      chunks.push(value);
    }
  }
  const combined = Buffer.concat(chunks);
  return { id: meta.id, name: meta.name, content: combined.toString("utf8") };
}
