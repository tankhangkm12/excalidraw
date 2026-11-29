import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { SessionUser } from "./auth.js";
import { generateMcpToken, hashToken, newId, sanitizeId } from "./auth.js";
import type { AppConfig } from "./config.js";

const S3_TIMEOUT_MS = 15_000;
const S3_FILE_CONCURRENCY = 8;
const MAX_WORKSPACES = 100;
const MAX_DRAWINGS_PER_WORKSPACE = 500;
const MAX_FILES_PER_DRAWING = 200;
const MAX_MCP_KEYS = 50;
const MAX_SHARES = 200;
const MAX_ALLOWED_EMAILS = 200;

export interface WorkspaceMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspacesIndex {
  schemaVersion?: number;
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
  schemaVersion?: number;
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
  lastUsedAt?: string;
}

interface StoredMcpKeyMeta extends McpKeyMeta {
  tokenHash?: string;
}

export interface McpKeysIndex {
  schemaVersion?: number;
  keys: StoredMcpKeyMeta[];
}

export interface McpTokenRecord {
  userId: string;
  keyId: string;
  name: string;
  workspaceId: string | null;
  createdAt: string;
}

export interface McpCheckpointRecord {
  elements: unknown[];
  workspaceId?: string | null;
  updatedAt?: string;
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
  schemaVersion?: number;
  shares: ShareRecord[];
}

export class StorageError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const ALLOWED_PREVIEW_MIME = new Set(["image/webp", "image/png", "image/jpeg"]);
const SAFE_COLOR_RE =
  /^(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0?\.\d+|1(?:\.0+)?|0))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0?\.\d+|1(?:\.0+)?|0))?\s*\)|transparent|none|black|white|red|blue|green|gray|grey|currentColor)$/i;

function safeCssColor(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") {
    return fallback;
  }
  const trimmed = raw.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function escXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function hasValidImageMagicBytes(mime: string, buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (mime === "image/png") {
    return (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === "image/webp") {
    return (
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from(
    { length: Math.min(limit, Math.max(1, items.length)) },
    async () => {
      while (nextIdx < items.length) {
        const current = nextIdx++;
        results[current] = await worker(items[current], current);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

function renderFallbackPreviewSvg(scene: StoredScene | null): string {
  const bg = safeCssColor(scene?.appState?.viewBackgroundColor, "#ffffff");
  const validEls = (scene?.elements ?? [])
    .filter(
      (e: any) =>
        e &&
        !e.isDeleted &&
        Number.isFinite(e.x) &&
        Number.isFinite(e.y),
    )
    .slice(0, 300) as Array<any>;

  if (validEls.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="${escXml(bg)}"/><text x="160" y="95" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" fill="#9ca3af">Empty drawing</text></svg>`;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expandPoint = (px: number, py: number) => {
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  };

  for (const el of validEls) {
    const x = el.x as number;
    const y = el.y as number;
    const w = Number.isFinite(el.width) ? (el.width as number) : 0;
    const h = Number.isFinite(el.height) ? (el.height as number) : 0;
    expandPoint(Math.min(x, x + w), Math.min(y, y + h));
    expandPoint(Math.max(x, x + w), Math.max(y, y + h));
    if (Array.isArray(el.points)) {
      for (const p of el.points) {
        if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
          expandPoint(x + (p[0] as number), y + (p[1] as number));
        }
      }
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 320;
    maxY = 180;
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

  const renderLabelText = (
    text: string,
    cx: number,
    cy: number,
    fontSize: number,
    color: string,
    opacity: string,
  ) => {
    const lines = text.split("\n").slice(0, 6);
    const lineHeight = fontSize * 1.2;
    const startY = cy - ((lines.length - 1) * lineHeight) / 2 + fontSize * 0.35;
    lines.forEach((line, idx) => {
      const ly = startY + idx * lineHeight;
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="system-ui,sans-serif" font-size="${fontSize.toFixed(1)}" fill="${escXml(color)}" opacity="${opacity}">${escXml(line.slice(0, 80))}</text>`,
      );
    });
  };

  for (const el of validEls) {
    const stroke = safeCssColor(el.strokeColor, "#1e1e1e");
    const rawBg = typeof el.backgroundColor === "string" ? el.backgroundColor : "";
    const fill =
      rawBg && rawBg !== "transparent"
        ? safeCssColor(rawBg, "none")
        : "none";
    const sw = Number.isFinite(el.strokeWidth)
      ? Math.max(1, Math.min(20, el.strokeWidth))
      : 2;
    const rawX = el.x as number;
    const rawY = el.y as number;
    const rawW = Number.isFinite(el.width) ? (el.width as number) : 0;
    const rawH = Number.isFinite(el.height) ? (el.height as number) : 0;
    const x = Math.min(rawX, rawX + rawW);
    const y = Math.min(rawY, rawY + rawH);
    const w = Math.abs(rawW);
    const h = Math.abs(rawH);
    const opNum = Number.isFinite(el.opacity)
      ? Math.max(0, Math.min(100, el.opacity)) / 100
      : 1;
    const opacity = opNum.toFixed(2);

    if (el.type === "rectangle" || el.type === "frame" || el.type === "image") {
      const rx = el.roundness ? Math.min(12, Math.min(w, h) * 0.15) : 0;
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx.toFixed(1)}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${sw}" opacity="${opacity}"/>`,
      );
      if (isPlainObject(el.label) && typeof el.label.text === "string") {
        const fs = Number.isFinite(el.label.fontSize)
          ? Math.max(8, Math.min(72, Number(el.label.fontSize)))
          : 16;
        renderLabelText(
          el.label.text,
          x + w / 2,
          y + h / 2,
          fs,
          safeCssColor(el.label.strokeColor, stroke),
          opacity,
        );
      }
    } else if (el.type === "ellipse") {
      parts.push(
        `<ellipse cx="${(x + w / 2).toFixed(1)}" cy="${(y + h / 2).toFixed(1)}" rx="${(w / 2).toFixed(1)}" ry="${(h / 2).toFixed(1)}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${sw}" opacity="${opacity}"/>`,
      );
      if (isPlainObject(el.label) && typeof el.label.text === "string") {
        const fs = Number.isFinite(el.label.fontSize)
          ? Math.max(8, Math.min(72, Number(el.label.fontSize)))
          : 16;
        renderLabelText(
          el.label.text,
          x + w / 2,
          y + h / 2,
          fs,
          safeCssColor(el.label.strokeColor, stroke),
          opacity,
        );
      }
    } else if (el.type === "diamond") {
      const pts = `${(x + w / 2).toFixed(1)},${y.toFixed(1)} ${(x + w).toFixed(1)},${(y + h / 2).toFixed(1)} ${(x + w / 2).toFixed(1)},${(y + h).toFixed(1)} ${x.toFixed(1)},${(y + h / 2).toFixed(1)}`;
      parts.push(
        `<polygon points="${pts}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${sw}" opacity="${opacity}"/>`,
      );
      if (isPlainObject(el.label) && typeof el.label.text === "string") {
        const fs = Number.isFinite(el.label.fontSize)
          ? Math.max(8, Math.min(72, Number(el.label.fontSize)))
          : 16;
        renderLabelText(
          el.label.text,
          x + w / 2,
          y + h / 2,
          fs,
          safeCssColor(el.label.strokeColor, stroke),
          opacity,
        );
      }
    } else if (
      (el.type === "line" || el.type === "arrow" || el.type === "freedraw") &&
      Array.isArray(el.points) &&
      el.points.length > 0
    ) {
      const validPts: Array<[number, number]> = [];
      for (const p of el.points) {
        if (
          Array.isArray(p) &&
          Number.isFinite(p[0]) &&
          Number.isFinite(p[1])
        ) {
          validPts.push([rawX + (p[0] as number), rawY + (p[1] as number)]);
        }
      }
      if (validPts.length > 0) {
        const maxPts = 500;
        const step =
          validPts.length > maxPts ? Math.ceil(validPts.length / maxPts) : 1;
        const sampled =
          step > 1
            ? validPts.filter((_, i) => i % step === 0 || i === validPts.length - 1)
            : validPts;
        const ptsAttr = sampled
          .map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`)
          .join(" ");
        parts.push(
          `<polyline points="${ptsAttr}" fill="none" stroke="${escXml(stroke)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>`,
        );

        if (el.type === "arrow" && sampled.length >= 2) {
          const drawHead = (tip: [number, number], prev: [number, number]) => {
            const ang = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
            const headLen = Math.max(8, sw * 4);
            const x1 = tip[0] - headLen * Math.cos(ang - Math.PI / 6);
            const y1 = tip[1] - headLen * Math.sin(ang - Math.PI / 6);
            const x2 = tip[0] - headLen * Math.cos(ang + Math.PI / 6);
            const y2 = tip[1] - headLen * Math.sin(ang + Math.PI / 6);
            parts.push(
              `<polyline points="${x1.toFixed(1)},${y1.toFixed(1)} ${tip[0].toFixed(1)},${tip[1].toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}" fill="none" stroke="${escXml(stroke)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>`,
            );
          };
          if (el.endArrowhead !== null) {
            drawHead(sampled[sampled.length - 1], sampled[sampled.length - 2]);
          }
          if (el.startArrowhead) {
            drawHead(sampled[0], sampled[1]);
          }
        }
      }
    } else if (el.type === "text" && typeof el.text === "string") {
      const fs = Number.isFinite(el.fontSize)
        ? Math.max(8, Math.min(72, Number(el.fontSize)))
        : 18;
      const lines = el.text.split("\n").slice(0, 6);
      const lineHeight = fs * 1.25;
      const anchor = el.containerId ? "middle" : "start";
      const tx = el.containerId ? x + w / 2 : x;
      lines.forEach((line: string, idx: number) => {
        const ty = y + fs + idx * lineHeight;
        parts.push(
          `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" font-family="system-ui,sans-serif" font-size="${fs.toFixed(1)}" fill="${escXml(stroke)}" opacity="${opacity}">${escXml(line.slice(0, 80))}</text>`,
        );
      });
    }
  }

  parts.push("</svg>");
  return parts.join("");
}

export function normalizeAllowedEmails(emails: unknown): string[] {
  if (!Array.isArray(emails)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    if (typeof raw !== "string") continue;
    const email = raw.trim().toLowerCase();
    if (
      !email ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      seen.has(email)
    ) {
      continue;
    }
    seen.add(email);
    out.push(email);
    if (out.length >= MAX_ALLOWED_EMAILS) {
      break;
    }
  }
  return out;
}

function isPreconditionError(err: any): boolean {
  const code = err?.$metadata?.httpStatusCode;
  return (
    code === 412 ||
    code === 409 ||
    err?.name === "PreconditionFailed" ||
    err?.name === "ConditionalRequestConflict"
  );
}

function isConditionalUnsupported(err: any): boolean {
  const code = err?.$metadata?.httpStatusCode;
  return code === 501 || err?.name === "NotImplemented";
}

function isNotFoundError(err: any): boolean {
  return err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;
}

export class WorkspaceStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly keyLocks = new Map<string, Promise<unknown>>();
  private conditionalSupported = true;

  constructor(config: AppConfig) {
    this.bucket = config.s3Bucket;
    this.prefix = config.s3Prefix;
    const hasStaticCreds = Boolean(
      config.s3AccessKeyId && config.s3SecretAccessKey,
    );
    this.client = new S3Client({
      region: config.s3Region || "auto",
      ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
      forcePathStyle: config.s3ForcePathStyle,
      ...(hasStaticCreds
        ? {
            credentials: {
              accessKeyId: config.s3AccessKeyId,
              secretAccessKey: config.s3SecretAccessKey,
            },
          }
        : {}),
    });
  }

  private withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (this.keyLocks.get(key) === tracked) {
        this.keyLocks.delete(key);
      }
    });
    this.keyLocks.set(key, tracked);
    return next;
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
    const safeFileId = sanitizeId(fileId);
    if (!safeFileId) {
      throw new StorageError(`Invalid fileId: "${fileId}"`, 400);
    }
    return `${this.workspacePrefix(userId, workspaceId)}/files/${safeFileId}.json`;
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

  async checkHealth(): Promise<boolean> {
    await this.client.send(
      new HeadBucketCommand({ Bucket: this.bucket }),
      { abortSignal: AbortSignal.timeout(5_000) },
    );
    return true;
  }

  private async getJsonWithEtag<T>(
    key: string,
  ): Promise<{ data: T; etag?: string } | null> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
      );
      if (!res.Body) {
        return null;
      }
      const text = await res.Body.transformToString("utf8");
      try {
        return { data: JSON.parse(text) as T, etag: res.ETag };
      } catch (parseErr) {
        console.error(`[s3] Corrupted JSON at key "${key}":`, parseErr);
        return null;
      }
    } catch (err: any) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  private async getJson<T>(key: string): Promise<T | null> {
    const res = await this.getJsonWithEtag<T>(key);
    return res ? res.data : null;
  }

  private async putJson(
    key: string,
    data: unknown,
    contentType = "application/json",
    condition?: { ifMatch?: string; ifNoneMatch?: string },
  ): Promise<void> {
    const cmdInput: any = {
      Bucket: this.bucket,
      Key: key,
      Body: JSON.stringify(data),
      ContentType: contentType,
    };
    if (this.conditionalSupported && condition?.ifMatch) {
      cmdInput.IfMatch = condition.ifMatch;
    } else if (this.conditionalSupported && condition?.ifNoneMatch) {
      cmdInput.IfNoneMatch = condition.ifNoneMatch;
    }

    try {
      await this.client.send(new PutObjectCommand(cmdInput), {
        abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS),
      });
    } catch (err: any) {
      if (
        (cmdInput.IfMatch || cmdInput.IfNoneMatch) &&
        isConditionalUnsupported(err)
      ) {
        this.conditionalSupported = false;
        delete cmdInput.IfMatch;
        delete cmdInput.IfNoneMatch;
        await this.client.send(new PutObjectCommand(cmdInput), {
          abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS),
        });
        return;
      }
      throw err;
    }
  }

  private async mutateJsonWithRetry<T>(
    key: string,
    updater: (
      current: T | null,
    ) => Promise<{ next: T; skipWrite?: boolean }> | { next: T; skipWrite?: boolean },
  ): Promise<T> {
    return this.withKeyLock(key, async () => {
      const maxAttempts = 5;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const current = await this.getJsonWithEtag<T>(key);
        const { next, skipWrite } = await updater(current?.data ?? null);
        if (skipWrite) {
          return next;
        }
        try {
          await this.putJson(
            key,
            next,
            "application/json",
            current?.etag
              ? { ifMatch: current.etag }
              : current === null
                ? { ifNoneMatch: "*" }
                : undefined,
          );
          return next;
        } catch (err) {
          if (isPreconditionError(err) && attempt < maxAttempts - 1) {
            await new Promise((r) =>
              setTimeout(r, 25 + Math.floor(Math.random() * 50) * (attempt + 1)),
            );
            continue;
          }
          throw err;
        }
      }
      throw new StorageError("Concurrent update conflict on storage index", 409);
    });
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
        { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
      );
      const keys = (list.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => Boolean(k));

      if (keys.length > 0) {
        // DeleteObjects supports up to 1000 keys per batch
        for (let i = 0; i < keys.length; i += 1000) {
          const batch = keys.slice(i, i + 1000);
          const delRes = await this.client.send(
            new DeleteObjectsCommand({
              Bucket: this.bucket,
              Delete: {
                Objects: batch.map((Key) => ({ Key })),
                Quiet: true,
              },
            }),
            { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
          );
          if (delRes.Errors && delRes.Errors.length > 0) {
            throw new Error(
              `Batch delete failed for prefix ${prefix}: ${delRes.Errors[0].Message || delRes.Errors[0].Code}`,
            );
          }
        }
      }

      continuationToken = list.IsTruncated
        ? list.NextContinuationToken
        : undefined;
    } while (continuationToken);
  }

  async upsertUserProfile(user: SessionUser): Promise<void> {
    await this.mutateJsonWithRetry<Record<string, unknown>>(
      this.profileKey(user.id),
      (existing) => {
        const now = new Date().toISOString();
        return {
          next: {
            ...existing,
            ...user,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          },
        };
      },
    );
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

  async getWorkspacesIndexReadOnly(
    userId: string,
  ): Promise<WorkspacesIndex | null> {
    return this.getJson<WorkspacesIndex>(this.workspacesIndexKey(userId));
  }

  async ensureWorkspaces(userId: string): Promise<WorkspacesIndex> {
    const existing = await this.getWorkspacesIndexReadOnly(userId);
    if (existing && existing.workspaces.length > 0) {
      return existing;
    }

    let createdWsId: string | null = null;
    const index = await this.mutateJsonWithRetry<WorkspacesIndex>(
      this.workspacesIndexKey(userId),
      (current) => {
        if (current && current.workspaces.length > 0) {
          return { next: current, skipWrite: true };
        }
        const now = new Date().toISOString();
        const wsId = newId("ws");
        createdWsId = wsId;
        return {
          next: {
            schemaVersion: 1,
            activeWorkspaceId: wsId,
            workspaces: [
              {
                id: wsId,
                name: "My Group",
                createdAt: now,
                updatedAt: now,
              },
            ],
          },
        };
      },
    );

    if (createdWsId) {
      await this.ensureDrawingsIndex(userId, createdWsId);
    }
    return index;
  }

  async createWorkspace(
    userId: string,
    name: string,
  ): Promise<{ index: WorkspacesIndex; workspace: WorkspaceMeta }> {
    await this.ensureWorkspaces(userId);
    let createdWorkspace!: WorkspaceMeta;
    const index = await this.mutateJsonWithRetry<WorkspacesIndex>(
      this.workspacesIndexKey(userId),
      (current) => {
        const base: WorkspacesIndex = current ?? {
          schemaVersion: 1,
          activeWorkspaceId: "",
          workspaces: [],
        };
        if (base.workspaces.length >= MAX_WORKSPACES) {
          throw new StorageError(
            `Maximum limit of ${MAX_WORKSPACES} groups reached`,
            400,
          );
        }
        const now = new Date().toISOString();
        createdWorkspace = {
          id: newId("ws"),
          name: name.trim().slice(0, 80) || "Untitled Group",
          createdAt: now,
          updatedAt: now,
        };
        return {
          next: {
            schemaVersion: 1,
            activeWorkspaceId: createdWorkspace.id,
            workspaces: [...base.workspaces, createdWorkspace],
          },
        };
      },
    );
    await this.ensureDrawingsIndex(userId, createdWorkspace.id);
    return { index, workspace: createdWorkspace };
  }

  async updateWorkspace(
    userId: string,
    workspaceId: string,
    patch: { name?: string; setActive?: boolean },
  ): Promise<WorkspacesIndex | null> {
    await this.ensureWorkspaces(userId);
    let found = false;
    let renamedTo: string | null = null;

    const index = await this.mutateJsonWithRetry<WorkspacesIndex>(
      this.workspacesIndexKey(userId),
      (current) => {
        if (!current) {
          return {
            next: { schemaVersion: 1, activeWorkspaceId: "", workspaces: [] },
            skipWrite: true,
          };
        }
        const nextList = current.workspaces.map((w) => {
          if (w.id !== workspaceId) return w;
          found = true;
          if (typeof patch.name === "string" && patch.name.trim()) {
            const trimmed = patch.name.trim().slice(0, 80);
            renamedTo = trimmed;
            return {
              ...w,
              name: trimmed,
              updatedAt: new Date().toISOString(),
            };
          }
          return w;
        });
        if (!found) {
          return { next: current, skipWrite: true };
        }
        return {
          next: {
            schemaVersion: 1,
            activeWorkspaceId: patch.setActive
              ? workspaceId
              : current.activeWorkspaceId,
            workspaces: nextList,
          },
        };
      },
    );

    if (!found) {
      return null;
    }

    if (renamedTo) {
      await this.syncShareMetadataForWorkspace(userId, workspaceId, renamedTo);
    }
    return index;
  }

  async deleteWorkspace(
    userId: string,
    workspaceId: string,
  ): Promise<{ ok: true; index: WorkspacesIndex } | { ok: false; reason: string }> {
    await this.ensureWorkspaces(userId);
    let errorReason: string | null = null;

    const index = await this.mutateJsonWithRetry<WorkspacesIndex>(
      this.workspacesIndexKey(userId),
      (current) => {
        if (!current || current.workspaces.length <= 1) {
          errorReason = "Cannot delete your last group";
          return {
            next: current ?? { schemaVersion: 1, activeWorkspaceId: "", workspaces: [] },
            skipWrite: true,
          };
        }
        if (!current.workspaces.some((w) => w.id === workspaceId)) {
          errorReason = "Group not found";
          return { next: current, skipWrite: true };
        }
        const remaining = current.workspaces.filter((w) => w.id !== workspaceId);
        return {
          next: {
            schemaVersion: 1,
            activeWorkspaceId:
              current.activeWorkspaceId === workspaceId
                ? remaining[0].id
                : current.activeWorkspaceId,
            workspaces: remaining,
          },
        };
      },
    );

    if (errorReason) {
      return { ok: false, reason: errorReason };
    }

    await Promise.all([
      this.deletePrefix(`${this.workspacePrefix(userId, workspaceId)}/`),
      this.revokeSharesForTarget(userId, workspaceId),
      this.revokeMcpKeysForWorkspace(userId, workspaceId),
    ]);

    return { ok: true, index };
  }

  private async verifyWorkspaceOwnership(
    userId: string,
    workspaceId: string,
  ): Promise<boolean> {
    const existing = await this.getWorkspacesIndexReadOnly(userId);
    if (existing && existing.workspaces.length > 0) {
      return existing.workspaces.some((w) => w.id === workspaceId);
    }
    const ensured = await this.ensureWorkspaces(userId);
    return ensured.workspaces.some((w) => w.id === workspaceId);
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

    return this.mutateJsonWithRetry<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
      (current) => {
        if (current && current.drawings.length > 0) {
          return { next: current, skipWrite: true };
        }
        return {
          next: {
            schemaVersion: 1,
            drawings: [
              {
                id: drawingId,
                title: "Untitled",
                createdAt: now,
                updatedAt: now,
                elementCount: 0,
              },
            ],
          },
        };
      },
    );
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

  private validateAndExtractFiles(
    rawFiles: unknown,
  ): Array<[string, unknown]> {
    if (rawFiles === undefined || rawFiles === null) {
      return [];
    }
    if (!isPlainObject(rawFiles)) {
      throw new StorageError("files must be a plain object", 400);
    }
    const entries = Object.entries(rawFiles);
    if (entries.length > MAX_FILES_PER_DRAWING) {
      throw new StorageError(
        `Too many files in drawing (max ${MAX_FILES_PER_DRAWING})`,
        400,
      );
    }
    for (const [fileId] of entries) {
      if (!sanitizeId(fileId)) {
        throw new StorageError(`Invalid fileId: "${fileId}"`, 400);
      }
    }
    return entries;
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
    const currentIndex = await this.ensureDrawingsIndex(userId, workspaceId);
    if (currentIndex.drawings.length >= MAX_DRAWINGS_PER_WORKSPACE) {
      throw new StorageError(
        `Maximum limit of ${MAX_DRAWINGS_PER_WORKSPACE} pages per group reached`,
        400,
      );
    }

    const fileEntries = this.validateAndExtractFiles(input.files);
    const elements = Array.isArray(input.elements) ? input.elements : [];
    const safeAppState = isPlainObject(input.appState) ? input.appState : {};

    const now = new Date().toISOString();
    const drawingId = newId("dwg");
    const fileIds = fileEntries.map(([fileId]) => fileId);

    if (fileEntries.length > 0) {
      await mapWithConcurrency(
        fileEntries,
        S3_FILE_CONCURRENCY,
        async ([fileId, fileData]) => {
          await this.putJson(
            this.fileKey(userId, workspaceId, fileId),
            fileData,
          );
        },
      );
    }

    await this.putJson(
      this.sceneKey(userId, workspaceId, drawingId),
      {
        type: "excalidraw",
        version: 2,
        elements,
        appState: safeAppState,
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
      elementCount: elements.filter((e: any) => e && !e.isDeleted).length,
    };

    await this.mutateJsonWithRetry<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
      (latest) => {
        const list = latest?.drawings ?? [];
        if (list.length >= MAX_DRAWINGS_PER_WORKSPACE) {
          throw new StorageError(
            `Maximum limit of ${MAX_DRAWINGS_PER_WORKSPACE} pages per group reached`,
            400,
          );
        }
        return {
          next: {
            schemaVersion: 1,
            drawings: [meta, ...list.filter((d) => d.id !== drawingId)],
          },
        };
      },
    );
    return meta;
  }

  async getDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
    opts?: { includeFiles?: boolean; skipOwnershipCheck?: boolean },
  ): Promise<{
    meta: DrawingMeta;
    scene: StoredScene;
    files: Record<string, unknown>;
  } | null> {
    const index = opts?.skipOwnershipCheck
      ? await this.ensureDrawingsIndex(userId, workspaceId)
      : await this.listDrawings(userId, workspaceId);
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

    const files: Record<string, unknown> = {};
    if (opts?.includeFiles !== false) {
      const fileIds = new Set<string>();
      for (const fid of scene.fileIds ?? []) {
        const safeFid = sanitizeId(fid);
        if (safeFid) fileIds.add(safeFid);
      }
      for (const el of (scene.elements ?? []) as Array<{
        fileId?: string;
        isDeleted?: boolean;
      }>) {
        if (el && !el.isDeleted && typeof el.fileId === "string") {
          const safeFid = sanitizeId(el.fileId);
          if (safeFid) fileIds.add(safeFid);
        }
      }

      await mapWithConcurrency(
        [...fileIds],
        S3_FILE_CONCURRENCY,
        async (fileId) => {
          const data = await this.getJson<unknown>(
            this.fileKey(userId, workspaceId, fileId),
          );
          if (data) {
            files[fileId] = data;
          }
        },
      );
    }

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
    const existingMeta = index.drawings.find((d) => d.id === drawingId);
    if (!existingMeta) {
      return null;
    }

    const fileEntries = this.validateAndExtractFiles(input.files);
    const elements = Array.isArray(input.elements) ? input.elements : [];

    // Preserve existing appState when caller omits appState (e.g., MCP save)
    let nextAppState: Record<string, unknown>;
    if (isPlainObject(input.appState)) {
      nextAppState = input.appState;
    } else {
      const existingScene = await this.getJson<StoredScene>(
        this.sceneKey(userId, workspaceId, drawingId),
      );
      nextAppState = isPlainObject(existingScene?.appState)
        ? existingScene!.appState!
        : {};
    }

    const now = new Date().toISOString();
    const referencedFileIds = new Set<string>();
    for (const el of elements as Array<{
      fileId?: string;
      isDeleted?: boolean;
    }>) {
      if (el && !el.isDeleted && typeof el.fileId === "string") {
        const safeFid = sanitizeId(el.fileId);
        if (safeFid) referencedFileIds.add(safeFid);
      }
    }

    // Only write files still referenced by non-deleted elements (or explicitly new file map)
    const filesToUpload = fileEntries.filter(([fileId]) => {
      if (referencedFileIds.has(fileId)) return true;
      return elements.some(
        (el: any) => el && el.fileId === fileId && !el.isDeleted,
      );
    });
    for (const [fileId] of filesToUpload) {
      referencedFileIds.add(fileId);
    }

    if (filesToUpload.length > 0) {
      await mapWithConcurrency(
        filesToUpload,
        S3_FILE_CONCURRENCY,
        async ([fileId, fileData]) => {
          await this.putJson(
            this.fileKey(userId, workspaceId, fileId),
            fileData,
          );
        },
      );
    }

    await this.putJson(
      this.sceneKey(userId, workspaceId, drawingId),
      {
        type: "excalidraw",
        version: 2,
        elements,
        appState: nextAppState,
        fileIds: [...referencedFileIds],
        updatedAt: now,
      } satisfies StoredScene,
      "application/vnd.excalidraw+json",
    );

    const nextTitle =
      typeof input.title === "string" && input.title.trim()
        ? input.title.trim().slice(0, 120)
        : existingMeta.title;
    const nextElementCount = elements.filter(
      (e: any) => e && !e.isDeleted,
    ).length;

    let updatedMeta: DrawingMeta = {
      ...existingMeta,
      title: nextTitle,
      updatedAt: now,
      elementCount: nextElementCount,
    };

    await this.mutateJsonWithRetry<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
      (latest) => {
        const list = latest?.drawings ?? [];
        const target = list.find((d) => d.id === drawingId);
        if (!target) {
          return {
            next: { schemaVersion: 1, drawings: list },
            skipWrite: true,
          };
        }
        updatedMeta = {
          ...target,
          title: nextTitle,
          updatedAt: now,
          elementCount: nextElementCount,
        };
        return {
          next: {
            schemaVersion: 1,
            drawings: list.map((d) => (d.id === drawingId ? updatedMeta : d)),
          },
        };
      },
    );

    let savedValidThumbnail = false;
    if (
      typeof input.thumbnailDataUrl === "string" &&
      input.thumbnailDataUrl.length <= 800_100
    ) {
      const m = input.thumbnailDataUrl.match(
        /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/,
      );
      if (m && m[2].length <= 800_000) {
        const decoded = Buffer.from(m[2], "base64");
        if (hasValidImageMagicBytes(m[1], decoded)) {
          await this.putJson(this.previewKey(userId, workspaceId, drawingId), {
            contentType: m[1],
            dataBase64: m[2],
          });
          savedValidThumbnail = true;
        }
      }
    }
    if (!savedValidThumbnail) {
      await this.client
        .send(
          new DeleteObjectCommand({
            Bucket: this.bucket,
            Key: this.previewKey(userId, workspaceId, drawingId),
          }),
          { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
        )
        .catch(() => {});
    }

    if (nextTitle !== existingMeta.title) {
      await this.syncShareMetadataForDrawing(
        userId,
        workspaceId,
        drawingId,
        nextTitle,
      );
    }

    return updatedMeta;
  }

  async getDrawingPreview(
    userId: string,
    workspaceId: string,
    drawingId: string,
  ): Promise<{ contentType: string; body: Buffer } | null> {
    if (!(await this.verifyWorkspaceOwnership(userId, workspaceId))) {
      return null;
    }
    const index = await this.getJson<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
    );
    if (!index || !index.drawings.some((d) => d.id === drawingId)) {
      return null;
    }
    const stored = await this.getJson<{
      contentType?: string;
      dataBase64?: string;
    }>(this.previewKey(userId, workspaceId, drawingId));
    if (
      stored?.contentType &&
      ALLOWED_PREVIEW_MIME.has(stored.contentType) &&
      typeof stored.dataBase64 === "string" &&
      stored.dataBase64.length > 0
    ) {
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
    if (!(await this.verifyWorkspaceOwnership(userId, workspaceId))) {
      return null;
    }
    await this.ensureDrawingsIndex(userId, workspaceId);
    const nextTitle = title.trim().slice(0, 120) || "Untitled";
    const now = new Date().toISOString();
    let updatedMeta: DrawingMeta | null = null;

    await this.mutateJsonWithRetry<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
      (current) => {
        const list = current?.drawings ?? [];
        const target = list.find((d) => d.id === drawingId);
        if (!target) {
          return {
            next: { schemaVersion: 1, drawings: list },
            skipWrite: true,
          };
        }
        updatedMeta = {
          ...target,
          title: nextTitle,
          updatedAt: now,
        };
        return {
          next: {
            schemaVersion: 1,
            drawings: list.map((d) => (d.id === drawingId ? updatedMeta! : d)),
          },
        };
      },
    );

    if (updatedMeta) {
      await this.syncShareMetadataForDrawing(
        userId,
        workspaceId,
        drawingId,
        nextTitle,
      );
    }
    return updatedMeta;
  }

  async deleteDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
    opts?: { skipShareCleanup?: boolean },
  ): Promise<{ ok: true; index: DrawingsIndex } | { ok: false; reason: string }> {
    if (!(await this.verifyWorkspaceOwnership(userId, workspaceId))) {
      return { ok: false, reason: "Group not found" };
    }
    await this.ensureDrawingsIndex(userId, workspaceId);

    const now = new Date().toISOString();
    let found = false;
    let replacementId: string | null = null;

    // Pre-create replacement blank scene if needed before modifying index
    const previewCheck = await this.getJson<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
    );
    const willBeEmpty =
      previewCheck &&
      previewCheck.drawings.length === 1 &&
      previewCheck.drawings[0].id === drawingId;
    if (willBeEmpty) {
      replacementId = newId("dwg");
      await this.putJson(
        this.sceneKey(userId, workspaceId, replacementId),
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
    }

    const nextIndex = await this.mutateJsonWithRetry<DrawingsIndex>(
      this.drawingsIndexKey(userId, workspaceId),
      async (current) => {
        const list = current?.drawings ?? [];
        if (!list.some((d) => d.id === drawingId)) {
          return { next: { schemaVersion: 1, drawings: list }, skipWrite: true };
        }
        found = true;
        const remaining = list.filter((d) => d.id !== drawingId);
        if (remaining.length === 0) {
          if (!replacementId) {
            replacementId = newId("dwg");
            await this.putJson(
              this.sceneKey(userId, workspaceId, replacementId),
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
          }
          remaining.push({
            id: replacementId,
            title: "Untitled",
            createdAt: now,
            updatedAt: now,
            elementCount: 0,
          });
        }
        return {
          next: {
            schemaVersion: 1,
            drawings: remaining,
          },
        };
      },
    );

    if (!found) {
      return { ok: false, reason: "Drawing not found" };
    }

    await this.deletePrefix(
      `${this.workspacePrefix(userId, workspaceId)}/drawings/${drawingId}/`,
    );

    if (!opts?.skipShareCleanup) {
      await this.revokeSharesForTarget(userId, workspaceId, drawingId);
    }

    return { ok: true, index: nextIndex };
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
      return { ok: false, reason: "Source and target groups are the same" };
    }
    const wsIndex = await this.ensureWorkspaces(userId);
    const sourceWs = wsIndex.workspaces.find((w) => w.id === sourceWorkspaceId);
    const targetWs = wsIndex.workspaces.find((w) => w.id === targetWorkspaceId);
    if (!sourceWs || !targetWs) {
      return { ok: false, reason: "Source or target group not found" };
    }

    const sourceData = await this.getDrawing(userId, sourceWorkspaceId, drawingId, {
      skipOwnershipCheck: true,
    });
    if (!sourceData) {
      return { ok: false, reason: "Drawing not found" };
    }
    const targetIndex = await this.ensureDrawingsIndex(userId, targetWorkspaceId);
    if (targetIndex.drawings.length >= MAX_DRAWINGS_PER_WORKSPACE) {
      return {
        ok: false,
        reason: `Maximum limit of ${MAX_DRAWINGS_PER_WORKSPACE} pages reached in target group`,
      };
    }

    const destDrawingId = targetIndex.drawings.some((d) => d.id === drawingId)
      ? newId("dwg")
      : drawingId;

    const validFileEntries = Object.entries(sourceData.files).filter(([fid]) =>
      Boolean(sanitizeId(fid)),
    );
    await mapWithConcurrency(
      validFileEntries,
      S3_FILE_CONCURRENCY,
      async ([fileId, fileData]) => {
        try {
          await this.putJson(
            this.fileKey(userId, targetWorkspaceId, fileId),
            fileData,
            "application/json",
            { ifNoneMatch: "*" },
          );
        } catch (err) {
          if (!isPreconditionError(err)) {
            throw err;
          }
        }
      },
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
    if (
      preview?.contentType &&
      ALLOWED_PREVIEW_MIME.has(preview.contentType) &&
      preview.dataBase64
    ) {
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

    const nextTargetIndex = await this.mutateJsonWithRetry<DrawingsIndex>(
      this.drawingsIndexKey(userId, targetWorkspaceId),
      (latest) => {
        const list = latest?.drawings ?? [];
        return {
          next: {
            schemaVersion: 1,
            drawings: [movedMeta, ...list.filter((d) => d.id !== destDrawingId)],
          },
        };
      },
    );

    const delRes = await this.deleteDrawing(userId, sourceWorkspaceId, drawingId, {
      skipShareCleanup: true,
    });
    if (!delRes.ok) {
      return { ok: false, reason: delRes.reason };
    }

    // Re-read canonical shares individually so concurrently revoked/edited shares are not overwritten
    const shares = await this.listShares(userId);
    const updatedSharesMap = new Map<string, ShareRecord>();
    for (const s of shares) {
      if (
        s.scope === "drawing" &&
        s.workspaceId === sourceWorkspaceId &&
        s.drawingId === drawingId
      ) {
        const canonical = await this.getShare(s.id);
        if (!canonical || canonical.ownerUserId !== userId) continue;
        const patched: ShareRecord = {
          ...canonical,
          workspaceId: targetWorkspaceId,
          workspaceName: targetWs.name,
          drawingId: destDrawingId,
          updatedAt: now,
        };
        await this.putJson(this.shareRecordKey(patched.id), patched);
        updatedSharesMap.set(patched.id, patched);
      }
    }
    if (updatedSharesMap.size > 0) {
      await this.mutateJsonWithRetry<SharesIndex>(
        this.sharesIndexKey(userId),
        (current) => ({
          next: {
            schemaVersion: 1,
            shares: (current?.shares ?? []).map(
              (item) => updatedSharesMap.get(item.id) ?? item,
            ),
          },
        }),
      );
    }

    return {
      ok: true,
      drawing: movedMeta,
      sourceWorkspaceId,
      targetWorkspaceId,
      sourceDrawings: delRes.index.drawings,
      targetDrawings: nextTargetIndex.drawings,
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
      return { ok: false, reason: "Target group not found" };
    }
    const sameWorkspace = destWsId === sourceWorkspaceId;
    const sourceData = await this.getDrawing(userId, sourceWorkspaceId, drawingId, {
      includeFiles: !sameWorkspace,
    });
    if (!sourceData) {
      return { ok: false, reason: "Drawing not found" };
    }
    const title =
      (opts?.title ?? "").trim().slice(0, 120) ||
      `${sourceData.meta.title} (Copy)`.slice(0, 120);

    const preview = await this.getJson<{
      contentType?: string;
      dataBase64?: string;
    }>(this.previewKey(userId, sourceWorkspaceId, drawingId));

    const created = await this.createDrawing(userId, destWsId, {
      title,
      elements: sourceData.scene.elements,
      appState: sourceData.scene.appState,
      files: sameWorkspace
        ? undefined
        : (sourceData.files as Record<string, unknown>),
    });
    if (!created) {
      return { ok: false, reason: "Failed to duplicate drawing" };
    }

    if (
      preview?.contentType &&
      ALLOWED_PREVIEW_MIME.has(preview.contentType) &&
      preview.dataBase64
    ) {
      await this.putJson(this.previewKey(userId, destWsId, created.id), preview);
    }

    return { ok: true, workspaceId: destWsId, drawing: created };
  }

  async searchDrawings(
    userId: string,
    query: string,
    opts?: { workspaceId?: string; limit?: number },
  ): Promise<
    Array<{
      workspaceId: string;
      workspaceName: string;
      drawing: DrawingMeta;
      matchSource: "title" | "content";
    }>
  > {
    const q = query.trim().toLowerCase();
    const limit = Math.max(1, Math.min(50, opts?.limit ?? 20));
    const wsIndex = await this.ensureWorkspaces(userId);
    const targetWorkspaces = opts?.workspaceId
      ? wsIndex.workspaces.filter((w) => w.id === opts.workspaceId)
      : wsIndex.workspaces;

    const results: Array<{
      workspaceId: string;
      workspaceName: string;
      drawing: DrawingMeta;
      matchSource: "title" | "content";
    }> = [];

    for (const ws of targetWorkspaces) {
      const idx = await this.ensureDrawingsIndex(userId, ws.id);
      for (const dwg of idx.drawings) {
        if (!q || dwg.title.toLowerCase().includes(q)) {
          results.push({
            workspaceId: ws.id,
            workspaceName: ws.name,
            drawing: dwg,
            matchSource: "title",
          });
          if (results.length >= limit) return results;
        }
      }
    }

    if (!q) return results;

    // Fallback scan inside scenes for text matches if slots remain
    const already = new Set(results.map((r) => `${r.workspaceId}:${r.drawing.id}`));
    for (const ws of targetWorkspaces) {
      const idx = await this.ensureDrawingsIndex(userId, ws.id);
      for (const dwg of idx.drawings.slice(0, 50)) {
        if (already.has(`${ws.id}:${dwg.id}`)) continue;
        const scene = await this.getJson<StoredScene>(
          this.sceneKey(userId, ws.id, dwg.id),
        );
        const hasText = (scene?.elements ?? []).some((el: any) => {
          if (!el || el.isDeleted) return false;
          if (typeof el.text === "string" && el.text.toLowerCase().includes(q)) {
            return true;
          }
          if (
            isPlainObject(el.label) &&
            typeof el.label.text === "string" &&
            el.label.text.toLowerCase().includes(q)
          ) {
            return true;
          }
          return false;
        });
        if (hasText) {
          results.push({
            workspaceId: ws.id,
            workspaceName: ws.name,
            drawing: dwg,
            matchSource: "content",
          });
          if (results.length >= limit) return results;
        }
      }
    }

    return results;
  }

  private toPublicMcpKeyMeta(k: StoredMcpKeyMeta): McpKeyMeta {
    return {
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      workspaceId: k.workspaceId,
      createdAt: k.createdAt,
      ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}),
    };
  }

  async listMcpKeys(userId: string): Promise<McpKeyMeta[]> {
    const index = await this.getJson<McpKeysIndex>(this.mcpKeysIndexKey(userId));
    return (index?.keys ?? []).map((k) => this.toPublicMcpKeyMeta(k));
  }

  async createMcpKey(
    userId: string,
    name: string,
    workspaceId: string | null = null,
  ): Promise<{ meta: McpKeyMeta; rawToken: string }> {
    let scopedWorkspaceId: string | null = null;
    if (typeof workspaceId === "string" && workspaceId.trim()) {
      const safeWs = sanitizeId(workspaceId);
      if (!safeWs) {
        throw new StorageError("Invalid group/workspace ID", 400);
      }
      if (!(await this.verifyWorkspaceOwnership(userId, safeWs))) {
        throw new StorageError("Group/workspace not found", 404);
      }
      scopedWorkspaceId = safeWs;
    }

    const rawToken = generateMcpToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date().toISOString();
    const storedMeta: StoredMcpKeyMeta = {
      id: newId("mcp"),
      name: name.trim().slice(0, 80) || "My MCP Server",
      prefix: `${rawToken.slice(0, 12)}...${rawToken.slice(-4)}`,
      workspaceId: scopedWorkspaceId,
      createdAt: now,
      tokenHash,
    };

    await this.mutateJsonWithRetry<McpKeysIndex>(
      this.mcpKeysIndexKey(userId),
      (current) => {
        const keys = current?.keys ?? [];
        if (keys.length >= MAX_MCP_KEYS) {
          throw new StorageError(
            `Maximum limit of ${MAX_MCP_KEYS} MCP keys reached`,
            400,
          );
        }
        return {
          next: {
            schemaVersion: 1,
            keys: [storedMeta, ...keys],
          },
        };
      },
    );

    await this.putJson(this.mcpTokenLookupKey(tokenHash), {
      userId,
      keyId: storedMeta.id,
      name: storedMeta.name,
      workspaceId: scopedWorkspaceId,
      createdAt: now,
    } satisfies McpTokenRecord);

    return { meta: this.toPublicMcpKeyMeta(storedMeta), rawToken };
  }

  async revokeMcpKey(userId: string, keyId: string): Promise<McpKeyMeta[]> {
    let removedKey: StoredMcpKeyMeta | null = null;

    const index = await this.mutateJsonWithRetry<McpKeysIndex>(
      this.mcpKeysIndexKey(userId),
      (current) => {
        const list = current?.keys ?? [];
        const target = list.find((k) => k.id === keyId);
        if (!target) {
          return { next: { schemaVersion: 1, keys: list }, skipWrite: true };
        }
        removedKey = target;
        return {
          next: {
            schemaVersion: 1,
            keys: list.filter((k) => k.id !== keyId),
          },
        };
      },
    );

    if (!removedKey) {
      return index.keys.map((k) => this.toPublicMcpKeyMeta(k));
    }

    const foundTarget = removedKey as StoredMcpKeyMeta;
    if (foundTarget.tokenHash) {
      await this.client
        .send(
          new DeleteObjectCommand({
            Bucket: this.bucket,
            Key: this.mcpTokenLookupKey(foundTarget.tokenHash),
          }),
          { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
        )
        .catch(() => {});
    } else {
      // Legacy fallback when revoking a key created prior to tokenHash storage
      let continuationToken: string | undefined;
      const prefix = this.k("mcp-tokens/");
      outer: do {
        const list = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
          { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
        );
        for (const obj of list.Contents ?? []) {
          if (!obj.Key) continue;
          const rec = await this.getJson<McpTokenRecord>(obj.Key);
          if (rec && rec.userId === userId && rec.keyId === keyId) {
            await this.client.send(
              new DeleteObjectCommand({ Bucket: this.bucket, Key: obj.Key }),
              { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
            );
            break outer;
          }
        }
        continuationToken = list.IsTruncated
          ? list.NextContinuationToken
          : undefined;
      } while (continuationToken);
    }

    return index.keys.map((k) => this.toPublicMcpKeyMeta(k));
  }

  private async revokeMcpKeysForWorkspace(
    userId: string,
    workspaceId: string,
  ): Promise<void> {
    const keys = await this.listMcpKeys(userId);
    for (const k of keys) {
      if (k.workspaceId === workspaceId) {
        await this.revokeMcpKey(userId, k.id).catch(() => {});
      }
    }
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
    const matched = keys.find((k) => k.id === rec.keyId);
    if (!matched) {
      return null;
    }

    // Best-effort throttled lastUsedAt tracking (at most once per 5 minutes)
    const lastMs = matched.lastUsedAt ? Date.parse(matched.lastUsedAt) : 0;
    if (!lastMs || Date.now() - lastMs > 5 * 60_000) {
      void this.mutateJsonWithRetry<McpKeysIndex>(
        this.mcpKeysIndexKey(rec.userId),
        (current) => ({
          next: {
            schemaVersion: 1,
            keys: (current?.keys ?? []).map((item) =>
              item.id === rec.keyId
                ? { ...item, lastUsedAt: new Date().toISOString() }
                : item,
            ),
          },
        }),
      ).catch(() => {});
    }

    return rec;
  }

  async saveMcpCheckpoint(
    userId: string,
    checkpointId: string,
    data: { elements: unknown[]; workspaceId?: string | null },
  ): Promise<boolean> {
    const safeId = sanitizeId(checkpointId);
    if (!safeId) return false;
    await this.putJson(this.mcpCheckpointKey(userId, safeId), {
      elements: data.elements,
      workspaceId: data.workspaceId ?? null,
      updatedAt: new Date().toISOString(),
    } satisfies McpCheckpointRecord);
    return true;
  }

  async loadMcpCheckpoint(
    userId: string,
    checkpointId: string,
    opts?: { boundWorkspaceId?: string | null },
  ): Promise<McpCheckpointRecord | null> {
    const safeId = sanitizeId(checkpointId);
    if (!safeId) return null;
    const rec = await this.getJson<McpCheckpointRecord>(
      this.mcpCheckpointKey(userId, safeId),
    );
    if (!rec || !Array.isArray(rec.elements)) {
      return null;
    }
    if (
      opts?.boundWorkspaceId &&
      rec.workspaceId &&
      rec.workspaceId !== opts.boundWorkspaceId
    ) {
      throw new StorageError(
        `Checkpoint "${safeId}" belongs to another group`,
        403,
      );
    }
    return rec;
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
      { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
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

    const allowedEmails =
      input.visibility === "restricted"
        ? normalizeAllowedEmails(input.allowedEmails)
        : [];
    if (input.visibility === "restricted" && allowedEmails.length === 0) {
      throw new StorageError(
        "At least one valid allowed email is required for restricted sharing",
        400,
      );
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
      allowedEmails,
      createdAt: now,
      updatedAt: now,
    };

    await this.putJson(this.shareRecordKey(record.id), record);
    try {
      await this.mutateJsonWithRetry<SharesIndex>(
        this.sharesIndexKey(owner.id),
        (current) => {
          const list = current?.shares ?? [];
          if (list.length >= MAX_SHARES) {
            throw new StorageError(
              `Maximum limit of ${MAX_SHARES} share links reached`,
              400,
            );
          }
          return {
            next: {
              schemaVersion: 1,
              shares: [record, ...list],
            },
          };
        },
      );
    } catch (err) {
      await this.client
        .send(
          new DeleteObjectCommand({
            Bucket: this.bucket,
            Key: this.shareRecordKey(record.id),
          }),
          { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
        )
        .catch(() => {});
      throw err;
    }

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

    let updatedRecord: ShareRecord | null = null;
    await this.mutateJsonWithRetry<ShareRecord>(
      this.shareRecordKey(safeId),
      async (existing) => {
        if (!existing || existing.ownerUserId !== userId) {
          return { next: existing as ShareRecord, skipWrite: true };
        }
        const next: ShareRecord = { ...existing };
        const nextScope: ShareScope = patch.scope ?? existing.scope;
        if (nextScope === "workspace") {
          next.scope = "workspace";
          next.drawingId = null;
          next.drawingTitle = null;
        } else {
          const safeDwgId = patch.drawingId
            ? sanitizeId(patch.drawingId)
            : existing.drawingId;
          if (!safeDwgId) {
            throw new StorageError("Invalid or missing drawingId", 400);
          }
          const drawingsIndex = await this.listDrawings(
            userId,
            existing.workspaceId,
          );
          const dwg = drawingsIndex?.drawings.find((d) => d.id === safeDwgId);
          if (!dwg) {
            throw new StorageError("Target drawing not found", 404);
          }
          next.scope = "drawing";
          next.drawingId = dwg.id;
          next.drawingTitle = dwg.title;
        }

        if (patch.visibility === "public" || patch.visibility === "restricted") {
          next.visibility = patch.visibility;
        }
        if (patch.permission === "view" || patch.permission === "edit") {
          next.permission = patch.permission;
        }
        if (next.visibility === "restricted") {
          if (patch.allowedEmails !== undefined) {
            next.allowedEmails = normalizeAllowedEmails(patch.allowedEmails);
          }
          if (next.allowedEmails.length === 0) {
            throw new StorageError(
              "At least one valid allowed email is required for restricted sharing",
              400,
            );
          }
        } else {
          next.allowedEmails = [];
        }
        next.updatedAt = new Date().toISOString();
        updatedRecord = next;
        return { next };
      },
    );

    const finalRecord = updatedRecord as ShareRecord | null;
    if (!finalRecord) {
      return null;
    }
    await this.mutateJsonWithRetry<SharesIndex>(
      this.sharesIndexKey(userId),
      (current) => ({
        next: {
          schemaVersion: 1,
          shares: (current?.shares ?? []).map((s) =>
            s.id === finalRecord.id ? finalRecord : s,
          ),
        },
      }),
    );

    return finalRecord;
  }

  async deleteShare(
    userId: string,
    shareId: string,
  ): Promise<{ deleted: boolean; shares: ShareRecord[] }> {
    const safeId = sanitizeId(shareId);
    if (!safeId) {
      return { deleted: false, shares: await this.listShares(userId) };
    }
    const target = await this.getJson<ShareRecord>(this.shareRecordKey(safeId));
    if (!target || target.ownerUserId !== userId) {
      return { deleted: false, shares: await this.listShares(userId) };
    }

    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: this.shareRecordKey(safeId),
        }),
        { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
      );
    } catch (err: any) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }

    const nextIndex = await this.mutateJsonWithRetry<SharesIndex>(
      this.sharesIndexKey(userId),
      (current) => ({
        next: {
          schemaVersion: 1,
          shares: (current?.shares ?? []).filter((s) => s.id !== safeId),
        },
      }),
    );
    return { deleted: true, shares: nextIndex.shares };
  }

  private async syncShareMetadataForWorkspace(
    userId: string,
    workspaceId: string,
    workspaceName: string,
  ): Promise<void> {
    const list = await this.listShares(userId);
    const affected = list.filter((s) => s.workspaceId === workspaceId);
    if (affected.length === 0) return;

    const updatedMap = new Map<string, ShareRecord>();
    for (const s of affected) {
      const canonical = await this.getShare(s.id);
      if (!canonical || canonical.ownerUserId !== userId) continue;
      const next: ShareRecord = { ...canonical, workspaceName };
      await this.putJson(this.shareRecordKey(s.id), next);
      updatedMap.set(s.id, next);
    }
    if (updatedMap.size > 0) {
      await this.mutateJsonWithRetry<SharesIndex>(
        this.sharesIndexKey(userId),
        (current) => ({
          next: {
            schemaVersion: 1,
            shares: (current?.shares ?? []).map(
              (item) => updatedMap.get(item.id) ?? item,
            ),
          },
        }),
      );
    }
  }

  private async syncShareMetadataForDrawing(
    userId: string,
    workspaceId: string,
    drawingId: string,
    drawingTitle: string,
  ): Promise<void> {
    const list = await this.listShares(userId);
    const affected = list.filter(
      (s) =>
        s.scope === "drawing" &&
        s.workspaceId === workspaceId &&
        s.drawingId === drawingId,
    );
    if (affected.length === 0) return;

    const updatedMap = new Map<string, ShareRecord>();
    for (const s of affected) {
      const canonical = await this.getShare(s.id);
      if (!canonical || canonical.ownerUserId !== userId) continue;
      const next: ShareRecord = { ...canonical, drawingTitle };
      await this.putJson(this.shareRecordKey(s.id), next);
      updatedMap.set(s.id, next);
    }
    if (updatedMap.size > 0) {
      await this.mutateJsonWithRetry<SharesIndex>(
        this.sharesIndexKey(userId),
        (current) => ({
          next: {
            schemaVersion: 1,
            shares: (current?.shares ?? []).map(
              (item) => updatedMap.get(item.id) ?? item,
            ),
          },
        }),
      );
    }
  }

  private async revokeSharesForTarget(
    userId: string,
    workspaceId: string,
    drawingId?: string,
  ): Promise<void> {
    const list = await this.listShares(userId);
    const targets = list.filter((s) =>
      drawingId
        ? s.scope === "drawing" &&
          s.workspaceId === workspaceId &&
          s.drawingId === drawingId
        : s.workspaceId === workspaceId,
    );
    for (const target of targets) {
      await this.deleteShare(userId, target.id).catch(() => {});
    }
  }
}
