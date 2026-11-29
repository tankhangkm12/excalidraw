export interface CloudUser {
  id: string;
  email: string;
  name: string;
  picture: string;
}

export interface WorkspaceMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspacesIndex {
  activeWorkspaceId: string;
  workspaces: WorkspaceMeta[];
}

export interface DrawingMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  elementCount: number;
}

export interface DrawingsIndex {
  drawings: DrawingMeta[];
}

export interface CloudDrawingData {
  meta: DrawingMeta;
  scene: {
    type: "excalidraw";
    version: number;
    elements: any[];
    appState?: Record<string, any>;
    fileIds?: string[];
    updatedAt: string;
  };
  files: Record<string, any>;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  if (!resp.ok) {
    const errBody = (await resp.json().catch(() => ({}))) as {
      error?: string;
      needsAuth?: boolean;
      forbidden?: boolean;
      currentEmail?: string;
    };
    const err = new Error(errBody.error || `HTTP ${resp.status}`) as Error & {
      status?: number;
      needsAuth?: boolean;
      forbidden?: boolean;
      currentEmail?: string;
    };
    err.status = resp.status;
    err.needsAuth = errBody.needsAuth;
    err.forbidden = errBody.forbidden;
    err.currentEmail = errBody.currentEmail;
    throw err;
  }
  return resp.json() as Promise<T>;
}

export async function fetchMe(): Promise<CloudUser | null> {
  const resp = await fetch("/api/auth/me", { credentials: "include" });
  if (resp.status === 401) {
    return null;
  }
  if (!resp.ok) {
    throw new Error(`Auth check failed (${resp.status})`);
  }
  const data = (await resp.json()) as {
    authenticated: boolean;
    user?: CloudUser;
  };
  return data.authenticated && data.user ? data.user : null;
}

export async function logout(): Promise<void> {
  await apiJson<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
}

export async function listWorkspaces(): Promise<WorkspacesIndex> {
  return apiJson<WorkspacesIndex>("/api/workspaces");
}

export async function createWorkspace(
  name: string,
): Promise<{ index: WorkspacesIndex; workspace: WorkspaceMeta }> {
  return apiJson<{ index: WorkspacesIndex; workspace: WorkspaceMeta }>(
    "/api/workspaces",
    {
      method: "POST",
      body: JSON.stringify({ name }),
    },
  );
}

export async function updateWorkspace(
  workspaceId: string,
  patch: { name?: string; setActive?: boolean },
): Promise<WorkspacesIndex> {
  return apiJson<WorkspacesIndex>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteWorkspace(
  workspaceId: string,
): Promise<WorkspacesIndex> {
  return apiJson<WorkspacesIndex>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}`,
    {
      method: "DELETE",
    },
  );
}

export async function listDrawings(
  workspaceId: string,
): Promise<DrawingsIndex> {
  return apiJson<DrawingsIndex>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings`,
  );
}

export async function createDrawing(
  workspaceId: string,
  title: string,
): Promise<DrawingMeta> {
  return apiJson<DrawingMeta>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings`,
    {
      method: "POST",
      body: JSON.stringify({ title }),
    },
  );
}

export async function getDrawing(
  workspaceId: string,
  drawingId: string,
): Promise<CloudDrawingData> {
  return apiJson<CloudDrawingData>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings/${encodeURIComponent(drawingId)}`,
  );
}

export async function saveDrawing(
  workspaceId: string,
  drawingId: string,
  payload: {
    title?: string;
    elements: readonly any[];
    appState?: Record<string, any>;
    files?: Record<string, any>;
    thumbnailDataUrl?: string;
  },
): Promise<DrawingMeta> {
  return apiJson<DrawingMeta>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings/${encodeURIComponent(drawingId)}`,
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export async function renameDrawing(
  workspaceId: string,
  drawingId: string,
  title: string,
): Promise<DrawingMeta> {
  return apiJson<DrawingMeta>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings/${encodeURIComponent(drawingId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ title }),
    },
  );
}

export async function deleteDrawing(
  workspaceId: string,
  drawingId: string,
): Promise<DrawingsIndex> {
  return apiJson<DrawingsIndex>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings/${encodeURIComponent(drawingId)}`,
    {
      method: "DELETE",
    },
  );
}

export async function moveDrawing(
  sourceWorkspaceId: string,
  drawingId: string,
  targetWorkspaceId: string,
): Promise<{
  ok: true;
  drawing: DrawingMeta;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  sourceDrawings: DrawingMeta[];
  targetDrawings: DrawingMeta[];
}> {
  return apiJson(
    `/api/workspaces/${encodeURIComponent(sourceWorkspaceId)}/drawings/${encodeURIComponent(drawingId)}/move`,
    {
      method: "POST",
      body: JSON.stringify({ targetWorkspaceId }),
    },
  );
}

export async function duplicateDrawing(
  workspaceId: string,
  drawingId: string,
  opts?: { targetWorkspaceId?: string; title?: string },
): Promise<{ ok: true; workspaceId: string; drawing: DrawingMeta }> {
  return apiJson(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/drawings/${encodeURIComponent(drawingId)}/duplicate`,
    {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    },
  );
}

export interface McpKeyMeta {
  id: string;
  name: string;
  prefix: string;
  workspaceId: string | null;
  createdAt: string;
  lastUsedAt?: string | null;
}

export interface CreateMcpKeyResponse {
  meta: McpKeyMeta;
  rawToken: string;
  mcpUrl: string;
}

export async function listMcpKeys(): Promise<McpKeyMeta[]> {
  const res = await apiJson<{ keys: McpKeyMeta[] }>("/api/mcp-keys");
  return res.keys;
}

export async function createMcpKey(
  name: string,
  workspaceId: string | null = null,
): Promise<CreateMcpKeyResponse> {
  return apiJson<CreateMcpKeyResponse>("/api/mcp-keys", {
    method: "POST",
    body: JSON.stringify({ name, workspaceId }),
  });
}

export async function revokeMcpKey(keyId: string): Promise<McpKeyMeta[]> {
  const res = await apiJson<{ keys: McpKeyMeta[] }>(
    `/api/mcp-keys/${encodeURIComponent(keyId)}`,
    { method: "DELETE" },
  );
  return res.keys;
}

export async function getDriveStatus(): Promise<boolean> {
  const res = await apiJson<{ connected: boolean }>("/api/drive/status");
  return Boolean(res.connected);
}

export async function saveToGoogleDrive(
  fileName: string,
  content: string,
): Promise<{ id: string; name: string; webViewLink: string }> {
  return apiJson<{ id: string; name: string; webViewLink: string }>(
    "/api/drive/save",
    {
      method: "POST",
      body: JSON.stringify({ fileName, content }),
    },
  );
}

export async function disconnectGoogleDrive(): Promise<void> {
  await apiJson<{ ok: boolean }>("/api/drive/disconnect", { method: "POST" });
}

export interface DriveFileMeta {
  id: string;
  name: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
}

export interface DrivePickerConfig {
  connected: boolean;
  pickerConfigured: boolean;
  accessToken: string;
  developerKey: string;
  appId: string;
}

export async function getDrivePickerConfig(): Promise<DrivePickerConfig> {
  return apiJson<DrivePickerConfig>("/api/drive/picker-config");
}

export async function listGoogleDriveFiles(): Promise<DriveFileMeta[]> {
  const res = await apiJson<{ files: DriveFileMeta[] }>("/api/drive/files");
  return res.files;
}

export async function readGoogleDriveFile(
  fileId: string,
): Promise<{ id: string; name: string; content: string }> {
  return apiJson<{ id: string; name: string; content: string }>(
    `/api/drive/files/${encodeURIComponent(fileId)}`,
  );
}

export type ShareScope = "drawing" | "workspace";
export type ShareVisibility = "public" | "restricted";
export type SharePermission = "view" | "edit";

export interface CloudShareRecord {
  id: string;
  ownerUserId: string;
  ownerName: string;
  ownerEmail: string;
  scope: ShareScope;
  workspaceId: string;
  workspaceName: string;
  drawingId: string | null;
  drawingTitle: string | null;
  visibility: ShareVisibility;
  permission: SharePermission;
  allowedEmails: string[];
  createdAt: string;
  updatedAt: string;
  shareUrl: string;
}

export interface PublicShareView {
  id: string;
  ownerName: string;
  ownerEmail: string;
  scope: ShareScope;
  workspaceName: string;
  drawingId: string | null;
  drawingTitle: string | null;
  visibility: ShareVisibility;
  permission: SharePermission;
  isOwner: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function listShares(): Promise<CloudShareRecord[]> {
  const res = await apiJson<{ shares: CloudShareRecord[] }>("/api/shares");
  return res.shares;
}

export async function createShare(input: {
  scope: ShareScope;
  workspaceId: string;
  drawingId?: string | null;
  visibility: ShareVisibility;
  permission: SharePermission;
  allowedEmails?: string[];
}): Promise<CloudShareRecord> {
  const res = await apiJson<{ share: CloudShareRecord }>("/api/shares", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.share;
}

export async function updateShare(
  shareId: string,
  patch: {
    scope?: ShareScope;
    drawingId?: string | null;
    visibility?: ShareVisibility;
    permission?: SharePermission;
    allowedEmails?: string[];
  },
): Promise<CloudShareRecord> {
  const res = await apiJson<{ share: CloudShareRecord }>(
    `/api/shares/${encodeURIComponent(shareId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  return res.share;
}

export async function deleteShare(
  shareId: string,
): Promise<CloudShareRecord[]> {
  const res = await apiJson<{ shares: CloudShareRecord[] }>(
    `/api/shares/${encodeURIComponent(shareId)}`,
    { method: "DELETE" },
  );
  return res.shares;
}

export async function fetchSharedView(
  shareId: string,
  drawingId?: string,
): Promise<{
  share: PublicShareView;
  drawings: DrawingMeta[];
  initialDrawing: CloudDrawingData | null;
}> {
  const qs = drawingId ? `?drawingId=${encodeURIComponent(drawingId)}` : "";
  return apiJson(`/api/shared/${encodeURIComponent(shareId)}${qs}`);
}

export async function fetchSharedDrawing(
  shareId: string,
  drawingId: string,
): Promise<CloudDrawingData> {
  return apiJson<CloudDrawingData>(
    `/api/shared/${encodeURIComponent(shareId)}/drawings/${encodeURIComponent(drawingId)}`,
  );
}

export async function saveSharedDrawing(
  shareId: string,
  drawingId: string,
  payload: {
    title?: string;
    elements: readonly any[];
    appState?: Record<string, any>;
    files?: Record<string, any>;
    thumbnailDataUrl?: string;
  },
): Promise<DrawingMeta> {
  return apiJson<DrawingMeta>(
    `/api/shared/${encodeURIComponent(shareId)}/drawings/${encodeURIComponent(drawingId)}`,
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export async function createSharedDrawing(
  shareId: string,
  title: string,
): Promise<DrawingMeta> {
  return apiJson<DrawingMeta>(
    `/api/shared/${encodeURIComponent(shareId)}/drawings`,
    {
      method: "POST",
      body: JSON.stringify({ title }),
    },
  );
}
