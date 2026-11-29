import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { SessionUser } from "./auth.js";
import { newId } from "./auth.js";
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
}
