import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { sanitizeId } from "./auth.js";
import type {
  SharePermission,
  ShareScope,
  ShareVisibility,
  WorkspaceStorage,
} from "./s3.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_DIR = path.resolve(__dirname, "..");

const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const CONTROL_TYPES = new Set(["cameraUpdate", "restoreCheckpoint", "delete"]);

let cachedAppHtmlPromise: Promise<string> | null = null;
function loadMcpAppHtml(): Promise<string> {
  if (!cachedAppHtmlPromise) {
    const htmlPath = path.join(SERVER_DIR, "assets", "mcp-app.html");
    cachedAppHtmlPromise = fs.readFile(htmlPath, "utf-8").catch((err) => {
      cachedAppHtmlPromise = null;
      throw err;
    });
  }
  return cachedAppHtmlPromise;
}

const RECALL_CHEAT_SHEET = `
Excalidraw Cloud Groups (workspaces) & Element Format Guide:

1. Groups & Pages:
   - UI calls a container a "Group" (parameter: workspaceId). Tools: list_workspaces, create_workspace, rename_workspace, switch_workspace, delete_workspace.
   - Drawings/pages inside a group: search_drawings, list_drawings, get_drawing, get_drawing_preview, save_drawing, patch_drawing, rename_drawing, duplicate_drawing, move_drawing, delete_drawing.
   - Live interactive widget tools: create_view, open_drawing_view, save_from_checkpoint.

2. Required Element Fields & Shorthand Support:
   - Required: type, id (unique string), x, y, width, height (except points-based arrow/line/freedraw).
   - Color & style: strokeColor, backgroundColor, fillStyle ("solid"|"hachure"|"cross-hatch"), strokeWidth (1|2|4), strokeStyle ("solid"|"dashed"|"dotted"), roughness (0|1|2), opacity (0..100), roundness ({ type: 3 } for rounded corners).
   - Labeled shapes (automatically expanded into bound text on save):
     { "type": "rectangle", "id": "api", "x": 100, "y": 100, "width": 200, "height": 80, "roundness": { "type": 3 }, "backgroundColor": "#a5d8ff", "fillStyle": "solid", "label": { "text": "API Gateway", "fontSize": 18 } }
   - Ellipse & Diamond: use width >= 120, height >= 70; avoid tiny boxes so text fits comfortably.
   - Standalone text (must have explicit fontSize >= 16):
     { "type": "text", "id": "t1", "x": 100, "y": 40, "text": "System Architecture", "fontSize": 24, "strokeColor": "#1e1e1e" }
   - Bound Arrows (points start at [0,0], end at [dx,dy]):
     { "type": "arrow", "id": "a1", "x": 300, "y": 140, "width": 160, "height": 0, "points": [[0,0],[160,0]], "endArrowhead": "arrow", "start": { "id": "api" }, "end": { "id": "db" } }

3. Camera Sizing & Layout Rules (for create_view):
   - Emit a 4:3 cameraUpdate FIRST so the viewport fits cleanly:
     S: 400x300, M: 800x600 (preferred default), L: 1200x900, XL: 1600x1200.
     Example: { "type": "cameraUpdate", "width": 800, "height": 600, "x": 0, "y": 0 }
   - Leave >= 40px spacing between boxes and align rows/columns cleanly on a 20px grid.
   - Stream order in create_view: cameraUpdate -> background frames -> nodes/boxes -> connecting arrows -> annotations.
   - Checkpoints: start with [{"type":"restoreCheckpoint","id":"<checkpointId>"}, ...], and {"type":"delete","ids":"id1,id2"} to remove elements.
`;

function jsonResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errResult(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function randomInt32(): number {
  return crypto.randomInt(1, 2_147_483_647);
}

function filterSceneControlElements(arr: unknown[]): Record<string, unknown>[] {
  return arr.filter(
    (el): el is Record<string, unknown> =>
      isPlainObj(el) &&
      typeof el.type === "string" &&
      !CONTROL_TYPES.has(el.type),
  );
}

function estimateTextDimensions(
  text: string,
  fontSize: number,
  lineHeight = 1.25,
): { width: number; height: number } {
  const lines = text.split("\n");
  const maxChars = lines.reduce((m, l) => Math.max(m, l.length), 1);
  const width = Math.max(24, Math.ceil(maxChars * fontSize * 0.62 + 8));
  const height = Math.max(
    Math.ceil(fontSize * lineHeight),
    Math.ceil(lines.length * fontSize * lineHeight + 4),
  );
  return { width, height };
}

function parseDeleteIds(el: Record<string, unknown>): string[] {
  const raw = el.ids ?? el.id;
  if (Array.isArray(raw)) {
    return raw
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Expands skeleton elements (`label` on shapes, `start`/`end` on arrows,
 * dimensionless `text` elements, missing Excalidraw boilerplate fields) into
 * full Excalidraw scene elements so labels and bindings render reliably when
 * opened by Excalidraw Cloud's `restoreElements`.
 */
function normalizeExcalidrawElements(
  rawElements: unknown[],
): Record<string, unknown>[] {
  const now = Date.now();
  const baseElements = filterSceneControlElements(rawElements).map((el) => ({
    ...el,
  }));

  // Ensure every element has an id first
  for (const el of baseElements) {
    if (typeof el.id !== "string" || !el.id.trim()) {
      el.id = `el_${crypto.randomBytes(6).toString("hex")}`;
    }
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const el of baseElements) {
    byId.set(el.id as string, el);
  }

  // Track bound text elements already attached to containers
  const containersWithBoundText = new Set<string>();
  for (const el of baseElements) {
    if (
      el.type === "text" &&
      typeof el.containerId === "string" &&
      el.containerId
    ) {
      containersWithBoundText.add(el.containerId);
    }
  }

  const addBoundRef = (
    targetId: string,
    ref: { id: string; type: string },
  ) => {
    const target = byId.get(targetId);
    if (!target) return;
    const existing = Array.isArray(target.boundElements)
      ? ([...target.boundElements] as Array<{ id?: string; type?: string }>)
      : [];
    if (!existing.some((b) => b && b.id === ref.id)) {
      existing.push(ref);
      target.boundElements = existing;
    }
  };

  const out: Record<string, unknown>[] = [];

  for (const rawEl of baseElements) {
    const el = rawEl;
    const id = el.id as string;
    const type = el.type as string;
    const x = Number.isFinite(el.x) ? Number(el.x) : 0;
    const y = Number.isFinite(el.y) ? Number(el.y) : 0;
    const rawLabel = isPlainObj(el.label) ? el.label : null;
    if ("label" in el) {
      delete el.label;
    }

    const commonDefaults: Record<string, unknown> = {
      id,
      type,
      x,
      y,
      angle: Number.isFinite(el.angle) ? Number(el.angle) : 0,
      strokeColor:
        typeof el.strokeColor === "string" && el.strokeColor
          ? el.strokeColor
          : "#1e1e1e",
      backgroundColor:
        typeof el.backgroundColor === "string" && el.backgroundColor
          ? el.backgroundColor
          : "transparent",
      fillStyle:
        typeof el.fillStyle === "string" && el.fillStyle
          ? el.fillStyle
          : "solid",
      strokeWidth: Number.isFinite(el.strokeWidth)
        ? Number(el.strokeWidth)
        : 2,
      strokeStyle:
        typeof el.strokeStyle === "string" && el.strokeStyle
          ? el.strokeStyle
          : "solid",
      roughness: Number.isFinite(el.roughness) ? Number(el.roughness) : 1,
      opacity: Number.isFinite(el.opacity) ? Number(el.opacity) : 100,
      groupIds: Array.isArray(el.groupIds) ? el.groupIds : [],
      frameId: typeof el.frameId === "string" ? el.frameId : null,
      roundness: el.roundness ?? null,
      seed: Number.isInteger(el.seed) ? el.seed : randomInt32(),
      version: Number.isInteger(el.version) ? Number(el.version) : 1,
      versionNonce: Number.isInteger(el.versionNonce)
        ? el.versionNonce
        : randomInt32(),
      isDeleted: Boolean(el.isDeleted),
      updated: Number.isFinite(el.updated) ? Number(el.updated) : now,
      link: typeof el.link === "string" ? el.link : null,
      locked: Boolean(el.locked),
    };

    Object.assign(el, commonDefaults);

    if (type === "text") {
      const textStr = typeof el.text === "string" ? el.text : "";
      const fontSize = Number.isFinite(el.fontSize) ? Number(el.fontSize) : 18;
      const lineHeight = Number.isFinite(el.lineHeight)
        ? Number(el.lineHeight)
        : 1.25;
      const dims = estimateTextDimensions(textStr, fontSize, lineHeight);
      el.text = textStr;
      el.originalText =
        typeof el.originalText === "string" ? el.originalText : textStr;
      el.fontSize = fontSize;
      el.fontFamily = Number.isFinite(el.fontFamily) ? Number(el.fontFamily) : 5;
      el.textAlign =
        typeof el.textAlign === "string" ? el.textAlign : "left";
      el.verticalAlign =
        typeof el.verticalAlign === "string" ? el.verticalAlign : "top";
      el.containerId =
        typeof el.containerId === "string" ? el.containerId : null;
      el.lineHeight = lineHeight;
      el.autoResize = el.autoResize ?? true;
      el.width =
        Number.isFinite(el.width) && Number(el.width) > 0
          ? Number(el.width)
          : dims.width;
      el.height =
        Number.isFinite(el.height) && Number(el.height) > 0
          ? Number(el.height)
          : dims.height;
      out.push(el);
      continue;
    }

    if (type === "arrow" || type === "line" || type === "freedraw") {
      const points =
        Array.isArray(el.points) && el.points.length > 0
          ? el.points
          : [[0, 0], [Number(el.width) || 120, Number(el.height) || 0]];
      el.points = points;
      if (!Number.isFinite(el.width) || !Number.isFinite(el.height)) {
        let maxDx = 0;
        let maxDy = 0;
        for (const p of points as unknown[]) {
          if (Array.isArray(p) && p.length >= 2) {
            maxDx = Math.max(maxDx, Math.abs(Number(p[0]) || 0));
            maxDy = Math.max(maxDy, Math.abs(Number(p[1]) || 0));
          }
        }
        el.width = Number.isFinite(el.width) ? Number(el.width) : maxDx;
        el.height = Number.isFinite(el.height) ? Number(el.height) : maxDy;
      }

      if (type === "arrow") {
        if (el.endArrowhead === undefined) el.endArrowhead = "arrow";
        if (el.startArrowhead === undefined) el.startArrowhead = null;

        if (isPlainObj(el.start) && typeof el.start.id === "string") {
          const targetId = el.start.id;
          if (byId.has(targetId)) {
            el.startBinding = {
              elementId: targetId,
              focus: 0,
              gap: 4,
              fixedPoint: Array.isArray(el.start.fixedPoint)
                ? el.start.fixedPoint
                : null,
            };
            addBoundRef(targetId, { id, type: "arrow" });
          }
          delete el.start;
        }
        if (isPlainObj(el.end) && typeof el.end.id === "string") {
          const targetId = el.end.id;
          if (byId.has(targetId)) {
            el.endBinding = {
              elementId: targetId,
              focus: 0,
              gap: 4,
              fixedPoint: Array.isArray(el.end.fixedPoint)
                ? el.end.fixedPoint
                : null,
            };
            addBoundRef(targetId, { id, type: "arrow" });
          }
          delete el.end;
        }
      }
      out.push(el);
      continue;
    }

    // Shapes (`rectangle`, `diamond`, `ellipse`, `frame`, etc.)
    const width = Number.isFinite(el.width) ? Number(el.width) : 160;
    const height = Number.isFinite(el.height) ? Number(el.height) : 80;
    el.width = width;
    el.height = height;
    out.push(el);

    if (
      rawLabel &&
      typeof rawLabel.text === "string" &&
      rawLabel.text.trim() &&
      !containersWithBoundText.has(id)
    ) {
      const labelText = rawLabel.text;
      const fontSize = Number.isFinite(rawLabel.fontSize)
        ? Number(rawLabel.fontSize)
        : 18;
      const lineHeight = Number.isFinite(rawLabel.lineHeight)
        ? Number(rawLabel.lineHeight)
        : 1.25;
      const dims = estimateTextDimensions(labelText, fontSize, lineHeight);
      const maxInsideW = Math.max(24, Math.abs(width) - 16);
      const textWidth = Math.min(dims.width, maxInsideW);
      const textHeight = dims.height;
      const textId = `${id}__label_${crypto.randomBytes(3).toString("hex")}`;

      addBoundRef(id, { id: textId, type: "text" });
      containersWithBoundText.add(id);

      out.push({
        id: textId,
        type: "text",
        x: x + (Math.abs(width) - textWidth) / 2,
        y: y + (Math.abs(height) - textHeight) / 2,
        width: textWidth,
        height: textHeight,
        angle: 0,
        text: labelText,
        originalText: labelText,
        fontSize,
        fontFamily: Number.isFinite(rawLabel.fontFamily)
          ? Number(rawLabel.fontFamily)
          : 5,
        textAlign:
          typeof rawLabel.textAlign === "string"
            ? rawLabel.textAlign
            : "center",
        verticalAlign:
          typeof rawLabel.verticalAlign === "string"
            ? rawLabel.verticalAlign
            : "middle",
        containerId: id,
        lineHeight,
        autoResize: true,
        strokeColor:
          typeof rawLabel.strokeColor === "string"
            ? rawLabel.strokeColor
            : el.strokeColor,
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 0,
        opacity: el.opacity,
        groupIds: [],
        frameId: el.frameId ?? null,
        roundness: null,
        boundElements: null,
        seed: randomInt32(),
        version: 1,
        versionNonce: randomInt32(),
        isDeleted: false,
        updated: now,
        link: null,
        locked: false,
      });
    }
  }

  return out;
}

export function createUserMcpServer(
  storage: WorkspaceStorage,
  userId: string,
  boundWorkspaceId: string | null,
  publicUrl = "",
): McpServer {
  const server = new McpServer({
    name: "Excalidraw Cloud",
    version: "1.2.0",
  });

  const resourceUri = "ui://excalidraw/mcp-app.html";
  const cleanBaseUrl = publicUrl.replace(/\/+$/, "");

  const formatAppUrl = (workspaceId: string, drawingId?: string) => {
    const qs = drawingId
      ? `?workspace=${encodeURIComponent(workspaceId)}&drawing=${encodeURIComponent(drawingId)}`
      : `?workspace=${encodeURIComponent(workspaceId)}`;
    return cleanBaseUrl ? `${cleanBaseUrl}/${qs}` : `/${qs}`;
  };

  const formatShareUrl = (shareId: string) =>
    cleanBaseUrl
      ? `${cleanBaseUrl}/?share=${encodeURIComponent(shareId)}`
      : `/?share=${encodeURIComponent(shareId)}`;

  const resolveTargetWorkspace = async (
    requestedWsId?: string,
  ): Promise<{ ok: true; workspaceId: string } | { ok: false; error: string }> => {
    if (boundWorkspaceId) {
      if (requestedWsId && sanitizeId(requestedWsId) !== boundWorkspaceId) {
        return {
          ok: false,
          error: `This MCP token is scoped strictly to group "${boundWorkspaceId}".`,
        };
      }
      return { ok: true, workspaceId: boundWorkspaceId };
    }
    if (requestedWsId) {
      const safe = sanitizeId(requestedWsId);
      if (!safe) return { ok: false, error: "Invalid group/workspaceId" };
      return { ok: true, workspaceId: safe };
    }
    const index = await storage.ensureWorkspaces(userId);
    const active = index.activeWorkspaceId || index.workspaces[0]?.id;
    if (!active) {
      return { ok: false, error: "No group found for user" };
    }
    return { ok: true, workspaceId: active };
  };

  // ===========================================================================
  // Interactive Diagram UI tools
  // ===========================================================================
  server.registerTool(
    "read_me",
    {
      description:
        "Returns the Excalidraw Cloud Group & Element format cheat sheet (required fields, labeled shapes, bindings, 4:3 camera sizing, and checkpoints). Call this first before creating diagrams.",
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => ({
      content: [{ type: "text", text: RECALL_CHEAT_SHEET }],
    }),
  );

  registerAppTool(
    server,
    "create_view",
    {
      description:
        "Render an animated Excalidraw diagram inline inside the chat using an Excalidraw elements JSON array string, creating a saved checkpointId. Call read_me first.",
      inputSchema: z.object({
        elements: z
          .string()
          .describe(
            "JSON array string of Excalidraw elements. Call read_me first for required format.",
          ),
      }),
      _meta: { ui: { resourceUri } },
    },
    async ({ elements }): Promise<CallToolResult> => {
      if (Buffer.byteLength(elements, "utf8") > MAX_INPUT_BYTES) {
        return errResult("Elements payload exceeds 5 MB limit.");
      }

      let parsed: unknown[];
      try {
        const raw = JSON.parse(elements);
        if (!Array.isArray(raw)) {
          return errResult("elements must be a JSON array.");
        }
        parsed = raw.filter(isPlainObj);
      } catch (e) {
        return errResult(`Invalid JSON in elements: ${(e as Error).message}`);
      }

      const typed = parsed as Array<Record<string, unknown>>;
      const restoreEl = typed.find((el) => el.type === "restoreCheckpoint");

      const deleteIds = new Set<string>();
      for (const el of typed) {
        if (el.type === "delete") {
          for (const id of parseDeleteIds(el)) {
            deleteIds.add(id);
          }
        }
      }

      const newEls = typed.filter(
        (el) => el.type !== "restoreCheckpoint" && el.type !== "delete",
      );
      const hasNewCamera = newEls.some((el) => el.type === "cameraUpdate");

      let resolvedElements: Record<string, unknown>[];

      if (typeof restoreEl?.id === "string" && restoreEl.id.trim()) {
        let base;
        try {
          base = await storage.loadMcpCheckpoint(userId, restoreEl.id, {
            boundWorkspaceId,
          });
        } catch (err) {
          return errResult((err as Error).message);
        }
        if (!base) {
          return errResult(`Checkpoint "${restoreEl.id}" not found.`);
        }

        const replaceIds = new Set<string>();
        for (const el of newEls) {
          if (typeof el.id === "string" && el.id) {
            replaceIds.add(el.id);
          }
        }

        const baseFiltered = (base.elements as Array<Record<string, unknown>>).filter(
          (el) => {
            if (!isPlainObj(el)) return false;
            if (hasNewCamera && el.type === "cameraUpdate") return false;
            const eid = typeof el.id === "string" ? el.id : "";
            const cid = typeof el.containerId === "string" ? el.containerId : "";
            return (
              !deleteIds.has(eid) &&
              !deleteIds.has(cid) &&
              !replaceIds.has(eid)
            );
          },
        );

        const newFiltered = newEls.filter((el) => {
          const eid = typeof el.id === "string" ? el.id : "";
          const cid = typeof el.containerId === "string" ? el.containerId : "";
          return !deleteIds.has(eid) && !deleteIds.has(cid);
        });

        resolvedElements = [...baseFiltered, ...newFiltered];
      } else {
        resolvedElements = newEls.filter((el) => {
          const eid = typeof el.id === "string" ? el.id : "";
          const cid = typeof el.containerId === "string" ? el.containerId : "";
          return !deleteIds.has(eid) && !deleteIds.has(cid);
        });
      }

      const checkpointId = crypto.randomUUID().replace(/-/g, "").slice(0, 18);
      await storage.saveMcpCheckpoint(userId, checkpointId, {
        elements: resolvedElements,
        workspaceId: boundWorkspaceId,
      });

      return {
        content: [
          {
            type: "text",
            text: `Diagram displayed! Checkpoint id: "${checkpointId}". Save it into the user's Cloud Group via save_from_checkpoint or save_drawing.`,
          },
        ],
        structuredContent: { checkpointId },
      };
    },
  );

  registerAppTool(
    server,
    "open_drawing_view",
    {
      description:
        "Load an existing saved S3 Cloud drawing/page into an interactive Excalidraw preview & checkpoint.",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Group (workspace) ID (defaults to active/bound group)."),
        drawingId: z.string().describe("Drawing/page ID to preview."),
      }),
      _meta: { ui: { resourceUri } },
    },
    async ({ workspaceId, drawingId }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");

      const data = await storage.getDrawing(
        userId,
        target.workspaceId,
        safeDwg,
        { includeFiles: false },
      );
      if (!data) return errResult("Drawing not found");

      const liveElements = (data.scene.elements ?? []).filter(
        (e: any) => isPlainObj(e) && !e.isDeleted,
      );
      const checkpointId = crypto.randomUUID().replace(/-/g, "").slice(0, 18);
      await storage.saveMcpCheckpoint(userId, checkpointId, {
        elements: liveElements,
        workspaceId: boundWorkspaceId ?? target.workspaceId,
      });

      return {
        content: [
          {
            type: "text",
            text: `Loaded "${data.meta.title}" (${liveElements.length} elements) into checkpoint "${checkpointId}".`,
          },
        ],
        structuredContent: {
          checkpointId,
          workspaceId: target.workspaceId,
          drawingId: safeDwg,
          elements: liveElements,
        },
      };
    },
  );

  registerAppTool(
    server,
    "save_checkpoint",
    {
      description: "Update checkpoint with user-edited state.",
      inputSchema: { id: z.string(), data: z.string() },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ id, data }): Promise<CallToolResult> => {
      if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
        return errResult("Checkpoint data exceeds 5 MB limit.");
      }
      const safeId = sanitizeId(id);
      if (!safeId) {
        return errResult("Invalid checkpoint id");
      }
      try {
        await storage.loadMcpCheckpoint(userId, safeId, { boundWorkspaceId });
        const parsed = JSON.parse(data);
        if (!isPlainObj(parsed) || !Array.isArray(parsed.elements)) {
          return errResult("Checkpoint data must be an object with an elements array.");
        }
        const ok = await storage.saveMcpCheckpoint(userId, safeId, {
          elements: parsed.elements,
          workspaceId: boundWorkspaceId,
        });
        if (!ok) {
          return errResult("Failed to save checkpoint");
        }
        return { content: [{ type: "text", text: "ok" }] };
      } catch (err) {
        return errResult(`save failed: ${(err as Error).message}`);
      }
    },
  );

  registerAppTool(
    server,
    "read_checkpoint",
    {
      description: "Read checkpoint state for restore.",
      inputSchema: { id: z.string() },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ id }): Promise<CallToolResult> => {
      try {
        const data = await storage.loadMcpCheckpoint(userId, id, {
          boundWorkspaceId,
        });
        return {
          content: [
            {
              type: "text",
              text: data ? JSON.stringify({ elements: data.elements }) : "",
            },
          ],
        };
      } catch (err) {
        return errResult(`read failed: ${(err as Error).message}`);
      }
    },
  );

  registerAppTool(
    server,
    "save_view_to_cloud",
    {
      description:
        "Save the currently viewed MCP diagram directly into the user's Excalidraw Cloud Group and return the direct app URL.",
      inputSchema: {
        json: z.string(),
        title: z.string().optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ json, title }): Promise<CallToolResult> => {
      if (Buffer.byteLength(json, "utf8") > MAX_INPUT_BYTES) {
        return errResult("Diagram payload exceeds 5 MB limit.");
      }
      try {
        const parsed = JSON.parse(json) as {
          elements?: unknown[];
          appState?: Record<string, unknown>;
        };
        const rawEls = Array.isArray(parsed?.elements) ? parsed.elements : [];
        const normalized = normalizeExcalidrawElements(rawEls);
        const target = await resolveTargetWorkspace();
        if (!target.ok) return errResult(target.error);

        const created = await storage.createDrawing(userId, target.workspaceId, {
          title: title?.trim() || "MCP Diagram",
          elements: normalized,
          appState: isPlainObj(parsed?.appState) ? parsed.appState : {},
        });
        if (!created) return errResult("Group not found");

        const url = formatAppUrl(target.workspaceId, created.id);
        return {
          content: [{ type: "text", text: url }],
          structuredContent: {
            url,
            workspaceId: target.workspaceId,
            drawing: created,
          },
        };
      } catch (err) {
        return errResult(`Save to Cloud failed: ${(err as Error).message}`);
      }
    },
  );

  // ===========================================================================
  // Cloud S3 Group (Workspace) CRUD tools
  // ===========================================================================
  server.registerTool(
    "list_workspaces",
    {
      description:
        "List cloud groups (workspaces) belonging to this authenticated user.",
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const index = await storage.ensureWorkspaces(userId);
      const workspaces = boundWorkspaceId
        ? index.workspaces.filter((w) => w.id === boundWorkspaceId)
        : index.workspaces;
      return jsonResult({
        activeWorkspaceId: boundWorkspaceId || index.activeWorkspaceId,
        workspaces,
      });
    },
  );

  server.registerTool(
    "create_workspace",
    {
      description: "Create a new cloud group (workspace) for the user.",
      inputSchema: z.object({
        name: z.string().min(1).max(80).describe("Group name."),
      }),
    },
    async ({ name }): Promise<CallToolResult> => {
      if (boundWorkspaceId) {
        return errResult(
          "Cannot create new groups using a single-group scoped MCP token.",
        );
      }
      const created = await storage.createWorkspace(userId, name);
      return jsonResult(created);
    },
  );

  server.registerTool(
    "rename_workspace",
    {
      description: "Rename one of the user's cloud groups (workspaces).",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Target group/workspace ID (defaults to active/bound group)."),
        name: z.string().min(1).max(80).describe("New group name."),
      }),
    },
    async ({ workspaceId, name }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const index = await storage.updateWorkspace(userId, target.workspaceId, {
        name,
      });
      if (!index) return errResult("Group not found");
      if (boundWorkspaceId) {
        const scopedWs = index.workspaces.find((w) => w.id === boundWorkspaceId);
        return jsonResult({
          workspaceId: target.workspaceId,
          index: {
            activeWorkspaceId: boundWorkspaceId,
            workspaces: scopedWs ? [scopedWs] : [],
          },
        });
      }
      return jsonResult({ workspaceId: target.workspaceId, index });
    },
  );

  server.registerTool(
    "delete_workspace",
    {
      description:
        "Delete one of the user's cloud groups (cannot delete the last remaining group).",
      inputSchema: z.object({
        workspaceId: z.string().describe("Group/workspace ID to delete."),
      }),
    },
    async ({ workspaceId }): Promise<CallToolResult> => {
      if (boundWorkspaceId) {
        return errResult(
          "Cannot delete groups using a single-group scoped MCP token.",
        );
      }
      const safeWs = sanitizeId(workspaceId);
      if (!safeWs) return errResult("Invalid workspaceId");
      const res = await storage.deleteWorkspace(userId, safeWs);
      if (!res.ok) return errResult(res.reason);
      return jsonResult(res.index);
    },
  );

  server.registerTool(
    "switch_workspace",
    {
      description: "Set one of the user's cloud groups (workspaces) as active.",
      inputSchema: z.object({
        workspaceId: z.string().describe("Group/workspace ID to mark active."),
      }),
    },
    async ({ workspaceId }): Promise<CallToolResult> => {
      if (boundWorkspaceId) {
        return errResult(
          "Cannot switch global active group using a single-group scoped MCP token.",
        );
      }
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const index = await storage.updateWorkspace(userId, target.workspaceId, {
        setActive: true,
      });
      if (!index) return errResult("Group not found");
      return jsonResult(index);
    },
  );

  // ===========================================================================
  // Cloud S3 Drawing CRUD & Incremental Patch tools
  // ===========================================================================
  server.registerTool(
    "list_drawings",
    {
      description: "List drawings/pages inside one of the user's cloud groups.",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Group (workspace) ID (defaults to active/bound group)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const drawings = await storage.listDrawings(userId, target.workspaceId);
      if (!drawings) return errResult("Group not found");
      return jsonResult({ workspaceId: target.workspaceId, ...drawings });
    },
  );

  server.registerTool(
    "search_drawings",
    {
      description:
        "Search drawings/pages across accessible cloud groups by title or text label content.",
      inputSchema: z.object({
        query: z.string().describe("Search query string (case-insensitive)."),
        workspaceId: z
          .string()
          .optional()
          .describe("Optional group ID filter (restricted to bound group if scoped)."),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, workspaceId, limit }): Promise<CallToolResult> => {
      let filterWsId: string | undefined;
      if (boundWorkspaceId) {
        if (workspaceId && sanitizeId(workspaceId) !== boundWorkspaceId) {
          return errResult(
            `This MCP token is scoped strictly to group "${boundWorkspaceId}".`,
          );
        }
        filterWsId = boundWorkspaceId;
      } else if (workspaceId) {
        const safe = sanitizeId(workspaceId);
        if (!safe) return errResult("Invalid group/workspaceId");
        filterWsId = safe;
      }

      const matches = await storage.searchDrawings(userId, query, {
        workspaceId: filterWsId,
        limit,
      });
      return jsonResult({
        results: matches.map((m) => ({
          ...m,
          appUrl: formatAppUrl(m.workspaceId, m.drawing.id),
        })),
      });
    },
  );

  server.registerTool(
    "get_drawing",
    {
      description: "Load a drawing's Excalidraw metadata and elements from S3.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string(),
        includeDeleted: z
          .boolean()
          .optional()
          .describe("Include isDeleted tombstone elements (default false)."),
        summaryOnly: z
          .boolean()
          .optional()
          .describe("Return element summary instead of full element JSON to save tokens."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({
      workspaceId,
      drawingId,
      includeDeleted,
      summaryOnly,
    }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");
      const data = await storage.getDrawing(
        userId,
        target.workspaceId,
        safeDwg,
        { includeFiles: false },
      );
      if (!data) return errResult("Drawing not found");

      const allElements = (data.scene.elements ?? []) as Array<any>;
      const elements = includeDeleted
        ? allElements
        : allElements.filter((e) => e && !e.isDeleted);

      if (summaryOnly) {
        const typeCounts: Record<string, number> = {};
        const texts: string[] = [];
        for (const el of elements) {
          const t = String(el?.type ?? "unknown");
          typeCounts[t] = (typeCounts[t] ?? 0) + 1;
          if (typeof el?.text === "string" && el.text.trim() && texts.length < 40) {
            texts.push(el.text.trim().slice(0, 120));
          }
        }
        return jsonResult({
          workspaceId: target.workspaceId,
          appUrl: formatAppUrl(target.workspaceId, safeDwg),
          meta: data.meta,
          appState: data.scene.appState ?? {},
          fileCount: data.scene.fileIds?.length ?? 0,
          typeCounts,
          sampleTexts: texts,
        });
      }

      return jsonResult({
        workspaceId: target.workspaceId,
        appUrl: formatAppUrl(target.workspaceId, safeDwg),
        meta: data.meta,
        appState: data.scene.appState ?? {},
        fileCount: data.scene.fileIds?.length ?? 0,
        elements,
      });
    },
  );

  server.registerTool(
    "get_drawing_preview",
    {
      description:
        "Retrieve a visual PNG/WebP/SVG preview thumbnail of a saved drawing so you can inspect it.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, drawingId }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");

      const preview = await storage.getDrawingPreview(
        userId,
        target.workspaceId,
        safeDwg,
      );
      if (!preview) return errResult("Drawing not found");

      if (preview.contentType === "image/svg+xml") {
        return {
          content: [
            {
              type: "text",
              text: preview.body.toString("utf8"),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "image",
            data: preview.body.toString("base64"),
            mimeType: preview.contentType,
          },
        ],
      };
    },
  );

  server.registerTool(
    "save_drawing",
    {
      description:
        "Create a new drawing or overwrite an existing drawing's full elements in S3 (automatically normalizes shape labels and arrow bindings).",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Target group/workspace ID (defaults to active/bound group)."),
        drawingId: z
          .string()
          .optional()
          .describe("Existing drawing ID to overwrite; omit to create a new drawing."),
        title: z.string().optional().describe("Drawing title."),
        elements: z
          .string()
          .describe("JSON array string of Excalidraw elements to save."),
        appState: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional canvas appState (e.g., viewBackgroundColor, gridModeEnabled)."),
      }),
    },
    async ({
      workspaceId,
      drawingId,
      title,
      elements,
      appState,
    }): Promise<CallToolResult> => {
      if (Buffer.byteLength(elements, "utf8") > MAX_INPUT_BYTES) {
        return errResult("Elements payload exceeds 5 MB limit.");
      }
      let normalized: Record<string, unknown>[];
      try {
        const val = JSON.parse(elements);
        if (!Array.isArray(val)) throw new Error("Must be a JSON array");
        normalized = normalizeExcalidrawElements(val);
      } catch (e) {
        return errResult(`Invalid elements JSON: ${(e as Error).message}`);
      }

      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);

      if (drawingId) {
        const safeDwg = sanitizeId(drawingId);
        if (!safeDwg) return errResult("Invalid drawingId");
        const saved = await storage.saveDrawing(
          userId,
          target.workspaceId,
          safeDwg,
          { title, elements: normalized, appState },
        );
        if (!saved) return errResult("Drawing or group not found");
        return jsonResult({
          workspaceId: target.workspaceId,
          appUrl: formatAppUrl(target.workspaceId, saved.id),
          drawing: saved,
        });
      }

      const created = await storage.createDrawing(userId, target.workspaceId, {
        title: title || "AI Diagram",
        elements: normalized,
        appState,
      });
      if (!created) return errResult("Group not found");
      return jsonResult({
        workspaceId: target.workspaceId,
        appUrl: formatAppUrl(target.workspaceId, created.id),
        drawing: created,
      });
    },
  );

  server.registerTool(
    "save_from_checkpoint",
    {
      description:
        "Persist a diagram previously rendered with create_view (via its checkpointId) directly into a cloud S3 drawing without re-sending elements JSON.",
      inputSchema: z.object({
        checkpointId: z.string().describe("Checkpoint ID returned by create_view."),
        workspaceId: z.string().optional(),
        drawingId: z
          .string()
          .optional()
          .describe("Existing drawing ID to update; omit to create a new drawing."),
        title: z.string().optional().describe("Title for the drawing."),
        appState: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional canvas appState."),
      }),
    },
    async ({
      checkpointId,
      workspaceId,
      drawingId,
      title,
      appState,
    }): Promise<CallToolResult> => {
      let ckpt;
      try {
        ckpt = await storage.loadMcpCheckpoint(userId, checkpointId, {
          boundWorkspaceId,
        });
      } catch (err) {
        return errResult((err as Error).message);
      }
      if (!ckpt) {
        return errResult(`Checkpoint "${checkpointId}" not found.`);
      }
      const normalized = normalizeExcalidrawElements(ckpt.elements ?? []);
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);

      if (drawingId) {
        const safeDwg = sanitizeId(drawingId);
        if (!safeDwg) return errResult("Invalid drawingId");
        const saved = await storage.saveDrawing(
          userId,
          target.workspaceId,
          safeDwg,
          { title, elements: normalized, appState },
        );
        if (!saved) return errResult("Drawing or group not found");
        return jsonResult({
          workspaceId: target.workspaceId,
          appUrl: formatAppUrl(target.workspaceId, saved.id),
          drawing: saved,
        });
      }

      const created = await storage.createDrawing(userId, target.workspaceId, {
        title: title || "AI Diagram",
        elements: normalized,
        appState,
      });
      if (!created) return errResult("Group not found");
      return jsonResult({
        workspaceId: target.workspaceId,
        appUrl: formatAppUrl(target.workspaceId, created.id),
        drawing: created,
      });
    },
  );

  server.registerTool(
    "patch_drawing",
    {
      description:
        "Incrementally add, update (by element id), or remove elements on an existing drawing without resending untouched elements.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string().describe("Drawing ID to patch."),
        upsertElements: z
          .string()
          .optional()
          .describe("JSON array string of elements to add or replace by matching id."),
        deleteIds: z
          .array(z.string())
          .optional()
          .describe("List of element IDs to delete from the drawing."),
        title: z.string().optional().describe("Optional new drawing title."),
        appState: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional partial appState keys to merge."),
      }),
    },
    async ({
      workspaceId,
      drawingId,
      upsertElements,
      deleteIds,
      title,
      appState,
    }): Promise<CallToolResult> => {
      if (upsertElements && Buffer.byteLength(upsertElements, "utf8") > MAX_INPUT_BYTES) {
        return errResult("upsertElements payload exceeds 5 MB limit.");
      }
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");

      const current = await storage.getDrawing(
        userId,
        target.workspaceId,
        safeDwg,
        { includeFiles: false },
      );
      if (!current) return errResult("Drawing not found");

      let upserts: Record<string, unknown>[] = [];
      if (upsertElements) {
        try {
          const parsed = JSON.parse(upsertElements);
          if (!Array.isArray(parsed)) throw new Error("Must be JSON array");
          upserts = filterSceneControlElements(parsed);
        } catch (e) {
          return errResult(`Invalid upsertElements JSON: ${(e as Error).message}`);
        }
      }

      const delSet = new Set(
        (deleteIds ?? []).map((s) => s.trim()).filter(Boolean),
      );
      // Cascade-delete bound text elements whose containerId is deleted
      for (const existing of current.scene.elements as Array<Record<string, unknown>>) {
        if (
          isPlainObj(existing) &&
          typeof existing.containerId === "string" &&
          delSet.has(existing.containerId) &&
          typeof existing.id === "string"
        ) {
          delSet.add(existing.id);
        }
      }

      const upsertMap = new Map<string, Record<string, unknown>>();
      const appendNew: Record<string, unknown>[] = [];
      for (const el of upserts) {
        if (typeof el?.id === "string" && el.id) {
          if (!delSet.has(el.id)) {
            upsertMap.set(el.id, el);
          }
        } else {
          appendNew.push(el);
        }
      }

      const now = Date.now();
      const updatedLabelTextByContainer = new Map<string, { text: string; fontSize?: number }>();
      const nextElements: Record<string, unknown>[] = [];

      for (const rawExisting of current.scene.elements as Array<Record<string, unknown>>) {
        if (!isPlainObj(rawExisting)) continue;
        const eid = typeof rawExisting.id === "string" ? rawExisting.id : "";
        if (eid && delSet.has(eid)) {
          continue;
        }

        let candidate: Record<string, unknown> = { ...rawExisting };

        // Clean deleted references from surviving elements
        if (Array.isArray(candidate.boundElements)) {
          candidate.boundElements = (candidate.boundElements as Array<{ id?: string }>).filter(
            (b) => b && (!b.id || !delSet.has(b.id)),
          );
        }
        if (
          isPlainObj(candidate.startBinding) &&
          typeof candidate.startBinding.elementId === "string" &&
          delSet.has(candidate.startBinding.elementId)
        ) {
          candidate.startBinding = null;
        }
        if (
          isPlainObj(candidate.endBinding) &&
          typeof candidate.endBinding.elementId === "string" &&
          delSet.has(candidate.endBinding.elementId)
        ) {
          candidate.endBinding = null;
        }

        if (eid && upsertMap.has(eid)) {
          const patch = upsertMap.get(eid)!;
          upsertMap.delete(eid);
          const patchLabel = isPlainObj(patch.label) ? patch.label : null;
          const cleanPatch = { ...patch };
          delete cleanPatch.label;

          candidate = {
            ...candidate,
            ...cleanPatch,
            isDeleted: false,
            version:
              (Number.isInteger(candidate.version) ? Number(candidate.version) : 1) +
              1,
            versionNonce: randomInt32(),
            updated: now,
          };

          if (typeof cleanPatch.text === "string") {
            candidate.originalText = cleanPatch.text;
          }
          if (patchLabel && typeof patchLabel.text === "string") {
            updatedLabelTextByContainer.set(eid, {
              text: patchLabel.text,
              fontSize: Number.isFinite(patchLabel.fontSize)
                ? Number(patchLabel.fontSize)
                : undefined,
            });
          }
        }
        nextElements.push(candidate);
      }

      // Apply patched container label updates onto existing bound text elements (or expand if none)
      const containersWithExistingLabel = new Set<string>();
      for (const el of nextElements) {
        if (
          el.type === "text" &&
          typeof el.containerId === "string" &&
          updatedLabelTextByContainer.has(el.containerId)
        ) {
          const labelInfo = updatedLabelTextByContainer.get(el.containerId)!;
          containersWithExistingLabel.add(el.containerId);
          el.text = labelInfo.text;
          el.originalText = labelInfo.text;
          if (labelInfo.fontSize) el.fontSize = labelInfo.fontSize;
          el.version =
            (Number.isInteger(el.version) ? Number(el.version) : 1) + 1;
          el.versionNonce = randomInt32();
          el.updated = now;
        }
      }
      for (const [cid, labelInfo] of updatedLabelTextByContainer) {
        if (!containersWithExistingLabel.has(cid)) {
          const parent = nextElements.find((e) => e.id === cid);
          if (parent) {
            const expanded = normalizeExcalidrawElements([
              { ...parent, label: labelInfo },
            ]);
            const extraText = expanded.find(
              (x) => x.type === "text" && x.containerId === cid,
            );
            if (extraText) {
              const updatedParent = expanded.find((x) => x.id === cid);
              if (updatedParent) parent.boundElements = updatedParent.boundElements;
              nextElements.push(extraText);
            }
          }
        }
      }

      const newlyAdded = [...upsertMap.values(), ...appendNew];
      const finalElements =
        newlyAdded.length > 0
          ? [...nextElements, ...normalizeExcalidrawElements(newlyAdded)]
          : nextElements;

      const mergedAppState = appState
        ? { ...(current.scene.appState ?? {}), ...appState }
        : current.scene.appState;

      const saved = await storage.saveDrawing(
        userId,
        target.workspaceId,
        safeDwg,
        {
          title,
          elements: finalElements,
          appState: mergedAppState,
        },
      );
      if (!saved) return errResult("Failed to save patched drawing");
      return jsonResult({
        workspaceId: target.workspaceId,
        appUrl: formatAppUrl(target.workspaceId, saved.id),
        drawing: saved,
      });
    },
  );

  server.registerTool(
    "rename_drawing",
    {
      description: "Rename a drawing/page in a cloud group.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string(),
        title: z.string().min(1).max(120),
      }),
    },
    async ({ workspaceId, drawingId, title }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");
      const meta = await storage.renameDrawing(
        userId,
        target.workspaceId,
        safeDwg,
        title,
      );
      if (!meta) return errResult("Drawing or group not found");
      return jsonResult({ workspaceId: target.workspaceId, drawing: meta });
    },
  );

  server.registerTool(
    "delete_drawing",
    {
      description:
        "Delete a drawing/page from a cloud group (auto-creates a blank Untitled page if deleting the last one).",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string(),
      }),
    },
    async ({ workspaceId, drawingId }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");
      const res = await storage.deleteDrawing(
        userId,
        target.workspaceId,
        safeDwg,
      );
      if (!res.ok) return errResult(res.reason);
      return jsonResult({ workspaceId: target.workspaceId, ...res.index });
    },
  );

  server.registerTool(
    "move_drawing",
    {
      description:
        "Move a drawing/page (including attached images, preview, and single-page share links) to another group.",
      inputSchema: z.object({
        sourceWorkspaceId: z
          .string()
          .optional()
          .describe("Source group/workspace ID (defaults to active group)."),
        drawingId: z.string().describe("Drawing ID to move."),
        targetWorkspaceId: z.string().describe("Destination group/workspace ID."),
      }),
    },
    async ({
      sourceWorkspaceId,
      drawingId,
      targetWorkspaceId,
    }): Promise<CallToolResult> => {
      if (boundWorkspaceId) {
        return errResult(
          "Cannot move drawings between groups using a single-group scoped MCP token.",
        );
      }
      const src = await resolveTargetWorkspace(sourceWorkspaceId);
      if (!src.ok) return errResult(src.error);
      const safeDwg = sanitizeId(drawingId);
      const safeTargetWs = sanitizeId(targetWorkspaceId);
      if (!safeDwg || !safeTargetWs) {
        return errResult("Invalid drawingId or targetWorkspaceId");
      }
      const res = await storage.moveDrawing(
        userId,
        src.workspaceId,
        safeDwg,
        safeTargetWs,
      );
      if (!res.ok) return errResult(res.reason);
      return jsonResult(res);
    },
  );

  server.registerTool(
    "duplicate_drawing",
    {
      description:
        "Duplicate an existing drawing/page in the same group or into another group.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string().describe("Drawing ID to duplicate."),
        targetWorkspaceId: z
          .string()
          .optional()
          .describe("Destination group/workspace ID (defaults to source group)."),
        title: z.string().optional().describe("Optional title for the copy."),
      }),
    },
    async ({
      workspaceId,
      drawingId,
      targetWorkspaceId,
      title,
    }): Promise<CallToolResult> => {
      const src = await resolveTargetWorkspace(workspaceId);
      if (!src.ok) return errResult(src.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");
      let destWsId: string | undefined;
      if (targetWorkspaceId) {
        const sanitizedDest = sanitizeId(targetWorkspaceId);
        if (!sanitizedDest) return errResult("Invalid targetWorkspaceId");
        if (boundWorkspaceId && sanitizedDest !== boundWorkspaceId) {
          return errResult(
            `This MCP token is scoped strictly to group "${boundWorkspaceId}".`,
          );
        }
        destWsId = sanitizedDest;
      }
      const res = await storage.duplicateDrawing(userId, src.workspaceId, safeDwg, {
        targetWorkspaceId: destWsId,
        title,
      });
      if (!res.ok) return errResult(res.reason);
      return jsonResult(res);
    },
  );

  // ===========================================================================
  // Sharing tools
  // ===========================================================================
  server.registerTool(
    "list_shares",
    {
      description: "List share links created by this user.",
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const all = await storage.listShares(userId);
      const filtered = boundWorkspaceId
        ? all.filter((s) => s.workspaceId === boundWorkspaceId)
        : all;
      return jsonResult({
        shares: filtered.map((s) => ({
          ...s,
          shareUrl: formatShareUrl(s.id),
        })),
      });
    },
  );

  server.registerTool(
    "create_share",
    {
      description:
        "Create a shareable link for a single drawing/page or entire group, either Public or restricted to specific Google emails.",
      inputSchema: z.object({
        scope: z.enum(["drawing", "workspace"]),
        workspaceId: z.string().optional(),
        drawingId: z
          .string()
          .optional()
          .describe("Required when scope is 'drawing'."),
        visibility: z.enum(["public", "restricted"]).default("public"),
        permission: z.enum(["view", "edit"]).default("view"),
        allowedEmails: z
          .array(z.string())
          .optional()
          .describe("Required when visibility is 'restricted'."),
      }),
    },
    async ({
      scope,
      workspaceId,
      drawingId,
      visibility,
      permission,
      allowedEmails,
    }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      if (scope === "drawing" && !drawingId) {
        return errResult("drawingId is required when scope is 'drawing'");
      }
      const owner = (await storage.getUserProfile(userId)) ?? {
        id: userId,
        email: "",
        name: "Excalidraw User",
        picture: "",
      };
      try {
        const record = await storage.createShare(owner, {
          scope: scope as ShareScope,
          workspaceId: target.workspaceId,
          drawingId: scope === "drawing" ? drawingId ?? null : null,
          visibility: visibility as ShareVisibility,
          permission: permission as SharePermission,
          allowedEmails,
        });
        if (!record) return errResult("Group or drawing not found");
        return jsonResult({
          share: { ...record, shareUrl: formatShareUrl(record.id) },
        });
      } catch (err) {
        return errResult((err as Error).message);
      }
    },
  );

  server.registerTool(
    "update_share",
    {
      description:
        "Update visibility, permission (view/edit), scope, or invited emails for an existing share link.",
      inputSchema: z.object({
        shareId: z.string(),
        scope: z.enum(["drawing", "workspace"]).optional(),
        drawingId: z.string().optional(),
        visibility: z.enum(["public", "restricted"]).optional(),
        permission: z.enum(["view", "edit"]).optional(),
        allowedEmails: z.array(z.string()).optional(),
      }),
    },
    async ({
      shareId,
      scope,
      drawingId,
      visibility,
      permission,
      allowedEmails,
    }): Promise<CallToolResult> => {
      const safeId = sanitizeId(shareId);
      if (!safeId) return errResult("Invalid shareId");
      if (boundWorkspaceId) {
        const existing = await storage.getShare(safeId);
        if (
          !existing ||
          existing.ownerUserId !== userId ||
          existing.workspaceId !== boundWorkspaceId
        ) {
          return errResult("Share not found within scoped group");
        }
      }
      try {
        const updated = await storage.updateShare(userId, safeId, {
          scope,
          drawingId,
          visibility,
          permission,
          allowedEmails,
        });
        if (!updated) return errResult("Share not found");
        return jsonResult({
          share: { ...updated, shareUrl: formatShareUrl(updated.id) },
        });
      } catch (err) {
        return errResult((err as Error).message);
      }
    },
  );

  server.registerTool(
    "revoke_share",
    {
      description: "Revoke/delete a share link immediately.",
      inputSchema: z.object({
        shareId: z.string(),
      }),
    },
    async ({ shareId }): Promise<CallToolResult> => {
      const safeId = sanitizeId(shareId);
      if (!safeId) return errResult("Invalid shareId");
      if (boundWorkspaceId) {
        const existing = await storage.getShare(safeId);
        if (
          !existing ||
          existing.ownerUserId !== userId ||
          existing.workspaceId !== boundWorkspaceId
        ) {
          return errResult("Share not found within scoped group");
        }
      }
      const res = await storage.deleteShare(userId, safeId);
      if (!res.deleted) {
        return errResult("Share not found");
      }
      const remaining = boundWorkspaceId
        ? res.shares.filter((s) => s.workspaceId === boundWorkspaceId)
        : res.shares;
      return jsonResult({
        ok: true,
        remainingCount: remaining.length,
      });
    },
  );

  registerAppResource(
    server,
    resourceUri,
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async (): Promise<ReadResourceResult> => {
      const html = await loadMcpAppHtml();
      return {
        contents: [
          {
            uri: resourceUri,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                csp: {
                  resourceDomains: cleanBaseUrl
                    ? ["https://esm.sh", cleanBaseUrl]
                    : ["https://esm.sh"],
                  connectDomains: [],
                },
                prefersBorder: true,
                permissions: { clipboardWrite: {} },
              },
            },
          },
        ],
      };
    },
  );

  return server;
}
