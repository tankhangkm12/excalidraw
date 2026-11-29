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
import type { WorkspaceStorage } from "./s3.js";

const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const SERVER_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const RECALL_CHEAT_SHEET = `# Excalidraw Element Format & User Workspace Guide

Thanks for calling read_me! Do NOT call it again in this conversation.

## Core Tools
1. **create_view**: Stream and preview an interactive Excalidraw diagram directly in chat.
2. **list_workspaces** / **list_drawings** / **get_drawing**: Inspect the user's cloud workspaces and drawings stored in S3.
3. **save_drawing**: Save or update a diagram directly in the user's cloud workspace so it opens immediately in Excalidraw Web.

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

export function createUserMcpServer(
  storage: WorkspaceStorage,
  userId: string,
  boundWorkspaceId: string | null,
): McpServer {
  const server = new McpServer({
    name: "Excalidraw Cloud",
    version: "1.0.0",
  });

  const resourceUri = "ui://excalidraw/mcp-app.html";

  server.registerTool(
    "read_me",
    {
      description:
        "Returns the Excalidraw element format reference and user workspace tool guide. Call this BEFORE create_view.",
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
        return {
          content: [
            {
              type: "text",
              text: `Elements input exceeds ${MAX_INPUT_BYTES} byte limit.`,
            },
          ],
          isError: true,
        };
      }
      let parsed: any[];
      try {
        parsed = JSON.parse(elements);
      } catch (e) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid JSON in elements: ${(e as Error).message}`,
            },
          ],
          isError: true,
        };
      }

      const restoreEl = parsed.find(
        (el: any) => el.type === "restoreCheckpoint",
      );
      let resolvedElements: any[];

      if (restoreEl?.id) {
        const base = await storage.loadMcpCheckpoint(userId, restoreEl.id);
        if (!base) {
          return {
            content: [
              {
                type: "text",
                text: `Checkpoint "${restoreEl.id}" not found.`,
              },
            ],
            isError: true,
          };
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
            text: `Diagram displayed! Checkpoint id: "${checkpointId}". You can also persist it into the user's cloud workspace via save_drawing.`,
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
        return {
          content: [{ type: "text", text: `save failed: ${(err as Error).message}` }],
          isError: true,
        };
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
        return {
          content: [{ type: "text", text: `read failed: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // User-isolated S3 workspace tools
  server.registerTool(
    "list_workspaces",
    {
      description: "List cloud workspaces belonging to this authenticated user.",
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const index = await storage.ensureWorkspaces(userId);
      const workspaces = boundWorkspaceId
        ? index.workspaces.filter((w) => w.id === boundWorkspaceId)
        : index.workspaces;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                activeWorkspaceId: boundWorkspaceId || index.activeWorkspaceId,
                workspaces,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_drawings",
    {
      description: "List drawings in one of the user's cloud workspaces.",
      inputSchema: z.object({
        workspaceId: z
          .string()
          .optional()
          .describe("Workspace ID (defaults to active/bound workspace)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }): Promise<CallToolResult> => {
      const index = await storage.ensureWorkspaces(userId);
      const targetWs = boundWorkspaceId
        ? boundWorkspaceId
        : workspaceId
          ? sanitizeId(workspaceId)
          : index.activeWorkspaceId;
      if (!targetWs) {
        return {
          content: [{ type: "text", text: "Invalid workspaceId" }],
          isError: true,
        };
      }
      const drawings = await storage.listDrawings(userId, targetWs);
      if (!drawings) {
        return {
          content: [{ type: "text", text: "Workspace not found" }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { workspaceId: targetWs, ...drawings },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_drawing",
    {
      description: "Load a drawing's Excalidraw elements from S3.",
      inputSchema: z.object({
        workspaceId: z.string().optional(),
        drawingId: z.string(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, drawingId }): Promise<CallToolResult> => {
      const index = await storage.ensureWorkspaces(userId);
      const targetWs = boundWorkspaceId
        ? boundWorkspaceId
        : workspaceId
          ? sanitizeId(workspaceId)
          : index.activeWorkspaceId;
      const safeDwg = sanitizeId(drawingId);
      if (!targetWs || !safeDwg) {
        return {
          content: [{ type: "text", text: "Invalid workspaceId or drawingId" }],
          isError: true,
        };
      }
      const data = await storage.getDrawing(userId, targetWs, safeDwg);
      if (!data) {
        return {
          content: [{ type: "text", text: "Drawing not found" }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { meta: data.meta, elements: data.scene.elements },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "save_drawing",
    {
      description:
        "Create or update a drawing inside the user's cloud S3 workspace.",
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
    async ({
      workspaceId,
      drawingId,
      title,
      elements,
    }): Promise<CallToolResult> => {
      let parsed: unknown[];
      try {
        const val = JSON.parse(elements);
        if (!Array.isArray(val)) throw new Error("Must be a JSON array");
        parsed = val.filter(
          (el: any) =>
            el && el.type !== "cameraUpdate" && el.type !== "restoreCheckpoint" && el.type !== "delete",
        );
      } catch (e) {
        return {
          content: [
            { type: "text", text: `Invalid elements JSON: ${(e as Error).message}` },
          ],
          isError: true,
        };
      }

      const index = await storage.ensureWorkspaces(userId);
      const targetWs = boundWorkspaceId
        ? boundWorkspaceId
        : workspaceId
          ? sanitizeId(workspaceId)
          : index.activeWorkspaceId;
      if (!targetWs) {
        return {
          content: [{ type: "text", text: "Invalid workspaceId" }],
          isError: true,
        };
      }

      if (drawingId) {
        const safeDwg = sanitizeId(drawingId);
        if (!safeDwg) {
          return {
            content: [{ type: "text", text: "Invalid drawingId" }],
            isError: true,
          };
        }
        const saved = await storage.saveDrawing(userId, targetWs, safeDwg, {
          title,
          elements: parsed,
        });
        if (!saved) {
          return {
            content: [{ type: "text", text: "Drawing or workspace not found" }],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ workspaceId: targetWs, drawing: saved }, null, 2),
            },
          ],
        };
      }

      const created = await storage.createDrawing(userId, targetWs, {
        title: title || "AI Diagram",
        elements: parsed,
      });
      if (!created) {
        return {
          content: [{ type: "text", text: "Workspace not found" }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ workspaceId: targetWs, drawing: created }, null, 2),
          },
        ],
      };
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
