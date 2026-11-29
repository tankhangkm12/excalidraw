import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { SessionUser } from "./auth.js";
import { generateMcpToken, hashToken, newId, sanitizeId } from "./auth.js";
import type { AppConfig } from "./config.js";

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

export interface StoredScene {
  type: "excalidraw";
  version: number;
  elements: unknown[];
  appState?: Record<string, unknown>;
  fileIds?: string[];
  updatedAt: string;
}

export interface McpKeyMeta {
  id: string;
  name: string;
  prefix: string;
  workspaceId: string | null;
  createdAt: string;
}

export interface McpKeysIndex {
  keys: McpKeyMeta[];
}

export interface McpTokenRecord {
  userId: string;
  keyId: string;
  name: string;
  workspaceId: string | null;
  createdAt: string;
}

export interface DriveTokenData {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
  updatedAt: string;
}

export type ShareScope = "drawing" | "workspace";
export type ShareVisibility = "public" | "restricted";
export type SharePermission = "view" | "edit";

export interface ShareRecord {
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
}

export interface SharesIndex {
  shares: ShareRecord[];
}

function normalizeAllowedEmails(emails: unknown): string[] {
  if (!Array.isArray(emails)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    if (typeof raw !== "string") continue;
    const email = raw.trim().toLowerCase();
    if (!email || !email.includes("@") || email.length > 254 || seen.has(email)) {
      continue;
    }
    seen.add(email);
    out.push(email);
  }
  return out;
}

export class WorkspaceStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(config: AppConfig) {
    this.bucket = config.s3Bucket;
    this.prefix = config.s3Prefix;
    this.client = new S3Client({
      region: config.s3Region || "auto",
      ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
      forcePathStyle: config.s3ForcePathStyle,
      credentials: {
        accessKeyId: config.s3AccessKeyId,
        secretAccessKey: config.s3SecretAccessKey,
      },
    });
  }

  private k(rel: string): string {
    return this.prefix ? `${this.prefix}/${rel}` : rel;
  }

  private userPrefix(userId: string): string {
    return this.k(`users/${userId}`);
  }

  private profileKey(userId: string): string {
    return `${this.userPrefix(userId)}/profile.json`;
  }

  private workspacesIndexKey(userId: string): string {
    return `${this.userPrefix(userId)}/workspaces.json`;
  }

  private workspacePrefix(userId: string, workspaceId: string): string {
    return `${this.userPrefix(userId)}/workspaces/${workspaceId}`;
  }

  private drawingsIndexKey(userId: string, workspaceId: string): string {
    return `${this.workspacePrefix(userId, workspaceId)}/drawings.json`;
  }

  private sceneKey(
    userId: string,
    workspaceId: string,
    drawingId: string,
  ): string {
    return `${this.workspacePrefix(userId, workspaceId)}/drawings/${drawingId}/scene.excalidraw`;
  }

  private fileKey(userId: string, workspaceId: string, fileId: string): string {
    return `${this.workspacePrefix(userId, workspaceId)}/files/${fileId}.json`;
  }

  private sharesIndexKey(userId: string): string {
    return `${this.userPrefix(userId)}/shares.json`;
  }

  private shareRecordKey(shareId: string): string {
    return this.k(`shares/${shareId}.json`);
  }

  async checkHealth(): Promise<boolean> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    return true;
  }

  private async getJson<T>(key: string): Promise<T | null> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!res.Body) {
        return null;
      }
      const text = await res.Body.transformToString("utf8");
      return JSON.parse(text) as T;
    } catch (err: any) {
      if (
        err?.name === "NoSuchKey" ||
        err?.$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      throw err;
    }
  }

  private async putJson(
    key: string,
    data: unknown,
    contentType = "application/json",
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: JSON.stringify(data),
        ContentType: contentType,
      }),
    );
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let continuationToken: string | undefined;
    do {
      const list = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const obj of list.Contents ?? []) {
        if (obj.Key) {
          await this.client.send(
            new DeleteObjectCommand({ Bucket: this.bucket, Key: obj.Key }),
          );
        }
      }
      continuationToken = list.IsTruncated
        ? list.NextContinuationToken
        : undefined;
    } while (continuationToken);
  }

  async upsertUserProfile(user: SessionUser): Promise<void> {
    const existing = await this.getJson<Record<string, unknown>>(
      this.profileKey(user.id),
    );
    const now = new Date().toISOString();
    await this.putJson(this.profileKey(user.id), {
      ...existing,
      ...user,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  async ensureWorkspaces(userId: string): Promise<WorkspacesIndex> {
    const existing = await this.getJson<WorkspacesIndex>(
      this.workspacesIndexKey(userId),
    );
    if (existing && existing.workspaces.length > 0) {
      return existing;
    }

    const now = new Date().toISOString();
    const wsId = newId("ws");
    const index: WorkspacesIndex = {
      activeWorkspaceId: wsId,
      workspaces: [
        {
          id: wsId,
          name: "My Workspace",
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await this.putJson(this.workspacesIndexKey(userId), index);
    await this.ensureDrawingsIndex(userId, wsId);
    return index;
  }

  async createWorkspace(
    userId: string,
    name: string,
  ): Promise<{ index: WorkspacesIndex; workspace: WorkspaceMeta }> {
    const index = await this.ensureWorkspaces(userId);
    const now = new Date().toISOString();
    const workspace: WorkspaceMeta = {
      id: newId("ws"),
      name: name.trim().slice(0, 80) || "Untitled Workspace",
      createdAt: now,
      updatedAt: now,
    };
    index.workspaces.push(workspace);
    index.activeWorkspaceId = workspace.id;
    await this.putJson(this.workspacesIndexKey(userId), index);
    await this.ensureDrawingsIndex(userId, workspace.id);
    return { index, workspace };
  }

  async updateWorkspace(
    userId: string,
    workspaceId: string,
    patch: { name?: string; setActive?: boolean },
  ): Promise<WorkspacesIndex | null> {
    const index = await this.ensureWorkspaces(userId);
    const target = index.workspaces.find((w) => w.id === workspaceId);
    if (!target) {
      return null;
    }
    if (typeof patch.name === "string" && patch.name.trim()) {
      target.name = patch.name.trim().slice(0, 80);
      target.updatedAt = new Date().toISOString();
    }
    if (patch.setActive) {
      index.activeWorkspaceId = target.id;
    }
    await this.putJson(this.workspacesIndexKey(userId), index);
    return index;
  }

  async deleteWorkspace(
    userId: string,
    workspaceId: string,
  ): Promise<{ ok: true; index: WorkspacesIndex } | { ok: false; reason: string }> {
    const index = await this.ensureWorkspaces(userId);
    if (index.workspaces.length <= 1) {
      return { ok: false, reason: "Cannot delete your last workspace" };
    }
    const exists = index.workspaces.some((w) => w.id === workspaceId);
    if (!exists) {
      return { ok: false, reason: "Workspace not found" };
    }
    index.workspaces = index.workspaces.filter((w) => w.id !== workspaceId);
    if (index.activeWorkspaceId === workspaceId) {
      index.activeWorkspaceId = index.workspaces[0].id;
    }
    await this.putJson(this.workspacesIndexKey(userId), index);
    await this.deletePrefix(`${this.workspacePrefix(userId, workspaceId)}/`);
    return { ok: true, index };
  }

  private async verifyWorkspaceOwnership(
    userId: string,
    workspaceId: string,
  ): Promise<boolean> {
    const index = await this.ensureWorkspaces(userId);
    return index.workspaces.some((w) => w.id === workspaceId);
  }

  async ensureDrawingsIndex(
    userId: string,
    workspaceId: string,
  ): Promise<DrawingsIndex> {
    const existing = await this.getJson<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
    );
    if (existing && existing.drawings.length > 0) {
      return existing;
    }

    const now = new Date().toISOString();
    const drawingId = newId("dwg");
    const index: DrawingsIndex = {
      drawings: [
        {
          id: drawingId,
          title: "Untitled",
          createdAt: now,
          updatedAt: now,
          elementCount: 0,
        },
      ],
    };
    await this.putJson(
      this.sceneKey(userId, workspaceId, drawingId),
      {
        type: "excalidraw",
        version: 2,
        elements: [],
        appState: {},
        fileIds: [],
        updatedAt: now,
      } satisfies StoredScene,
      "application/vnd.excalidraw+json",
    );
    await this.putJson(this.drawingsIndexKey(userId, workspaceId), index);
    return index;
  }

  async listDrawings(
    userId: string,
    workspaceId: string,
  ): Promise<DrawingsIndex | null> {
    if (!(await this.verifyWorkspaceOwnership(userId, workspaceId))) {
      return null;
    }
    return this.ensureDrawingsIndex(userId, workspaceId);
  }

  async createDrawing(
    userId: string,
    workspaceId: string,
    input: {
      title?: string;
      elements?: unknown[];
      appState?: Record<string, unknown>;
      files?: Record<string, unknown>;
    },
  ): Promise<DrawingMeta | null> {
    if (!(await this.verifyWorkspaceOwnership(userId, workspaceId))) {
      return null;
    }
    const index = await this.ensureDrawingsIndex(userId, workspaceId);
    const now = new Date().toISOString();
    const drawingId = newId("dwg");
    const elements = Array.isArray(input.elements) ? input.elements : [];
    const fileIds = Object.keys(input.files ?? {});

    if (input.files) {
      await Promise.all(
        Object.entries(input.files).map(([fileId, fileData]) =>
          this.putJson(this.fileKey(userId, workspaceId, fileId), fileData),
        ),
      );
    }

    await this.putJson(
      this.sceneKey(userId, workspaceId, drawingId),
      {
        type: "excalidraw",
        version: 2,
        elements,
        appState: input.appState ?? {},
        fileIds,
        updatedAt: now,
      } satisfies StoredScene,
      "application/vnd.excalidraw+json",
    );

    const meta: DrawingMeta = {
      id: drawingId,
      title: (input.title ?? "").trim().slice(0, 120) || "Untitled",
      createdAt: now,
      updatedAt: now,
      elementCount: elements.length,
    };
    index.drawings.unshift(meta);
    await this.putJson(this.drawingsIndexKey(userId, workspaceId), index);
    return meta;
  }

  async getDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
  ): Promise<{
    meta: DrawingMeta;
    scene: StoredScene;
    files: Record<string, unknown>;
  } | null> {
    const index = await this.listDrawings(userId, workspaceId);
    if (!index) {
      return null;
    }
    const meta = index.drawings.find((d) => d.id === drawingId);
    if (!meta) {
      return null;
    }
    const scene =
      (await this.getJson<StoredScene>(
        this.sceneKey(userId, workspaceId, drawingId),
      )) ??
      ({
        type: "excalidraw",
        version: 2,
        elements: [],
        appState: {},
        fileIds: [],
        updatedAt: meta.updatedAt,
      } satisfies StoredScene);

    const fileIds = new Set<string>(scene.fileIds ?? []);
    for (const el of scene.elements as Array<{ fileId?: string }>) {
      if (el && typeof el.fileId === "string") {
        fileIds.add(el.fileId);
      }
    }

    const files: Record<string, unknown> = {};
    await Promise.all(
      [...fileIds].map(async (fileId) => {
        const data = await this.getJson<unknown>(
          this.fileKey(userId, workspaceId, fileId),
        );
        if (data) {
          files[fileId] = data;
        }
      }),
    );

    return { meta, scene, files };
  }

  async saveDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
    input: {
      title?: string;
      elements: unknown[];
      appState?: Record<string, unknown>;
      files?: Record<string, unknown>;
    },
  ): Promise<DrawingMeta | null> {
    const index = await this.listDrawings(userId, workspaceId);
    if (!index) {
      return null;
    }
    const meta = index.drawings.find((d) => d.id === drawingId);
    if (!meta) {
      return null;
    }

    const now = new Date().toISOString();
    const elements = Array.isArray(input.elements) ? input.elements : [];
    const referencedFileIds = new Set<string>();
    for (const el of elements as Array<{ fileId?: string; isDeleted?: boolean }>) {
      if (el && !el.isDeleted && typeof el.fileId === "string") {
        referencedFileIds.add(el.fileId);
      }
    }

    if (input.files) {
      await Promise.all(
        Object.entries(input.files).map(async ([fileId, fileData]) => {
          referencedFileIds.add(fileId);
          await this.putJson(
            this.fileKey(userId, workspaceId, fileId),
            fileData,
          );
        }),
      );
    }

    await this.putJson(
      this.sceneKey(userId, workspaceId, drawingId),
      {
        type: "excalidraw",
        version: 2,
        elements,
        appState: input.appState ?? {},
        fileIds: [...referencedFileIds],
        updatedAt: now,
      } satisfies StoredScene,
      "application/vnd.excalidraw+json",
    );

    if (typeof input.title === "string" && input.title.trim()) {
      meta.title = input.title.trim().slice(0, 120);
    }
    meta.updatedAt = now;
    meta.elementCount = elements.filter(
      (e: any) => !e?.isDeleted,
    ).length;

    await this.putJson(this.drawingsIndexKey(userId, workspaceId), index);
    return meta;
  }

  async renameDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
    title: string,
  ): Promise<DrawingMeta | null> {
    const index = await this.listDrawings(userId, workspaceId);
    if (!index) {
      return null;
    }
    const meta = index.drawings.find((d) => d.id === drawingId);
    if (!meta) {
      return null;
    }
    meta.title = title.trim().slice(0, 120) || "Untitled";
    meta.updatedAt = new Date().toISOString();
    await this.putJson(this.drawingsIndexKey(userId, workspaceId), index);
    return meta;
  }

  async deleteDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
  ): Promise<{ ok: true; index: DrawingsIndex } | { ok: false; reason: string }> {
    const index = await this.listDrawings(userId, workspaceId);
    if (!index) {
      return { ok: false, reason: "Workspace not found" };
    }
    if (!index.drawings.some((d) => d.id === drawingId)) {
      return { ok: false, reason: "Drawing not found" };
    }
    index.drawings = index.drawings.filter((d) => d.id !== drawingId);
    await this.deletePrefix(
      `${this.workspacePrefix(userId, workspaceId)}/drawings/${drawingId}/`,
    );
    if (index.drawings.length === 0) {
      await this.putJson(this.drawingsIndexKey(userId, workspaceId), index);
      const fresh = await this.ensureDrawingsIndex(userId, workspaceId);
      return { ok: true, index: fresh };
    }
    await this.putJson(this.drawingsIndexKey(userId, workspaceId), index);
    return { ok: true, index };
  }

  private mcpKeysIndexKey(userId: string): string {
    return `${this.userPrefix(userId)}/mcp-keys.json`;
  }

  private mcpTokenLookupKey(tokenHash: string): string {
    return this.k(`mcp-tokens/${tokenHash}.json`);
  }

  private mcpCheckpointKey(userId: string, checkpointId: string): string {
    return `${this.userPrefix(userId)}/mcp-checkpoints/${checkpointId}.json`;
  }

  private driveTokenKey(userId: string): string {
    return `${this.userPrefix(userId)}/drive-token.json`;
  }

  async listMcpKeys(userId: string): Promise<McpKeyMeta[]> {
    const index = await this.getJson<McpKeysIndex>(this.mcpKeysIndexKey(userId));
    return index?.keys ?? [];
  }

  async createMcpKey(
    userId: string,
    name: string,
    workspaceId: string | null = null,
  ): Promise<{ meta: McpKeyMeta; rawToken: string }> {
    const keys = await this.listMcpKeys(userId);
    let scopedWorkspaceId: string | null = null;
    if (workspaceId) {
      const safeWs = sanitizeId(workspaceId);
      if (safeWs && (await this.verifyWorkspaceOwnership(userId, safeWs))) {
        scopedWorkspaceId = safeWs;
      }
    }

    const rawToken = generateMcpToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date().toISOString();
    const meta: McpKeyMeta = {
      id: newId("mcp"),
      name: name.trim().slice(0, 80) || "My MCP Server",
      prefix: `${rawToken.slice(0, 12)}...${rawToken.slice(-4)}`,
      workspaceId: scopedWorkspaceId,
      createdAt: now,
    };

    await this.putJson(this.mcpTokenLookupKey(tokenHash), {
      userId,
      keyId: meta.id,
      name: meta.name,
      workspaceId: scopedWorkspaceId,
      createdAt: now,
    } satisfies McpTokenRecord);

    keys.unshift(meta);
    await this.putJson(this.mcpKeysIndexKey(userId), { keys } satisfies McpKeysIndex);
    return { meta, rawToken };
  }

  async revokeMcpKey(userId: string, keyId: string): Promise<McpKeyMeta[]> {
    const keys = await this.listMcpKeys(userId);
    const remaining = keys.filter((k) => k.id !== keyId);
    await this.putJson(this.mcpKeysIndexKey(userId), {
      keys: remaining,
    } satisfies McpKeysIndex);

    // Also delete matching token lookup record
    let continuationToken: string | undefined;
    const prefix = this.k("mcp-tokens/");
    do {
      const list = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const obj of list.Contents ?? []) {
        if (!obj.Key) continue;
        const rec = await this.getJson<McpTokenRecord>(obj.Key);
        if (rec && rec.userId === userId && rec.keyId === keyId) {
          await this.client.send(
            new DeleteObjectCommand({ Bucket: this.bucket, Key: obj.Key }),
          );
        }
      }
      continuationToken = list.IsTruncated
        ? list.NextContinuationToken
        : undefined;
    } while (continuationToken);

    return remaining;
  }

  async resolveMcpToken(rawToken: string): Promise<McpTokenRecord | null> {
    if (!rawToken || !rawToken.startsWith("excmcp_") || rawToken.length > 128) {
      return null;
    }
    const tokenHash = hashToken(rawToken);
    const rec = await this.getJson<McpTokenRecord>(
      this.mcpTokenLookupKey(tokenHash),
    );
    if (!rec || !sanitizeId(rec.userId)) {
      return null;
    }
    const keys = await this.listMcpKeys(rec.userId);
    if (!keys.some((k) => k.id === rec.keyId)) {
      return null;
    }
    return rec;
  }

  async saveMcpCheckpoint(
    userId: string,
    checkpointId: string,
    data: { elements: unknown[] },
  ): Promise<void> {
    const safeId = sanitizeId(checkpointId);
    if (!safeId) return;
    await this.putJson(this.mcpCheckpointKey(userId, safeId), data);
  }

  async loadMcpCheckpoint(
    userId: string,
    checkpointId: string,
  ): Promise<{ elements: unknown[] } | null> {
    const safeId = sanitizeId(checkpointId);
    if (!safeId) return null;
    return this.getJson<{ elements: unknown[] }>(
      this.mcpCheckpointKey(userId, safeId),
    );
  }

  async getDriveToken(userId: string): Promise<DriveTokenData | null> {
    return this.getJson<DriveTokenData>(this.driveTokenKey(userId));
  }

  async saveDriveToken(userId: string, data: DriveTokenData): Promise<void> {
    await this.putJson(this.driveTokenKey(userId), data);
  }

  async deleteDriveToken(userId: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: this.driveTokenKey(userId),
      }),
    );
  }

  async listShares(userId: string): Promise<ShareRecord[]> {
    const index = await this.getJson<SharesIndex>(this.sharesIndexKey(userId));
    return index?.shares ?? [];
  }

  async getShare(shareId: string): Promise<ShareRecord | null> {
    const safeId = sanitizeId(shareId);
    if (!safeId) {
      return null;
    }
    return this.getJson<ShareRecord>(this.shareRecordKey(safeId));
  }

  async createShare(
    owner: SessionUser,
    input: {
      scope: ShareScope;
      workspaceId: string;
      drawingId?: string | null;
      visibility: ShareVisibility;
      permission: SharePermission;
      allowedEmails?: string[];
    },
  ): Promise<ShareRecord | null> {
    const wsId = sanitizeId(input.workspaceId);
    if (!wsId) {
      return null;
    }
    const workspacesIndex = await this.ensureWorkspaces(owner.id);
    const ws = workspacesIndex.workspaces.find((w) => w.id === wsId);
    if (!ws) {
      return null;
    }

    let drawingId: string | null = null;
    let drawingTitle: string | null = null;
    if (input.scope === "drawing") {
      const safeDwgId = input.drawingId ? sanitizeId(input.drawingId) : null;
      if (!safeDwgId) {
        return null;
      }
      const drawingsIndex = await this.listDrawings(owner.id, wsId);
      const dwg = drawingsIndex?.drawings.find((d) => d.id === safeDwgId);
      if (!dwg) {
        return null;
      }
      drawingId = dwg.id;
      drawingTitle = dwg.title;
    }

    const now = new Date().toISOString();
    const record: ShareRecord = {
      id: newId("shr"),
      ownerUserId: owner.id,
      ownerName: owner.name,
      ownerEmail: owner.email,
      scope: input.scope,
      workspaceId: ws.id,
      workspaceName: ws.name,
      drawingId,
      drawingTitle,
      visibility: input.visibility,
      permission: input.permission,
      allowedEmails:
        input.visibility === "restricted"
          ? normalizeAllowedEmails(input.allowedEmails)
          : [],
      createdAt: now,
      updatedAt: now,
    };

    await this.putJson(this.shareRecordKey(record.id), record);
    const existing = await this.listShares(owner.id);
    existing.unshift(record);
    await this.putJson(this.sharesIndexKey(owner.id), {
      shares: existing,
    } satisfies SharesIndex);
    return record;
  }

  async updateShare(
    userId: string,
    shareId: string,
    patch: {
      scope?: ShareScope;
      drawingId?: string | null;
      visibility?: ShareVisibility;
      permission?: SharePermission;
      allowedEmails?: string[];
    },
  ): Promise<ShareRecord | null> {
    const safeId = sanitizeId(shareId);
    if (!safeId) {
      return null;
    }
    const existing = await this.getJson<ShareRecord>(this.shareRecordKey(safeId));
    if (!existing || existing.ownerUserId !== userId) {
      return null;
    }

    if (patch.scope === "workspace") {
      existing.scope = "workspace";
      existing.drawingId = null;
      existing.drawingTitle = null;
    } else if (patch.scope === "drawing") {
      const safeDwgId = patch.drawingId
        ? sanitizeId(patch.drawingId)
        : existing.drawingId;
      if (!safeDwgId) {
        return null;
      }
      const drawingsIndex = await this.listDrawings(userId, existing.workspaceId);
      const dwg = drawingsIndex?.drawings.find((d) => d.id === safeDwgId);
      if (!dwg) {
        return null;
      }
      existing.scope = "drawing";
      existing.drawingId = dwg.id;
      existing.drawingTitle = dwg.title;
    }

    if (patch.visibility === "public" || patch.visibility === "restricted") {
      existing.visibility = patch.visibility;
    }
    if (patch.permission === "view" || patch.permission === "edit") {
      existing.permission = patch.permission;
    }
    if (existing.visibility === "restricted") {
      if (patch.allowedEmails !== undefined) {
        existing.allowedEmails = normalizeAllowedEmails(patch.allowedEmails);
      }
    } else {
      existing.allowedEmails = [];
    }
    existing.updatedAt = new Date().toISOString();

    await this.putJson(this.shareRecordKey(safeId), existing);
    const list = await this.listShares(userId);
    const next = list.map((s) => (s.id === existing.id ? existing : s));
    await this.putJson(this.sharesIndexKey(userId), {
      shares: next,
    } satisfies SharesIndex);
    return existing;
  }

  async deleteShare(userId: string, shareId: string): Promise<ShareRecord[]> {
    const safeId = sanitizeId(shareId);
    const list = await this.listShares(userId);
    if (safeId) {
      const target = await this.getJson<ShareRecord>(this.shareRecordKey(safeId));
      if (target && target.ownerUserId === userId) {
        await this.client
          .send(
            new DeleteObjectCommand({
              Bucket: this.bucket,
              Key: this.shareRecordKey(safeId),
            }),
          )
          .catch(() => {});
      }
    }
    const remaining = list.filter((s) => s.id !== safeId);
    await this.putJson(this.sharesIndexKey(userId), {
      shares: remaining,
    } satisfies SharesIndex);
    return remaining;
  }
}
