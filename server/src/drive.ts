import type { AppConfig } from "./config.js";
import type { DriveTokenData, WorkspaceStorage } from "./s3.js";

export async function ensureValidDriveAccessToken(
  config: AppConfig,
  storage: WorkspaceStorage,
  userId: string,
): Promise<string | null> {
  const token = await storage.getDriveToken(userId);
  if (!token) {
    return null;
  }
  if (Date.now() < token.expiresAt - 60_000) {
    return token.accessToken;
  }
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
  });
  if (!resp.ok) {
    return null;
  }

  const refreshed = (await resp.json()) as {
    access_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!refreshed.access_token) {
    return null;
  }

  const updated: DriveTokenData = {
    accessToken: refreshed.access_token,
    refreshToken: token.refreshToken,
    expiresAt: Date.now() + (refreshed.expires_in ?? 3600) * 1000,
    scope: refreshed.scope ?? token.scope,
    updatedAt: new Date().toISOString(),
  };
  await storage.saveDriveToken(userId, updated);
  return updated.accessToken;
}

async function findOrCreateExcalidrawFolder(
  accessToken: string,
): Promise<string | null> {
  const q = encodeURIComponent(
    "name='Excalidraw' and mimeType='application/vnd.google-apps.folder' and trashed=false",
  );
  const searchResp = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  if (searchResp.ok) {
    const data = (await searchResp.json()) as {
      files?: Array<{ id: string }>;
    };
    if (data.files?.[0]?.id) {
      return data.files[0].id;
    }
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
    }),
  });
  if (!createResp.ok) {
    return null;
  }
  const folder = (await createResp.json()) as { id?: string };
  return folder.id ?? null;
}

export async function saveFileToGoogleDrive(
  accessToken: string,
  rawFileName: string,
  jsonContent: string,
): Promise<{ id: string; name: string; webViewLink: string }> {
  const baseName = rawFileName.trim().replace(/\.excalidraw$/i, "") || "Untitled";
  const fileName = `${baseName}.excalidraw`;
  const folderId = await findOrCreateExcalidrawFolder(accessToken);

  const metadata: Record<string, unknown> = {
    name: fileName,
    mimeType: "application/vnd.excalidraw+json",
    ...(folderId ? { parents: [folderId] } : {}),
  };

  const boundary = `excalidraw_${Date.now()}_${Math.random().toString(16).slice(2)}`;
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
    },
  );

  if (!uploadResp.ok) {
    const errText = await uploadResp.text();
    const err = new Error(
      `Google Drive upload failed (${uploadResp.status}): ${errText}`,
    ) as Error & { status?: number };
    err.status = uploadResp.status;
    throw err;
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
