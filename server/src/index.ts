import fs from "node:fs";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import {
  clearOAuthTxCookie,
  clearSessionCookie,
  generatePkce,
  readOAuthTxCookie,
  readSessionCookie,
  sanitizeId,
  setOAuthTxCookie,
  setSessionCookie,
  type SessionUser,
} from "./auth.js";
import { loadConfig } from "./config.js";
import {
  ensureValidDriveAccessToken,
  listGoogleDriveFiles,
  readGoogleDriveFile,
  saveFileToGoogleDrive,
} from "./drive.js";
import { createUserMcpServer } from "./mcp.js";
import {
  WorkspaceStorage,
  type SharePermission,
  type ShareRecord,
  type ShareScope,
  type ShareVisibility,
} from "./s3.js";

interface AuthenticatedRequest extends Request {
  user?: SessionUser;
}

function getBaseUrl(req: Request, configuredPublicUrl: string): string {
  if (configuredPublicUrl) {
    return configuredPublicUrl;
  }
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string"
      ? protoHeader.split(",")[0].trim()
      : req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return `${proto}://${host}`;
}

async function main() {
  const config = loadConfig();
  const storage = new WorkspaceStorage(config);
  const app = express();

  app.set("trust proxy", 1);
  app.use(express.json({ limit: "25mb" }));

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    next();
  });

  app.get("/api/health", async (_req, res) => {
    let s3Ok = false;
    let s3Error: string | undefined;
    try {
      s3Ok = await storage.checkHealth();
    } catch (err) {
      s3Error = err instanceof Error ? err.message : String(err);
    }
    const googleAuthConfigured = Boolean(
      config.googleClientId && config.googleClientSecret,
    );
    res.status(s3Ok ? 200 : 503).json({
      ok: s3Ok,
      s3Ok,
      s3Error,
      googleAuthConfigured,
      bucket: config.s3Bucket,
    });
  });

  const requireAuth = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ) => {
    const user = readSessionCookie(req, config.sessionSecret);
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    req.user = user;
    next();
  };

  app.get("/api/auth/google", (req, res) => {
    if (!config.googleClientId || !config.googleClientSecret) {
      res.status(503).json({
        error: "Google OAuth is not configured on this server.",
      });
      return;
    }

    const { state, codeVerifier, codeChallenge } = generatePkce();
    setOAuthTxCookie(
      req,
      res,
      { state, codeVerifier, mode: "login" },
      config.sessionSecret,
    );

    const baseUrl = getBaseUrl(req, config.publicUrl);
    const params = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: `${baseUrl}/api/auth/google/callback`,
      response_type: "code",
      scope: "openid email profile",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    });

    res.redirect(
      302,
      `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    );
  });

  app.get("/api/auth/google/drive", requireAuth, (req: AuthenticatedRequest, res) => {
    if (!config.googleClientId || !config.googleClientSecret) {
      res.status(503).json({
        error: "Google OAuth is not configured on this server.",
      });
      return;
    }

    const popup = req.query.popup === "1";
    const { state, codeVerifier, codeChallenge } = generatePkce();
    setOAuthTxCookie(
      req,
      res,
      { state, codeVerifier, mode: "drive", popup },
      config.sessionSecret,
    );

    const baseUrl = getBaseUrl(req, config.publicUrl);
    const params = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: `${baseUrl}/api/auth/google/callback`,
      response_type: "code",
      scope: "openid email profile https://www.googleapis.com/auth/drive.file",
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: "consent",
      login_hint: req.user!.email,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    res.redirect(
      302,
      `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    );
  });

  app.get("/api/auth/google/callback", async (req, res) => {
    try {
      const code = typeof req.query.code === "string" ? req.query.code : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      const oauthError =
        typeof req.query.error === "string" ? req.query.error : "";

      const tx = readOAuthTxCookie(req, config.sessionSecret);
      clearOAuthTxCookie(req, res);

      const finishDriveError = (reason: string) => {
        if (tx?.popup) {
          res.status(200).send(
            `<!doctype html><html><body><script>window.opener?.postMessage({type:"excalidraw_drive_error",error:${JSON.stringify(reason)}},window.location.origin);window.close();</script><p>Drive connection failed: ${reason}</p></body></html>`,
          );
          return;
        }
        res.redirect(302, `/?auth_error=${encodeURIComponent(reason)}`);
      };

      if (oauthError) {
        if (tx?.mode === "drive") {
          finishDriveError(oauthError);
          return;
        }
        res.redirect(302, `/?auth_error=${encodeURIComponent(oauthError)}`);
        return;
      }

      if (!tx || !code || !state || tx.state !== state) {
        res.redirect(302, "/?auth_error=invalid_state");
        return;
      }

      const baseUrl = getBaseUrl(req, config.publicUrl);
      const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: config.googleClientId,
          client_secret: config.googleClientSecret,
          redirect_uri: `${baseUrl}/api/auth/google/callback`,
          grant_type: "authorization_code",
          code_verifier: tx.codeVerifier,
        }),
      });

      if (!tokenResp.ok) {
        const detail = await tokenResp.text();
        console.error("Google token exchange failed:", detail);
        if (tx.mode === "drive") {
          finishDriveError("token_exchange_failed");
          return;
        }
        res.redirect(302, "/?auth_error=token_exchange_failed");
        return;
      }

      const tokens = (await tokenResp.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
      };
      if (!tokens.access_token) {
        if (tx.mode === "drive") {
          finishDriveError("missing_access_token");
          return;
        }
        res.redirect(302, "/?auth_error=missing_access_token");
        return;
      }

      if (tx.mode === "drive") {
        const sessionUser = readSessionCookie(req, config.sessionSecret);
        if (!sessionUser) {
          finishDriveError("session_expired");
          return;
        }
        const existingDrive = await storage.getDriveToken(sessionUser.id);
        await storage.saveDriveToken(sessionUser.id, {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token || existingDrive?.refreshToken,
          expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
          scope: tokens.scope || "",
          updatedAt: new Date().toISOString(),
        });

        if (tx.popup) {
          res.status(200).send(
            `<!doctype html><html><body><script>window.opener?.postMessage({type:"excalidraw_drive_connected"},window.location.origin);window.close();</script><p>Google Drive connected! You can close this window.</p></body></html>`,
          );
          return;
        }
        res.redirect(302, "/?drive_connected=1");
        return;
      }

      const userResp = await fetch(
        "https://openidconnect.googleapis.com/v1/userinfo",
        {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        },
      );

      if (!userResp.ok) {
        res.redirect(302, "/?auth_error=userinfo_failed");
        return;
      }

      const profile = (await userResp.json()) as {
        sub?: string;
        email?: string;
        email_verified?: boolean;
        name?: string;
        picture?: string;
      };

      const userId = profile.sub ? sanitizeId(`google_${profile.sub}`) : null;
      if (!userId || !profile.email || profile.email_verified === false) {
        res.redirect(302, "/?auth_error=unverified_email");
        return;
      }

      const sessionUser: SessionUser = {
        id: userId,
        email: profile.email,
        name: profile.name || profile.email.split("@")[0],
        picture: profile.picture || "",
      };

      await storage.upsertUserProfile(sessionUser);
      await storage.ensureWorkspaces(sessionUser.id);
      setSessionCookie(req, res, sessionUser, config.sessionSecret);
      res.redirect(302, "/");
    } catch (err) {
      console.error("Google OAuth callback error:", err);
      res.redirect(302, "/?auth_error=callback_error");
    }
  });

  app.get("/api/auth/me", (req, res) => {
    const user = readSessionCookie(req, config.sessionSecret);
    if (!user) {
      res.status(401).json({ authenticated: false });
      return;
    }
    res.json({ authenticated: true, user });
  });

  app.post("/api/auth/logout", (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // ===========================================================================
  // Google Drive integration endpoints
  // ===========================================================================
  app.get(
    "/api/drive/status",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const token = await ensureValidDriveAccessToken(
          config,
          storage,
          req.user!.id,
        );
        res.json({ connected: Boolean(token) });
      } catch (err) {
        console.error("GET /api/drive/status error:", err);
        res.json({ connected: false });
      }
    },
  );

  app.post(
    "/api/drive/save",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const accessToken = await ensureValidDriveAccessToken(
          config,
          storage,
          req.user!.id,
        );
        if (!accessToken) {
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive permission is not connected yet.",
          });
          return;
        }
        const fileName =
          typeof req.body?.fileName === "string"
            ? req.body.fileName
            : "Untitled";
        const content =
          typeof req.body?.content === "string" ? req.body.content : "";
        if (!content) {
          res.status(400).json({ error: "content is required" });
          return;
        }
        const uploaded = await saveFileToGoogleDrive(
          accessToken,
          fileName,
          content,
        );
        res.json(uploaded);
      } catch (err: any) {
        if (err?.status === 401 || err?.status === 403) {
          await storage.deleteDriveToken(req.user!.id).catch(() => {});
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive authorization expired. Please reconnect.",
          });
          return;
        }
        console.error("POST /api/drive/save error:", err);
        res.status(500).json({ error: "Failed to save to Google Drive" });
      }
    },
  );

  app.post(
    "/api/drive/disconnect",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      await storage.deleteDriveToken(req.user!.id).catch(() => {});
      res.json({ ok: true });
    },
  );

  app.get(
    "/api/drive/picker-config",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const accessToken = await ensureValidDriveAccessToken(
          config,
          storage,
          req.user!.id,
        );
        if (!accessToken) {
          res.status(403).json({
            connected: false,
            needsDriveAuth: true,
            error: "Google Drive is not connected yet.",
          });
          return;
        }
        const appId = config.googleClientId.split("-")[0] || "";
        const developerKey = config.googlePickerApiKey || "";
        res.json({
          connected: true,
          pickerConfigured: Boolean(developerKey && appId),
          accessToken,
          developerKey,
          appId,
        });
      } catch (err) {
        console.error("GET /api/drive/picker-config error:", err);
        res.status(500).json({ error: "Failed to load Google Picker config" });
      }
    },
  );

  app.get(
    "/api/drive/files",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const accessToken = await ensureValidDriveAccessToken(
          config,
          storage,
          req.user!.id,
        );
        if (!accessToken) {
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive is not connected yet.",
          });
          return;
        }
        const files = await listGoogleDriveFiles(accessToken);
        res.json({ files });
      } catch (err: any) {
        if (err?.status === 401 || err?.status === 403) {
          await storage.deleteDriveToken(req.user!.id).catch(() => {});
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive authorization expired. Please reconnect.",
          });
          return;
        }
        console.error("GET /api/drive/files error:", err);
        res.status(500).json({ error: "Failed to list Google Drive files" });
      }
    },
  );

  app.get(
    "/api/drive/files/:fileId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const fileId = sanitizeId(String(req.params.fileId ?? ""));
        if (!fileId) {
          res.status(400).json({ error: "Invalid Drive file ID" });
          return;
        }
        const accessToken = await ensureValidDriveAccessToken(
          config,
          storage,
          req.user!.id,
        );
        if (!accessToken) {
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive is not connected yet.",
          });
          return;
        }
        const file = await readGoogleDriveFile(accessToken, fileId);
        res.json(file);
      } catch (err: any) {
        if (err?.status === 401 || err?.status === 403) {
          await storage.deleteDriveToken(req.user!.id).catch(() => {});
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive authorization expired. Please reconnect.",
          });
          return;
        }
        console.error("GET /api/drive/files/:fileId error:", err);
        res.status(500).json({ error: "Failed to load Google Drive file" });
      }
    },
  );

  // ===========================================================================
  // Per-user MCP keys & Streamable HTTP MCP endpoints
  // ===========================================================================
  app.get(
    "/api/mcp-keys",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const keys = await storage.listMcpKeys(req.user!.id);
        res.json({ keys });
      } catch (err) {
        console.error("GET /api/mcp-keys error:", err);
        res.status(500).json({ error: "Failed to list MCP keys" });
      }
    },
  );

  app.post(
    "/api/mcp-keys",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const name = typeof req.body?.name === "string" ? req.body.name : "";
        const workspaceId =
          typeof req.body?.workspaceId === "string" && req.body.workspaceId
            ? req.body.workspaceId
            : null;
        const { meta, rawToken } = await storage.createMcpKey(
          req.user!.id,
          name,
          workspaceId,
        );
        const baseUrl = getBaseUrl(req, config.publicUrl);
        res.status(201).json({
          meta,
          rawToken,
          mcpUrl: `${baseUrl}/api/mcp/${rawToken}`,
        });
      } catch (err) {
        console.error("POST /api/mcp-keys error:", err);
        res.status(500).json({ error: "Failed to create MCP key" });
      }
    },
  );

  app.delete(
    "/api/mcp-keys/:keyId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const keyId = sanitizeId(String(req.params.keyId ?? ""));
        if (!keyId) {
          res.status(400).json({ error: "Invalid keyId" });
          return;
        }
        const keys = await storage.revokeMcpKey(req.user!.id, keyId);
        res.json({ keys });
      } catch (err) {
        console.error("DELETE /api/mcp-keys error:", err);
        res.status(500).json({ error: "Failed to revoke MCP key" });
      }
    },
  );

  const handleUserMcp = async (req: Request, res: Response) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id",
    );
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    const pathToken =
      typeof req.params.token === "string" ? req.params.token : "";
    const authHeader = req.headers.authorization ?? "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const queryToken =
      typeof req.query.token === "string" ? req.query.token : "";
    const rawToken = pathToken || bearerToken || queryToken;

    const record = await storage.resolveMcpToken(rawToken);
    if (!record) {
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Invalid or revoked MCP token" },
        id: null,
      });
      return;
    }

    const server = createUserMcpServer(
      storage,
      record.userId,
      record.workspaceId,
      getBaseUrl(req, config.publicUrl),
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("Per-user MCP error:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP error" },
          id: null,
        });
      }
    }
  };

  app.all("/api/mcp/:token", handleUserMcp);
  app.all("/api/mcp", handleUserMcp);

  // ===========================================================================
  // User Workspaces & Drawings CRUD
  // ===========================================================================
  app.get(
    "/api/workspaces",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const index = await storage.ensureWorkspaces(req.user!.id);
        res.json(index);
      } catch (err) {
        console.error("GET /api/workspaces error:", err);
        res.status(500).json({ error: "Failed to load workspaces" });
      }
    },
  );

  app.post(
    "/api/workspaces",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const name = typeof req.body?.name === "string" ? req.body.name : "";
        const result = await storage.createWorkspace(req.user!.id, name);
        res.status(201).json(result);
      } catch (err) {
        console.error("POST /api/workspaces error:", err);
        res.status(500).json({ error: "Failed to create workspace" });
      }
    },
  );

  app.patch(
    "/api/workspaces/:workspaceId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        if (!wsId) {
          res.status(400).json({ error: "Invalid workspace ID" });
          return;
        }
        const index = await storage.updateWorkspace(req.user!.id, wsId, {
          name: typeof req.body?.name === "string" ? req.body.name : undefined,
          setActive: Boolean(req.body?.setActive),
        });
        if (!index) {
          res.status(404).json({ error: "Workspace not found" });
          return;
        }
        res.json(index);
      } catch (err) {
        console.error("PATCH /api/workspaces error:", err);
        res.status(500).json({ error: "Failed to update workspace" });
      }
    },
  );

  app.delete(
    "/api/workspaces/:workspaceId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        if (!wsId) {
          res.status(400).json({ error: "Invalid workspace ID" });
          return;
        }
        const result = await storage.deleteWorkspace(req.user!.id, wsId);
        if (!result.ok) {
          res.status(400).json({ error: result.reason });
          return;
        }
        res.json(result.index);
      } catch (err) {
        console.error("DELETE /api/workspaces error:", err);
        res.status(500).json({ error: "Failed to delete workspace" });
      }
    },
  );

  app.get(
    "/api/workspaces/:workspaceId/drawings",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        if (!wsId) {
          res.status(400).json({ error: "Invalid workspace ID" });
          return;
        }
        const index = await storage.listDrawings(req.user!.id, wsId);
        if (!index) {
          res.status(404).json({ error: "Workspace not found" });
          return;
        }
        res.json(index);
      } catch (err) {
        console.error("GET /drawings error:", err);
        res.status(500).json({ error: "Failed to list drawings" });
      }
    },
  );

  app.post(
    "/api/workspaces/:workspaceId/drawings",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        if (!wsId) {
          res.status(400).json({ error: "Invalid workspace ID" });
          return;
        }
        const meta = await storage.createDrawing(req.user!.id, wsId, {
          title:
            typeof req.body?.title === "string" ? req.body.title : undefined,
          elements: Array.isArray(req.body?.elements)
            ? req.body.elements
            : undefined,
          appState:
            req.body?.appState && typeof req.body.appState === "object"
              ? req.body.appState
              : undefined,
          files:
            req.body?.files && typeof req.body.files === "object"
              ? req.body.files
              : undefined,
        });
        if (!meta) {
          res.status(404).json({ error: "Workspace not found" });
          return;
        }
        res.status(201).json(meta);
      } catch (err) {
        console.error("POST /drawings error:", err);
        res.status(500).json({ error: "Failed to create drawing" });
      }
    },
  );

  app.get(
    "/api/workspaces/:workspaceId/drawings/:drawingId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        if (!wsId || !drawingId) {
          res.status(400).json({ error: "Invalid ID" });
          return;
        }
        const data = await storage.getDrawing(req.user!.id, wsId, drawingId);
        if (!data) {
          res.status(404).json({ error: "Drawing not found" });
          return;
        }
        res.json(data);
      } catch (err) {
        console.error("GET /drawing error:", err);
        res.status(500).json({ error: "Failed to load drawing" });
      }
    },
  );

  app.put(
    "/api/workspaces/:workspaceId/drawings/:drawingId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        if (!wsId || !drawingId) {
          res.status(400).json({ error: "Invalid ID" });
          return;
        }
        if (!Array.isArray(req.body?.elements)) {
          res.status(400).json({ error: "elements array is required" });
          return;
        }
        const meta = await storage.saveDrawing(req.user!.id, wsId, drawingId, {
          title:
            typeof req.body?.title === "string" ? req.body.title : undefined,
          elements: req.body.elements,
          appState:
            req.body?.appState && typeof req.body.appState === "object"
              ? req.body.appState
              : {},
          files:
            req.body?.files && typeof req.body.files === "object"
              ? req.body.files
              : undefined,
          thumbnailDataUrl:
            typeof req.body?.thumbnailDataUrl === "string"
              ? req.body.thumbnailDataUrl
              : undefined,
        });
        if (!meta) {
          res.status(404).json({ error: "Drawing not found" });
          return;
        }
        res.json(meta);
      } catch (err) {
        console.error("PUT /drawing error:", err);
        res.status(500).json({ error: "Failed to save drawing" });
      }
    },
  );

  app.get(
    "/api/workspaces/:workspaceId/drawings/:drawingId/preview",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        if (!wsId || !drawingId) {
          res.status(400).json({ error: "Invalid ID" });
          return;
        }
        const preview = await storage.getDrawingPreview(
          req.user!.id,
          wsId,
          drawingId,
        );
        if (!preview) {
          res.status(404).json({ error: "Drawing not found" });
          return;
        }
        res.setHeader("Content-Type", preview.contentType);
        res.setHeader("Cache-Control", "private, max-age=30");
        res.send(preview.body);
      } catch (err) {
        console.error("GET /preview error:", err);
        res.status(500).json({ error: "Failed to load drawing preview" });
      }
    },
  );

  app.patch(
    "/api/workspaces/:workspaceId/drawings/:drawingId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        const title = typeof req.body?.title === "string" ? req.body.title : "";
        if (!wsId || !drawingId || !title.trim()) {
          res.status(400).json({ error: "Invalid input" });
          return;
        }
        const meta = await storage.renameDrawing(
          req.user!.id,
          wsId,
          drawingId,
          title,
        );
        if (!meta) {
          res.status(404).json({ error: "Drawing not found" });
          return;
        }
        res.json(meta);
      } catch (err) {
        console.error("PATCH /drawing error:", err);
        res.status(500).json({ error: "Failed to rename drawing" });
      }
    },
  );

  app.delete(
    "/api/workspaces/:workspaceId/drawings/:drawingId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        if (!wsId || !drawingId) {
          res.status(400).json({ error: "Invalid ID" });
          return;
        }
        const result = await storage.deleteDrawing(
          req.user!.id,
          wsId,
          drawingId,
        );
        if (!result.ok) {
          res.status(400).json({ error: result.reason });
          return;
        }
        res.json(result.index);
      } catch (err) {
        console.error("DELETE /drawing error:", err);
        res.status(500).json({ error: "Failed to delete drawing" });
      }
    },
  );

  app.post(
    "/api/workspaces/:workspaceId/drawings/:drawingId/move",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        const targetWorkspaceId = sanitizeId(
          String(req.body?.targetWorkspaceId ?? ""),
        );
        if (!wsId || !drawingId || !targetWorkspaceId) {
          res.status(400).json({ error: "Invalid workspace or drawing ID" });
          return;
        }
        const result = await storage.moveDrawing(
          req.user!.id,
          wsId,
          drawingId,
          targetWorkspaceId,
        );
        if (!result.ok) {
          res.status(400).json({ error: result.reason });
          return;
        }
        res.json(result);
      } catch (err) {
        console.error("POST /drawing/move error:", err);
        res.status(500).json({ error: "Failed to move drawing" });
      }
    },
  );

  app.post(
    "/api/workspaces/:workspaceId/drawings/:drawingId/duplicate",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const wsId = sanitizeId(String(req.params.workspaceId ?? ""));
        const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
        const targetWorkspaceId =
          typeof req.body?.targetWorkspaceId === "string" &&
          req.body.targetWorkspaceId
            ? sanitizeId(req.body.targetWorkspaceId) ?? undefined
            : undefined;
        const title =
          typeof req.body?.title === "string" ? req.body.title : undefined;
        if (!wsId || !drawingId) {
          res.status(400).json({ error: "Invalid ID" });
          return;
        }
        const result = await storage.duplicateDrawing(
          req.user!.id,
          wsId,
          drawingId,
          { targetWorkspaceId, title },
        );
        if (!result.ok) {
          res.status(400).json({ error: result.reason });
          return;
        }
        res.status(201).json(result);
      } catch (err) {
        console.error("POST /drawing/duplicate error:", err);
        res.status(500).json({ error: "Failed to duplicate drawing" });
      }
    },
  );

  // ===========================================================================
  // Granular Sharing endpoints (Workspace / Page, Public / Invited Emails)
  // ===========================================================================
  const toPublicShareView = (share: ShareRecord, viewerEmail?: string | null) => {
    const isOwner =
      Boolean(viewerEmail) &&
      viewerEmail!.toLowerCase() === share.ownerEmail.toLowerCase();
    return {
      id: share.id,
      ownerName: share.ownerName,
      ownerEmail: share.ownerEmail,
      scope: share.scope,
      workspaceName: share.workspaceName,
      drawingId: share.drawingId,
      drawingTitle: share.drawingTitle,
      visibility: share.visibility,
      permission: share.permission,
      isOwner,
      createdAt: share.createdAt,
      updatedAt: share.updatedAt,
    };
  };

  const authorizeSharedAccess = (
    req: Request,
    res: Response,
    share: ShareRecord,
  ): { user: SessionUser | null } | null => {
    const user = readSessionCookie(req, config.sessionSecret);
    if (share.visibility === "public") {
      return { user };
    }
    if (!user) {
      res.status(401).json({
        needsAuth: true,
        error: "Sign in with Google to access this private shared link.",
      });
      return null;
    }
    const email = user.email.trim().toLowerCase();
    const isOwner = email === share.ownerEmail.trim().toLowerCase();
    const isInvited = share.allowedEmails.includes(email);
    if (!isOwner && !isInvited) {
      res.status(403).json({
        forbidden: true,
        currentEmail: user.email,
        error: `Account ${user.email} is not invited to this shared link.`,
      });
      return null;
    }
    return { user };
  };

  app.get(
    "/api/shares",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const shares = await storage.listShares(req.user!.id);
        const baseUrl = getBaseUrl(req, config.publicUrl);
        res.json({
          shares: shares.map((s) => ({
            ...s,
            shareUrl: `${baseUrl}/?share=${encodeURIComponent(s.id)}`,
          })),
        });
      } catch (err) {
        console.error("GET /api/shares error:", err);
        res.status(500).json({ error: "Failed to list shares" });
      }
    },
  );

  app.post(
    "/api/shares",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const scope: ShareScope =
          req.body?.scope === "workspace" ? "workspace" : "drawing";
        const workspaceId = sanitizeId(String(req.body?.workspaceId ?? ""));
        const drawingId =
          typeof req.body?.drawingId === "string"
            ? sanitizeId(req.body.drawingId)
            : null;
        const visibility: ShareVisibility =
          req.body?.visibility === "restricted" ? "restricted" : "public";
        const permission: SharePermission =
          req.body?.permission === "edit" ? "edit" : "view";
        const allowedEmails = Array.isArray(req.body?.allowedEmails)
          ? (req.body.allowedEmails as string[])
          : [];

        if (!workspaceId) {
          res.status(400).json({ error: "workspaceId is required" });
          return;
        }
        if (scope === "drawing" && !drawingId) {
          res
            .status(400)
            .json({ error: "drawingId is required when sharing a page" });
          return;
        }
        if (visibility === "restricted" && allowedEmails.length === 0) {
          res.status(400).json({
            error: "Add at least one invited email for specific-people share",
          });
          return;
        }

        const record = await storage.createShare(req.user!, {
          scope,
          workspaceId,
          drawingId,
          visibility,
          permission,
          allowedEmails,
        });
        if (!record) {
          res.status(404).json({ error: "Workspace or drawing not found" });
          return;
        }
        const baseUrl = getBaseUrl(req, config.publicUrl);
        res.status(201).json({
          share: {
            ...record,
            shareUrl: `${baseUrl}/?share=${encodeURIComponent(record.id)}`,
          },
        });
      } catch (err) {
        console.error("POST /api/shares error:", err);
        res.status(500).json({ error: "Failed to create share link" });
      }
    },
  );

  app.patch(
    "/api/shares/:shareId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const shareId = sanitizeId(String(req.params.shareId ?? ""));
        if (!shareId) {
          res.status(400).json({ error: "Invalid shareId" });
          return;
        }
        const patch: {
          scope?: ShareScope;
          drawingId?: string | null;
          visibility?: ShareVisibility;
          permission?: SharePermission;
          allowedEmails?: string[];
        } = {};
        if (req.body?.scope === "workspace" || req.body?.scope === "drawing") {
          patch.scope = req.body.scope;
        }
        if (typeof req.body?.drawingId === "string") {
          patch.drawingId = sanitizeId(req.body.drawingId);
        }
        if (
          req.body?.visibility === "public" ||
          req.body?.visibility === "restricted"
        ) {
          patch.visibility = req.body.visibility;
        }
        if (req.body?.permission === "view" || req.body?.permission === "edit") {
          patch.permission = req.body.permission;
        }
        if (Array.isArray(req.body?.allowedEmails)) {
          patch.allowedEmails = req.body.allowedEmails as string[];
        }
        if (
          patch.visibility === "restricted" &&
          Array.isArray(patch.allowedEmails) &&
          patch.allowedEmails.length === 0
        ) {
          res.status(400).json({
            error: "Add at least one invited email for specific-people share",
          });
          return;
        }

        const updated = await storage.updateShare(req.user!.id, shareId, patch);
        if (!updated) {
          res.status(404).json({ error: "Share not found" });
          return;
        }
        const baseUrl = getBaseUrl(req, config.publicUrl);
        res.json({
          share: {
            ...updated,
            shareUrl: `${baseUrl}/?share=${encodeURIComponent(updated.id)}`,
          },
        });
      } catch (err) {
        console.error("PATCH /api/shares/:shareId error:", err);
        res.status(500).json({ error: "Failed to update share" });
      }
    },
  );

  app.delete(
    "/api/shares/:shareId",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const shareId = sanitizeId(String(req.params.shareId ?? ""));
        if (!shareId) {
          res.status(400).json({ error: "Invalid shareId" });
          return;
        }
        const shares = await storage.deleteShare(req.user!.id, shareId);
        const baseUrl = getBaseUrl(req, config.publicUrl);
        res.json({
          shares: shares.map((s) => ({
            ...s,
            shareUrl: `${baseUrl}/?share=${encodeURIComponent(s.id)}`,
          })),
        });
      } catch (err) {
        console.error("DELETE /api/shares/:shareId error:", err);
        res.status(500).json({ error: "Failed to revoke share" });
      }
    },
  );

  app.get("/api/shared/:shareId", async (req, res) => {
    try {
      const shareId = sanitizeId(String(req.params.shareId ?? ""));
      if (!shareId) {
        res.status(404).json({ error: "Share link not found" });
        return;
      }
      const share = await storage.getShare(shareId);
      if (!share) {
        res.status(404).json({ error: "Share link not found or revoked" });
        return;
      }
      const access = authorizeSharedAccess(req, res, share);
      if (!access) {
        return;
      }

      const workspacesIndex = await storage.ensureWorkspaces(share.ownerUserId);
      const wsMeta = workspacesIndex.workspaces.find(
        (w) => w.id === share.workspaceId,
      );
      if (!wsMeta) {
        res.status(404).json({ error: "Shared workspace no longer exists" });
        return;
      }

      const drawingsIndex = await storage.listDrawings(
        share.ownerUserId,
        share.workspaceId,
      );
      const allDrawings = drawingsIndex?.drawings ?? [];

      if (share.scope === "drawing") {
        const target = share.drawingId
          ? allDrawings.find((d) => d.id === share.drawingId)
          : undefined;
        if (!target) {
          res.status(404).json({ error: "Shared drawing no longer exists" });
          return;
        }
        const initialDrawing = await storage.getDrawing(
          share.ownerUserId,
          share.workspaceId,
          target.id,
        );
        res.json({
          share: {
            ...toPublicShareView(share, access.user?.email),
            workspaceName: wsMeta.name,
            drawingTitle: target.title,
          },
          drawings: [target],
          initialDrawing,
        });
        return;
      }

      const requestedDwgId =
        typeof req.query.drawingId === "string"
          ? sanitizeId(req.query.drawingId)
          : null;
      const targetMeta =
        (requestedDwgId && allDrawings.find((d) => d.id === requestedDwgId)) ||
        allDrawings[0] ||
        null;
      const initialDrawing = targetMeta
        ? await storage.getDrawing(
            share.ownerUserId,
            share.workspaceId,
            targetMeta.id,
          )
        : null;

      res.json({
        share: {
          ...toPublicShareView(share, access.user?.email),
          workspaceName: wsMeta.name,
        },
        drawings: allDrawings,
        initialDrawing,
      });
    } catch (err) {
      console.error("GET /api/shared/:shareId error:", err);
      res.status(500).json({ error: "Failed to load shared content" });
    }
  });

  app.get("/api/shared/:shareId/drawings/:drawingId", async (req, res) => {
    try {
      const shareId = sanitizeId(String(req.params.shareId ?? ""));
      const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
      if (!shareId || !drawingId) {
        res.status(400).json({ error: "Invalid ID" });
        return;
      }
      const share = await storage.getShare(shareId);
      if (!share) {
        res.status(404).json({ error: "Share link not found or revoked" });
        return;
      }
      const access = authorizeSharedAccess(req, res, share);
      if (!access) {
        return;
      }
      if (share.scope === "drawing" && share.drawingId !== drawingId) {
        res.status(403).json({ error: "Drawing is outside this share scope" });
        return;
      }
      const data = await storage.getDrawing(
        share.ownerUserId,
        share.workspaceId,
        drawingId,
      );
      if (!data) {
        res.status(404).json({ error: "Drawing not found" });
        return;
      }
      res.json(data);
    } catch (err) {
      console.error("GET /api/shared/:shareId/drawings/:drawingId error:", err);
      res.status(500).json({ error: "Failed to load shared drawing" });
    }
  });

  app.put("/api/shared/:shareId/drawings/:drawingId", async (req, res) => {
    try {
      const shareId = sanitizeId(String(req.params.shareId ?? ""));
      const drawingId = sanitizeId(String(req.params.drawingId ?? ""));
      if (!shareId || !drawingId) {
        res.status(400).json({ error: "Invalid ID" });
        return;
      }
      const share = await storage.getShare(shareId);
      if (!share) {
        res.status(404).json({ error: "Share link not found or revoked" });
        return;
      }
      const access = authorizeSharedAccess(req, res, share);
      if (!access) {
        return;
      }
      if (share.permission !== "edit") {
        res.status(403).json({ error: "This share link is view-only" });
        return;
      }
      if (share.scope === "drawing" && share.drawingId !== drawingId) {
        res.status(403).json({ error: "Drawing is outside this share scope" });
        return;
      }

      const elements = Array.isArray(req.body?.elements)
        ? (req.body.elements as unknown[])
        : [];
      const appState =
        req.body?.appState && typeof req.body.appState === "object"
          ? (req.body.appState as Record<string, unknown>)
          : undefined;
      const files =
        req.body?.files && typeof req.body.files === "object"
          ? (req.body.files as Record<string, unknown>)
          : undefined;
      const title =
        typeof req.body?.title === "string" ? req.body.title : undefined;

      const meta = await storage.saveDrawing(
        share.ownerUserId,
        share.workspaceId,
        drawingId,
        { title, elements, appState, files },
      );
      if (!meta) {
        res.status(404).json({ error: "Drawing not found" });
        return;
      }
      res.json(meta);
    } catch (err) {
      console.error("PUT /api/shared/:shareId/drawings/:drawingId error:", err);
      res.status(500).json({ error: "Failed to save shared drawing" });
    }
  });

  app.post("/api/shared/:shareId/drawings", async (req, res) => {
    try {
      const shareId = sanitizeId(String(req.params.shareId ?? ""));
      if (!shareId) {
        res.status(400).json({ error: "Invalid shareId" });
        return;
      }
      const share = await storage.getShare(shareId);
      if (!share) {
        res.status(404).json({ error: "Share link not found or revoked" });
        return;
      }
      const access = authorizeSharedAccess(req, res, share);
      if (!access) {
        return;
      }
      if (share.scope !== "workspace" || share.permission !== "edit") {
        res.status(403).json({
          error: "Creating new pages requires an editable workspace share",
        });
        return;
      }
      const title = typeof req.body?.title === "string" ? req.body.title : "";
      const elements = Array.isArray(req.body?.elements)
        ? (req.body.elements as unknown[])
        : [];
      const appState =
        req.body?.appState && typeof req.body.appState === "object"
          ? (req.body.appState as Record<string, unknown>)
          : undefined;
      const files =
        req.body?.files && typeof req.body.files === "object"
          ? (req.body.files as Record<string, unknown>)
          : undefined;
      const meta = await storage.createDrawing(
        share.ownerUserId,
        share.workspaceId,
        { title, elements, appState, files },
      );
      if (!meta) {
        res.status(404).json({ error: "Shared workspace not found" });
        return;
      }
      res.status(201).json(meta);
    } catch (err) {
      console.error("POST /api/shared/:shareId/drawings error:", err);
      res.status(500).json({ error: "Failed to create shared page" });
    }
  });

  if (config.staticDir && fs.existsSync(config.staticDir)) {
    app.use(
      "/assets",
      express.static(path.join(config.staticDir, "assets"), {
        maxAge: "1y",
        immutable: true,
        fallthrough: false,
      }),
    );
    app.use(
      express.static(config.staticDir, {
        index: false,
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            base === "index.html" ||
            base === "sw.js" ||
            base === "service-worker.js" ||
            base === "registerSW.js" ||
            base === "manifest.webmanifest"
          ) {
            res.setHeader(
              "Cache-Control",
              "no-cache, no-store, must-revalidate",
            );
          }
        },
      }),
    );
    app.use(
      "/assets",
      (
        err: any,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(err?.status || 404).end();
      },
    );
    app.get("/{*splat}", (req, res, next) => {
      if (req.path.startsWith("/api/")) {
        next();
        return;
      }
      if (
        req.path.startsWith("/assets/") ||
        /\.(js|css|map|woff2|png|svg|ico|webp|json|wasm)$/i.test(req.path)
      ) {
        res.status(404).end();
        return;
      }
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(config.staticDir, "index.html"));
    });
  }

  app.listen(config.port, config.host, () => {
    console.log(
      `Excalidraw cloud server listening on http://${config.host}:${config.port}`,
    );
  });
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
