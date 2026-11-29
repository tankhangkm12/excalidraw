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

function escXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderFallbackPreviewSvg(scene: StoredScene | null): string {
  const bg =
    typeof scene?.appState?.viewBackgroundColor === "string" &&
    scene.appState.viewBackgroundColor
      ? scene.appState.viewBackgroundColor
      : "#ffffff";
  const els = (scene?.elements ?? []).filter(
    (e: any) => e && !e.isDeleted && typeof e.x === "number" && typeof e.y === "number",
  ) as Array<any>;

  if (els.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="${escXml(bg)}"/><text x="160" y="95" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" fill="#9ca3af">Empty drawing</text></svg>`;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const el of els) {
    const x = Number(el.x) || 0;
    const y = Number(el.y) || 0;
    const w = Number(el.width) || 0;
    const h = Number(el.height) || 0;
    const x1 = Math.min(x, x + w);
    const x2 = Math.max(x, x + w);
    const y1 = Math.min(y, y + h);
    const y2 = Math.max(y, y + h);
    if (x1 < minX) minX = x1;
    if (y1 < minY) minY = y1;
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
  }

  const pad = 28;
  const vx = minX - pad;
  const vy = minY - pad;
  const vw = Math.max(120, maxX - minX + pad * 2);
  const vh = Math.max(80, maxY - minY + pad * 2);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}">`,
    `<rect x="${vx.toFixed(1)}" y="${vy.toFixed(1)}" width="${vw.toFixed(1)}" height="${vh.toFixed(1)}" fill="${escXml(bg)}"/>`,
  ];

  for (const el of els.slice(0, 300)) {
    const stroke = typeof el.strokeColor === "string" ? el.strokeColor : "#1e1e1e";
    const fill =
      typeof el.backgroundColor === "string" && el.backgroundColor !== "transparent"
        ? el.backgroundColor
        : "none";
    const sw = Math.max(1, Number(el.strokeWidth) || 2);
    const x = Number(el.x) || 0;
    const y = Number(el.y) || 0;
    const w = Math.abs(Number(el.width) || 0);
    const h = Math.abs(Number(el.height) || 0);
    const opacity =
      typeof el.opacity === "number" ? (el.opacity / 100).toFixed(2) : "1";

    if (el.type === "rectangle" || el.type === "frame" || el.type === "image") {
      const rx = el.roundness ? Math.min(12, Math.min(w, h) * 0.15) : 0;
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx.toFixed(1)}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${sw}" opacity="${opacity}"/>`,
      );
    } else if (el.type === "ellipse") {
      parts.push(
        `<ellipse cx="${(x + w / 2).toFixed(1)}" cy="${(y + h / 2).toFixed(1)}" rx="${(w / 2).toFixed(1)}" ry="${(h / 2).toFixed(1)}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${sw}" opacity="${opacity}"/>`,
      );
    } else if (el.type === "diamond") {
      const pts = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`;
      parts.push(
        `<polygon points="${pts}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${sw}" opacity="${opacity}"/>`,
      );
    } else if (
      (el.type === "line" || el.type === "arrow" || el.type === "freedraw") &&
      Array.isArray(el.points) &&
      el.points.length > 0
    ) {
      const pts = el.points
        .map((p: number[]) => `${(x + (Number(p[0]) || 0)).toFixed(1)},${(y + (Number(p[1]) || 0)).toFixed(1)}`)
        .join(" ");
      parts.push(
        `<polyline points="${pts}" fill="none" stroke="${escXml(stroke)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>`,
      );
    } else if (el.type === "text" && typeof el.text === "string") {
      const fs = Math.max(10, Number(el.fontSize) || 18);
      const firstLine = el.text.split("\n")[0]?.slice(0, 60) || "";
      parts.push(
        `<text x="${x.toFixed(1)}" y="${(y + fs).toFixed(1)}" font-family="system-ui,sans-serif" font-size="${fs}" fill="${escXml(stroke)}" opacity="${opacity}">${escXml(firstLine)}</text>`,
      );
    }
  }

  parts.push("</svg>");
  return parts.join("");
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

  private previewKey(
    userId: string,
    workspaceId: string,
    drawingId: string,
  ): string {
    return `${this.workspacePrefix(userId, workspaceId)}/drawings/${drawingId}/preview.json`;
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

  async getUserProfile(userId: string): Promise<SessionUser | null> {
    const profile = await this.getJson<Partial<SessionUser>>(
      this.profileKey(userId),
    );
    if (!profile || !profile.email) {
      return null;
    }
    return {
      id: userId,
      email: profile.email,
      name: profile.name || profile.email.split("@")[0],
      picture: profile.picture || "",
    };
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
      thumbnailDataUrl?: string;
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

    if (typeof input.thumbnailDataUrl === "string") {
      const m = input.thumbnailDataUrl.match(
        /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/,
      );
      if (m && m[2].length <= 800_000) {
        await this.putJson(this.previewKey(userId, workspaceId, drawingId), {
          contentType: m[1],
          dataBase64: m[2],
        });
      }
    } else {
      await this.client
        .send(
          new DeleteObjectCommand({
            Bucket: this.bucket,
            Key: this.previewKey(userId, workspaceId, drawingId),
          }),
        )
        .catch(() => {});
    }

    return meta;
  }

  async getDrawingPreview(
    userId: string,
    workspaceId: string,
    drawingId: string,
  ): Promise<{ contentType: string; body: Buffer } | null> {
    const index = await this.listDrawings(userId, workspaceId);
    if (!index || !index.drawings.some((d) => d.id === drawingId)) {
      return null;
    }
    const stored = await this.getJson<{
      contentType?: string;
      dataBase64?: string;
    }>(this.previewKey(userId, workspaceId, drawingId));
    if (stored?.contentType && stored?.dataBase64) {
      return {
        contentType: stored.contentType,
        body: Buffer.from(stored.dataBase64, "base64"),
      };
    }
    const scene = await this.getJson<StoredScene>(
      this.sceneKey(userId, workspaceId, drawingId),
    );
    const svg = renderFallbackPreviewSvg(scene);
    return {
      contentType: "image/svg+xml",
      body: Buffer.from(svg, "utf8"),
    };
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

  async moveDrawing(
    userId: string,
    sourceWorkspaceId: string,
    drawingId: string,
    targetWorkspaceId: string,
  ): Promise<
    | {
        ok: true;
        drawing: DrawingMeta;
        sourceWorkspaceId: string;
        targetWorkspaceId: string;
        sourceDrawings: DrawingMeta[];
        targetDrawings: DrawingMeta[];
      }
    | { ok: false; reason: string }
  > {
    if (sourceWorkspaceId === targetWorkspaceId) {
      return { ok: false, reason: "Source and target workspaces are the same" };
    }
    const wsIndex = await this.ensureWorkspaces(userId);
    const sourceWs = wsIndex.workspaces.find((w) => w.id === sourceWorkspaceId);
    const targetWs = wsIndex.workspaces.find((w) => w.id === targetWorkspaceId);
    if (!sourceWs || !targetWs) {
      return { ok: false, reason: "Source or target workspace not found" };
    }

    const sourceData = await this.getDrawing(userId, sourceWorkspaceId, drawingId);
    if (!sourceData) {
      return { ok: false, reason: "Drawing not found" };
    }
    const targetIndex =
      (await this.listDrawings(userId, targetWorkspaceId)) ??
      (await this.ensureDrawingsIndex(userId, targetWorkspaceId));

    const destDrawingId = targetIndex.drawings.some((d) => d.id === drawingId)
      ? newId("dwg")
      : drawingId;

    await Promise.all(
      Object.entries(sourceData.files).map(([fileId, fileData]) =>
        this.putJson(this.fileKey(userId, targetWorkspaceId, fileId), fileData),
      ),
    );

    const now = new Date().toISOString();
    await this.putJson(
      this.sceneKey(userId, targetWorkspaceId, destDrawingId),
      {
        ...sourceData.scene,
        updatedAt: now,
      } satisfies StoredScene,
      "application/vnd.excalidraw+json",
    );

    const preview = await this.getJson<{
      contentType?: string;
      dataBase64?: string;
    }>(this.previewKey(userId, sourceWorkspaceId, drawingId));
    if (preview?.contentType && preview?.dataBase64) {
      await this.putJson(
        this.previewKey(userId, targetWorkspaceId, destDrawingId),
        preview,
      );
    }

    const movedMeta: DrawingMeta = {
      ...sourceData.meta,
      id: destDrawingId,
      updatedAt: now,
    };
    targetIndex.drawings.unshift(movedMeta);
    await this.putJson(
      this.drawingsIndexKey(userId, targetWorkspaceId),
      targetIndex,
    );

    const delRes = await this.deleteDrawing(userId, sourceWorkspaceId, drawingId);
    const sourceDrawings = delRes.ok ? delRes.index.drawings : [];

    // Keep single-page share records aligned with the moved drawing's new workspace
    const shares = await this.listShares(userId);
    let sharesDirty = false;
    for (const s of shares) {
      if (
        s.scope === "drawing" &&
        s.workspaceId === sourceWorkspaceId &&
        s.drawingId === drawingId
      ) {
        s.workspaceId = targetWorkspaceId;
        s.workspaceName = targetWs.name;
        s.drawingId = destDrawingId;
        s.updatedAt = now;
        sharesDirty = true;
        await this.putJson(this.shareRecordKey(s.id), s);
      }
    }
    if (sharesDirty) {
      await this.putJson(this.sharesIndexKey(userId), {
        shares,
      } satisfies SharesIndex);
    }

    return {
      ok: true,
      drawing: movedMeta,
      sourceWorkspaceId,
      targetWorkspaceId,
      sourceDrawings,
      targetDrawings: targetIndex.drawings,
    };
  }

  async duplicateDrawing(
    userId: string,
    sourceWorkspaceId: string,
    drawingId: string,
    opts?: { targetWorkspaceId?: string; title?: string },
  ): Promise<
    | { ok: true; workspaceId: string; drawing: DrawingMeta }
    | { ok: false; reason: string }
  > {
    const destWsId = opts?.targetWorkspaceId || sourceWorkspaceId;
    if (!(await this.verifyWorkspaceOwnership(userId, destWsId))) {
      return { ok: false, reason: "Target workspace not found" };
    }
    const sourceData = await this.getDrawing(userId, sourceWorkspaceId, drawingId);
    if (!sourceData) {
      return { ok: false, reason: "Drawing not found" };
    }
    const title =
      (opts?.title ?? "").trim().slice(0, 120) ||
      `${sourceData.meta.title} (Copy)`.slice(0, 120);

    const created = await this.createDrawing(userId, destWsId, {
      title,
      elements: sourceData.scene.elements,
      appState: sourceData.scene.appState,
      files: sourceData.files,
    });
    if (!created) {
      return { ok: false, reason: "Failed to duplicate drawing" };
    }

    const preview = await this.getJson<{
      contentType?: string;
      dataBase64?: string;
    }>(this.previewKey(userId, sourceWorkspaceId, drawingId));
    if (preview?.contentType && preview?.dataBase64) {
      await this.putJson(this.previewKey(userId, destWsId, created.id), preview);
    }

    return { ok: true, workspaceId: destWsId, drawing: created };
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
