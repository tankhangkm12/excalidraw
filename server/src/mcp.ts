import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import { sanitizeId } from "./auth.js";
import type {
  SharePermission,
  ShareScope,
  ShareVisibility,
  WorkspaceStorage,
} from "./s3.js";

const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const SERVER_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const RECALL_CHEAT_SHEET = `# Excalidraw Element Format & User Workspace Guide

Thanks for calling read_me! Do NOT call it again in this conversation.

## Core Tools
1. **create_view**: Stream and preview an interactive Excalidraw diagram directly in chat (returns \`checkpointId\`).
2. **Workspaces**: \`list_workspaces\`, \`create_workspace\`, \`rename_workspace\`, \`switch_workspace\`, \`delete_workspace\`.
3. **Drawings**: \`list_drawings\`, \`get_drawing\`, \`save_drawing\`, \`save_from_checkpoint\`, \`patch_drawing\`, \`rename_drawing\`, \`duplicate_drawing\`, \`move_drawing\`, \`delete_drawing\`.
4. **Sharing**: \`list_shares\`, \`create_share\`, \`update_share\`, \`revoke_share\` (Single Page or Entire Workspace; Public link or Invited Google emails; View or Edit).

## Color Palette
- Primary: \`#4a9eed\` (Blue), \`#f59e0b\` (Amber), \`#22c55e\` (Green), \`#ef4444\` (Red), \`#8b5cf6\` (Purple), \`#06b6d4\` (Cyan)
- Fills: \`#a5d8ff\` (Light Blue), \`#b2f2bb\` (Light Green), \`#ffd8a8\` (Light Orange), \`#d0bfff\` (Light Purple), \`#ffc9c9\` (Light Red), \`#fff3bf\` (Light Yellow), \`#c3fae8\` (Light Teal)

## Element Types
- Required fields: \`type\`, \`id\` (unique string), \`x\`, \`y\`, \`width\`, \`height\`
- Labeled shape (preferred): \`{ "type": "rectangle", "id": "r1", "x": 100, "y": 100, "width": 200, "height": 80, "roundness": { "type": 3 }, "backgroundColor": "#a5d8ff", "fillStyle": "solid", "label": { "text": "Service", "fontSize": 18 } }\`
- Arrow: \`{ "type": "arrow", "id": "a1", "x": 300, "y": 140, "width": 150, "height": 0, "points": [[0,0],[150,0]], "endArrowhead": "arrow" }\`
- Camera (4:3 ratio ONLY, emit first): \`{ "type": "cameraUpdate", "width": 800, "height": 600, "x": 0, "y": 0 }\`
- Checkpoints: start with \`[{"type":"restoreCheckpoint","id":"<checkpointId>"}, ...]\` to extend a previous \`create_view\`, and \`{"type":"delete","ids":"id1,id2"}\` to remove elements.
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

function filterSceneControlElements(arr: unknown[]): unknown[] {
  return arr.filter(
    (el: any) =>
      el &&
      el.type !== "cameraUpdate" &&
      el.type !== "restoreCheckpoint" &&
      el.type !== "delete",
  );
}

export function createUserMcpServer(
  storage: WorkspaceStorage,
  userId: string,
  boundWorkspaceId: string | null,
  publicUrl = "",
): McpServer {
  const server = new McpServer({
    name: "Excalidraw Cloud",
    version: "1.1.0",
  });

  const resourceUri = "ui://excalidraw/mcp-app.html";
  const cleanBaseUrl = publicUrl.replace(/\/+$/, "");

  const resolveTargetWorkspace = async (
    requestedWsId?: string,
  ): Promise<{ ok: true; workspaceId: string } | { ok: false; error: string }> => {
    if (boundWorkspaceId) {
      if (requestedWsId && sanitizeId(requestedWsId) !== boundWorkspaceId) {
        return {
          ok: false,
          error: `This MCP token is scoped strictly to workspace "${boundWorkspaceId}".`,
        };
      }
      return { ok: true, workspaceId: boundWorkspaceId };
    }
    const index = await storage.ensureWorkspaces(userId);
    const target = requestedWsId ? sanitizeId(requestedWsId) : index.activeWorkspaceId;
    if (!target) {
      return { ok: false, error: "Invalid workspaceId" };
    }
    return { ok: true, workspaceId: target };
  };

  server.registerTool(
    "read_me",
    {
      description:
        "Returns the Excalidraw element format reference and full cloud workspace/share tool guide. Call this BEFORE create_view.",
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
      title: "Draw Diagram",
      description:
        "Renders an interactive hand-drawn diagram using Excalidraw elements. Call read_me first for the format reference.",
      inputSchema: z.object({
        elements: z
          .string()
          .describe("JSON array string of Excalidraw elements."),
      }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri } },
    },
    async ({ elements }): Promise<CallToolResult> => {
      if (elements.length > MAX_INPUT_BYTES) {
        return errResult(`Elements input exceeds ${MAX_INPUT_BYTES} byte limit.`);
      }
      let parsed: any[];
      try {
        parsed = JSON.parse(elements);
      } catch (e) {
        return errResult(`Invalid JSON in elements: ${(e as Error).message}`);
      }

      const restoreEl = parsed.find(
        (el: any) => el.type === "restoreCheckpoint",
      );
      let resolvedElements: any[];

      if (restoreEl?.id) {
        const base = await storage.loadMcpCheckpoint(userId, restoreEl.id);
        if (!base) {
          return errResult(`Checkpoint "${restoreEl.id}" not found.`);
        }
        const deleteIds = new Set<string>();
        for (const el of parsed) {
          if (el.type === "delete") {
            for (const id of String(el.ids ?? el.id).split(",")) {
              deleteIds.add(id.trim());
            }
          }
        }
        const baseFiltered = base.elements.filter(
          (el: any) => !deleteIds.has(el.id) && !deleteIds.has(el.containerId),
        );
        const newEls = parsed.filter(
          (el: any) =>
            el.type !== "restoreCheckpoint" && el.type !== "delete",
        );
        resolvedElements = [...baseFiltered, ...newEls];
      } else {
        resolvedElements = parsed.filter((el: any) => el.type !== "delete");
      }

      const checkpointId = crypto.randomUUID().replace(/-/g, "").slice(0, 18);
      await storage.saveMcpCheckpoint(userId, checkpointId, {
        elements: resolvedElements,
      });

      return {
        content: [
          {
            type: "text",
            text: `Diagram displayed! Checkpoint id: "${checkpointId}". Save it into the user's cloud workspace via save_from_checkpoint or save_drawing.`,
          },
        ],
        structuredContent: { checkpointId },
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
      try {
        await storage.saveMcpCheckpoint(userId, id, JSON.parse(data));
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
        const data = await storage.loadMcpCheckpoint(userId, id);
        return {
          content: [{ type: "text", text: data ? JSON.stringify(data) : "" }],
        };
      } catch (err) {
        return errResult(`read failed: ${(err as Error).message}`);
      }
    },
  );

  // ===========================================================================
  // Cloud S3 Workspace CRUD tools
  // ===========================================================================
  server.registerTool(
    "list_workspaces",
    {
      description: "List cloud groups (workspaces) belonging to this authenticated user.",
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
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const index = await storage.updateWorkspace(userId, target.workspaceId, {
        setActive: true,
      });
      if (!index) return errResult("Workspace not found");
      return jsonResult(index);
    },
  );

  // ===========================================================================
  // Cloud S3 Drawing CRUD & Incremental Patch tools
  // ===========================================================================
  server.registerTool(
    "list_drawings",
    {
      description: "List drawings/pages inside one of the user's cloud workspaces.",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Workspace ID (defaults to active/bound workspace)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const drawings = await storage.listDrawings(userId, target.workspaceId);
      if (!drawings) return errResult("Workspace not found");
      return jsonResult({ workspaceId: target.workspaceId, ...drawings });
    },
  );

  server.registerTool(
    "get_drawing",
    {
      description: "Load a drawing's Excalidraw metadata and elements from S3.",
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
      const data = await storage.getDrawing(
        userId,
        target.workspaceId,
        safeDwg,
      );
      if (!data) return errResult("Drawing not found");
      return jsonResult({
        meta: data.meta,
        appState: data.scene.appState ?? {},
        elements: data.scene.elements,
      });
    },
  );

  server.registerTool(
    "save_drawing",
    {
      description:
        "Create a new drawing or overwrite an existing drawing's full elements in S3.",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Target workspace ID (defaults to active/bound workspace)."),
        drawingId: z
          .string()
          .optional()
          .describe("Existing drawing ID to overwrite; omit to create a new drawing."),
        title: z.string().optional().describe("Drawing title."),
        elements: z
          .string()
          .describe("JSON array string of Excalidraw elements to save."),
      }),
    },
    async ({ workspaceId, drawingId, title, elements }): Promise<CallToolResult> => {
      let parsed: unknown[];
      try {
        const val = JSON.parse(elements);
        if (!Array.isArray(val)) throw new Error("Must be a JSON array");
        parsed = filterSceneControlElements(val);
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
          { title, elements: parsed },
        );
        if (!saved) return errResult("Drawing or workspace not found");
        return jsonResult({ workspaceId: target.workspaceId, drawing: saved });
      }

      const created = await storage.createDrawing(userId, target.workspaceId, {
        title: title || "AI Diagram",
        elements: parsed,
      });
      if (!created) return errResult("Workspace not found");
      return jsonResult({ workspaceId: target.workspaceId, drawing: created });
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
      }),
    },
    async ({
      checkpointId,
      workspaceId,
      drawingId,
      title,
    }): Promise<CallToolResult> => {
      const ckpt = await storage.loadMcpCheckpoint(userId, checkpointId);
      if (!ckpt) {
        return errResult(`Checkpoint "${checkpointId}" not found.`);
      }
      const cleaned = filterSceneControlElements(ckpt.elements ?? []);
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);

      if (drawingId) {
        const safeDwg = sanitizeId(drawingId);
        if (!safeDwg) return errResult("Invalid drawingId");
        const saved = await storage.saveDrawing(
          userId,
          target.workspaceId,
          safeDwg,
          { title, elements: cleaned },
        );
        if (!saved) return errResult("Drawing or workspace not found");
        return jsonResult({ workspaceId: target.workspaceId, drawing: saved });
      }

      const created = await storage.createDrawing(userId, target.workspaceId, {
        title: title || "AI Diagram",
        elements: cleaned,
      });
      if (!created) return errResult("Workspace not found");
      return jsonResult({ workspaceId: target.workspaceId, drawing: created });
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
      }),
    },
    async ({
      workspaceId,
      drawingId,
      upsertElements,
      deleteIds,
      title,
    }): Promise<CallToolResult> => {
      const target = await resolveTargetWorkspace(workspaceId);
      if (!target.ok) return errResult(target.error);
      const safeDwg = sanitizeId(drawingId);
      if (!safeDwg) return errResult("Invalid drawingId");

      const current = await storage.getDrawing(
        userId,
        target.workspaceId,
        safeDwg,
      );
      if (!current) return errResult("Drawing not found");

      let upserts: Array<{ id?: string; [k: string]: unknown }> = [];
      if (upsertElements) {
        try {
          const parsed = JSON.parse(upsertElements);
          if (!Array.isArray(parsed)) throw new Error("Must be JSON array");
          upserts = filterSceneControlElements(parsed) as any[];
        } catch (e) {
          return errResult(`Invalid upsertElements JSON: ${(e as Error).message}`);
        }
      }

      const delSet = new Set(deleteIds ?? []);
      const upsertMap = new Map<string, any>();
      const appendAnonymous: any[] = [];
      for (const el of upserts) {
        if (typeof el?.id === "string" && el.id) {
          upsertMap.set(el.id, el);
        } else {
          appendAnonymous.push(el);
        }
      }

      const nextElements: any[] = [];
      for (const existing of current.scene.elements as any[]) {
        const eid = typeof existing?.id === "string" ? existing.id : "";
        if (eid && delSet.has(eid)) {
          continue;
        }
        if (eid && upsertMap.has(eid)) {
          nextElements.push({ ...existing, ...upsertMap.get(eid) });
          upsertMap.delete(eid);
        } else {
          nextElements.push(existing);
        }
      }
      for (const el of upsertMap.values()) {
        nextElements.push(el);
      }
      for (const el of appendAnonymous) {
        nextElements.push(el);
      }

      const saved = await storage.saveDrawing(
        userId,
        target.workspaceId,
        safeDwg,
        {
          title,
          elements: nextElements,
          appState: current.scene.appState,
        },
      );
      if (!saved) return errResult("Failed to save patched drawing");
      return jsonResult({ workspaceId: target.workspaceId, drawing: saved });
    },
  );

  server.registerTool(
    "rename_drawing",
    {
      description: "Rename a drawing/page in a cloud workspace.",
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
      if (!meta) return errResult("Drawing or workspace not found");
      return jsonResult({ workspaceId: target.workspaceId, drawing: meta });
    },
  );

  server.registerTool(
    "delete_drawing",
    {
      description:
        "Delete a drawing/page from a cloud workspace (auto-creates a blank Untitled page if deleting the last one).",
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
        "Move a drawing/page (including attached images, preview, and single-page share links) to another workspace.",
      inputSchema: z.object({
        sourceWorkspaceId: z
          .string()
          .optional()
          .describe("Source workspace ID (defaults to active workspace)."),
        drawingId: z.string().describe("Drawing ID to move."),
        targetWorkspaceId: z.string().describe("Destination workspace ID."),
      }),
    },
    async ({
      sourceWorkspaceId,
      drawingId,
      targetWorkspaceId,
    }): Promise<CallToolResult> => {
      if (boundWorkspaceId) {
        return errResult(
          "Cannot move drawings between workspaces using a single-workspace scoped MCP token.",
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
        "Duplicate an existing drawing/page in the same workspace or into another workspace.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string().describe("Drawing ID to duplicate."),
        targetWorkspaceId: z
          .string()
          .optional()
          .describe("Destination workspace ID (defaults to source workspace)."),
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
        if (boundWorkspaceId && sanitizeId(targetWorkspaceId) !== boundWorkspaceId) {
          return errResult(
            `This MCP token is scoped strictly to workspace "${boundWorkspaceId}".`,
          );
        }
        destWsId = sanitizeId(targetWorkspaceId) ?? undefined;
        if (!destWsId) return errResult("Invalid targetWorkspaceId");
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
  const formatShareUrl = (shareId: string) =>
    cleanBaseUrl ? `${cleanBaseUrl}/?share=${encodeURIComponent(shareId)}` : `/?share=${encodeURIComponent(shareId)}`;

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
        "Create a shareable link for a single drawing/page or entire workspace, either Public or restricted to specific Google emails.",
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
      if (
        visibility === "restricted" &&
        (!allowedEmails || allowedEmails.length === 0)
      ) {
        return errResult("allowedEmails is required when visibility is 'restricted'");
      }
      const owner = (await storage.getUserProfile(userId)) ?? {
        id: userId,
        email: "",
        name: "Excalidraw User",
        picture: "",
      };
      const record = await storage.createShare(owner, {
        scope: scope as ShareScope,
        workspaceId: target.workspaceId,
        drawingId: scope === "drawing" ? drawingId ?? null : null,
        visibility: visibility as ShareVisibility,
        permission: permission as SharePermission,
        allowedEmails,
      });
      if (!record) return errResult("Workspace or drawing not found");
      return jsonResult({
        share: { ...record, shareUrl: formatShareUrl(record.id) },
      });
    },
  );

  server.registerTool(
    "update_share",
    {
      description: "Update visibility, permission (view/edit), scope, or invited emails for an existing share link.",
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
        if (!existing || existing.workspaceId !== boundWorkspaceId) {
          return errResult("Share not found within scoped workspace");
        }
      }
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
        if (!existing || existing.workspaceId !== boundWorkspaceId) {
          return errResult("Share not found within scoped workspace");
        }
      }
      const shares = await storage.deleteShare(userId, safeId);
      return jsonResult({
        ok: true,
        remainingCount: shares.length,
      });
    },
  );

  registerAppResource(
    server,
    resourceUri,
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async (): Promise<ReadResourceResult> => {
      const htmlPath = path.join(SERVER_DIR, "assets", "mcp-app.html");
      const html = await fs.readFile(htmlPath, "utf-8");
      return {
        contents: [
          {
            uri: resourceUri,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                csp: {
                  resourceDomains: ["https://esm.sh"],
                  connectDomains: ["https://esm.sh"],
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
