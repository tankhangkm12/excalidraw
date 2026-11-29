import fs from "node:fs";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import {
  clearOAuthTxCookie,
  clearSessionCookie,
  generatePkce,
  readOAuthTxCookie,
  readSessionCookie,
  sanitizeId,
  setOAuthTxCookie,
  setSessionCookie,
  timingSafeStringEqual,
  type SessionUser,
} from "./auth.js";
import { loadConfig } from "./config.js";
import {
  DriveApiError,
  ensureValidDriveAccessToken,
  isDriveAuthRevokedError,
  listGoogleDriveFiles,
  readGoogleDriveFile,
  revokeGoogleDriveToken,
  saveFileToGoogleDrive,
} from "./drive.js";
import { createUserMcpServer } from "./mcp.js";
import {
  StorageError,
  WorkspaceStorage,
  type SharePermission,
  type ShareRecord,
  type ShareScope,
  type ShareVisibility,
} from "./s3.js";

interface AuthenticatedRequest extends Request {
  user?: SessionUser;
}

const ALLOWED_OAUTH_ERRORS = new Set([
  "access_denied",
  "temporarily_unavailable",
  "server_error",
  "invalid_request",
  "unauthorized_client",
  "unsupported_response_type",
  "invalid_scope",
  "interaction_required",
  "login_required",
  "consent_required",
  "token_exchange_failed",
  "missing_access_token",
  "session_expired",
  "invalid_state",
  "account_mismatch",
  "missing_drive_scope",
]);

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function getBaseUrl(req: Request, configuredPublicUrl: string): string {
  if (configuredPublicUrl) {
    return configuredPublicUrl;
  }
  const proto = req.protocol === "http" ? "http" : "https";
  const host = req.get("host") || "localhost";
  return `${proto}://${host}`;
}

function createRateLimiter(opts: {
  windowMs: number;
  max: number;
  message: string;
}) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets) {
      if (now >= entry.resetAt) {
        buckets.delete(key);
      }
    }
  }, Math.max(30_000, opts.windowMs));
  cleanupTimer.unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const cur = buckets.get(ip);
    if (!cur || now >= cur.resetAt) {
      buckets.set(ip, { count: 1, resetAt: now + opts.windowMs });
      next();
      return;
    }
    if (cur.count >= opts.max) {
      res.setHeader(
        "Retry-After",
        String(Math.max(1, Math.ceil((cur.resetAt - now) / 1000))),
      );
      res.status(429).json({ error: opts.message });
      return;
    }
    cur.count += 1;
    next();
  };
}

const createShareSchema = z.object({
  scope: z.enum(["drawing", "workspace"]),
  workspaceId: z.string().min(1),
  drawingId: z.string().nullable().optional(),
  visibility: z.enum(["public", "restricted"]),
  permission: z.enum(["view", "edit"]),
  allowedEmails: z.array(z.string()).optional(),
});

const patchShareSchema = z.object({
  scope: z.enum(["drawing", "workspace"]).optional(),
  drawingId: z.string().nullable().optional(),
  visibility: z.enum(["public", "restricted"]).optional(),
  permission: z.enum(["view", "edit"]).optional(),
  allowedEmails: z.array(z.string()).optional(),
});

async function main() {
  const config = loadConfig();
  const storage = new WorkspaceStorage(config);
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  const defaultJsonParser = express.json({ limit: "256kb" });
  const largeJsonParser = express.json({ limit: "25mb" });
  const mcpJsonParser = express.json({ limit: "6mb" });

  // Apply route-scoped JSON limits cleanly instead of global 25mb
  app.use((req, res, next) => {
    const p = req.path;
    if (p.startsWith("/api/mcp")) {
      mcpJsonParser(req, res, next);
      return;
    }
    if (
      (req.method === "POST" || req.method === "PUT") &&
      (p === "/api/drive/save" ||
        /^\/api\/workspaces\/[^/]+\/drawings(\/[^/]+)?$/.test(p) ||
        /^\/api\/shared\/[^/]+\/drawings(\/[^/]+)?$/.test(p))
    ) {
      largeJsonParser(req, res, next);
      return;
    }
    defaultJsonParser(req, res, next);
  });

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    if (config.publicUrl.startsWith("https://") || req.secure) {
      res.setHeader(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains",
      );
    }
    if (req.path.startsWith("/api/")) {
      res.setHeader("Cache-Control", "no-store");
    }
    next();
  });

  // CSRF defense-in-depth on state-changing cookie-authenticated routes
  app.use((req, res, next) => {
    if (
      req.method === "GET" ||
      req.method === "HEAD" ||
      req.method === "OPTIONS"
    ) {
      next();
      return;
    }
    // MCP (Bearer/token auth) and public shared links (explicit shareId auth) bypass cookie CSRF origin lock
    if (
      req.path.startsWith("/api/mcp") ||
      req.path.startsWith("/api/shared/")
    ) {
      next();
      return;
    }
    if (!req.path.startsWith("/api/")) {
      next();
      return;
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite === "cross-site") {
      res.status(403).json({ error: "Cross-site state mutation rejected" });
      return;
    }
    const originHeader = req.headers.origin;
    if (typeof originHeader === "string" && originHeader) {
      const expectedOrigin = new URL(getBaseUrl(req, config.publicUrl)).origin;
      if (originHeader !== expectedOrigin) {
        res.status(403).json({ error: "Origin mismatch" });
        return;
      }
    }
    next();
  });

  const authRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: "Too many auth requests, please slow down.",
  });
  const mcpRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 180,
    message: "Too many MCP requests, please slow down.",
  });
  const shareRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 180,
    message: "Too many share requests, please slow down.",
  });
  const driveRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 120,
    message: "Too many Drive requests, please slow down.",
  });

  app.get("/api/health", async (_req, res) => {
    let s3Ok = false;
    try {
      s3Ok = await storage.checkHealth();
    } catch (err) {
      console.error("Health check S3 probe failed:", err);
    }
    const googleAuthConfigured = Boolean(
      config.googleClientId && config.googleClientSecret,
    );
    res.status(s3Ok ? 200 : 503).json({
      ok: s3Ok,
      s3Ok,
      googleAuthConfigured,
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

  app.get("/api/auth/google", authRateLimit, (req, res) => {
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
      config.publicUrl,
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

  app.get(
    "/api/auth/google/drive",
    authRateLimit,
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      if (!config.googleClientId || !config.googleClientSecret) {
        res.status(503).json({
          error: "Google OAuth is not configured on this server.",
        });
        return;
      }

      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite === "cross-site") {
        res.status(403).send("Cross-site Drive authorization blocked.");
        return;
      }

      const popup = req.query.popup === "1";
      const { state, codeVerifier, codeChallenge } = generatePkce();
      setOAuthTxCookie(
        req,
        res,
        { state, codeVerifier, mode: "drive", popup, userId: req.user!.id },
        config.sessionSecret,
        config.publicUrl,
      );

      const baseUrl = getBaseUrl(req, config.publicUrl);
      const params = new URLSearchParams({
        client_id: config.googleClientId,
        redirect_uri: `${baseUrl}/api/auth/google/callback`,
        response_type: "code",
        scope:
          "openid email profile https://www.googleapis.com/auth/drive.file",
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
    },
  );

  app.get("/api/auth/google/callback", authRateLimit, async (req, res) => {
    try {
      const code = typeof req.query.code === "string" ? req.query.code : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      const rawOauthError =
        typeof req.query.error === "string" ? req.query.error : "";
      const safeOauthError = ALLOWED_OAUTH_ERRORS.has(rawOauthError)
        ? rawOauthError
        : "oauth_error";

      const tx = readOAuthTxCookie(req, config.sessionSecret);
      clearOAuthTxCookie(req, res, config.publicUrl);

      const stateMatches = Boolean(
        tx && state && timingSafeStringEqual(tx.state, state),
      );

      const sendPopupHtml = (payloadObj: Record<string, unknown>, message: string) => {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; script-src 'unsafe-inline'",
        );
        res
          .status(200)
          .send(
            `<!doctype html><html><body><script>window.opener?.postMessage(${safeJsonForHtmlScript(payloadObj)},window.location.origin);window.close();</script><p>${escapeHtml(message)}</p></body></html>`,
          );
      };

      const finishDriveError = (reason: string) => {
        const safeReason = ALLOWED_OAUTH_ERRORS.has(reason)
          ? reason
          : "oauth_error";
        if (stateMatches && tx?.popup) {
          sendPopupHtml(
            { type: "excalidraw_drive_error", error: safeReason },
            `Drive connection failed: ${safeReason}`,
          );
          return;
        }
        res.redirect(302, `/?auth_error=${encodeURIComponent(safeReason)}`);
      };

      if (!stateMatches || !tx) {
        res.redirect(302, "/?auth_error=invalid_state");
        return;
      }

      if (rawOauthError) {
        if (tx.mode === "drive") {
          finishDriveError(safeOauthError);
          return;
        }
        res.redirect(302, `/?auth_error=${encodeURIComponent(safeOauthError)}`);
        return;
      }

      if (!code) {
        if (tx.mode === "drive") {
          finishDriveError("invalid_request");
          return;
        }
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
        signal: AbortSignal.timeout(15_000),
      });

      if (!tokenResp.ok) {
        const detail = await tokenResp.text().catch(() => "");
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
        if (tx.userId && tx.userId !== sessionUser.id) {
          finishDriveError("account_mismatch");
          return;
        }
        const grantedScopes = (tokens.scope || "").split(/\s+/);
        if (
          !grantedScopes.includes(
            "https://www.googleapis.com/auth/drive.file",
          )
        ) {
          finishDriveError("missing_drive_scope");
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
          sendPopupHtml(
            { type: "excalidraw_drive_connected" },
            "Google Drive connected! You can close this window.",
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
          signal: AbortSignal.timeout(15_000),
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
      if (!userId || !profile.email || profile.email_verified !== true) {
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
      setSessionCookie(
        req,
        res,
        sessionUser,
        config.sessionSecret,
        config.publicUrl,
      );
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
    clearSessionCookie(req, res, config.publicUrl);
    res.json({ ok: true });
  });

  // ===========================================================================
  // Google Drive integration endpoints
  // ===========================================================================
  const withDriveTokenRetry = async <T>(
    userId: string,
    op: (accessToken: string) => Promise<T>,
  ): Promise<T | null> => {
    const token = await ensureValidDriveAccessToken(config, storage, userId);
    if (!token) return null;
    try {
      return await op(token);
    } catch (err) {
      if (err instanceof DriveApiError && err.status === 401) {
        const refreshed = await ensureValidDriveAccessToken(
          config,
          storage,
          userId,
          true,
        );
        if (!refreshed) {
          throw err;
        }
        return op(refreshed);
      }
      throw err;
    }
  };

  const handleDriveRouteError = async (
    userId: string,
    res: Response,
    err: any,
    fallbackMsg: string,
  ) => {
    if (isDriveAuthRevokedError(err)) {
      await storage.deleteDriveToken(userId).catch(() => {});
      res.status(403).json({
        needsDriveAuth: true,
        error: "Google Drive authorization expired. Please reconnect.",
      });
      return;
    }
    if (err instanceof DriveApiError) {
      if (err.status === 404) {
        res.status(404).json({ error: "Google Drive file not found" });
        return;
      }
      if (err.status === 413) {
        res.status(413).json({ error: err.message });
        return;
      }
      if (err.status === 429 || err.reason === "userRateLimitExceeded") {
        res.status(429).json({ error: "Google Drive rate limit exceeded" });
        return;
      }
      if (err.status === 403) {
        res.status(403).json({ error: err.message });
        return;
      }
    }
    console.error(fallbackMsg, err);
    res.status(500).json({ error: fallbackMsg });
  };

  app.get(
    "/api/drive/status",
    driveRateLimit,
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
    driveRateLimit,
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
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
        const uploaded = await withDriveTokenRetry(req.user!.id, (token) =>
          saveFileToGoogleDrive(token, fileName, content),
        );
        if (!uploaded) {
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive permission is not connected yet.",
          });
          return;
        }
        res.json(uploaded);
      } catch (err) {
        await handleDriveRouteError(
          req.user!.id,
          res,
          err,
          "Failed to save to Google Drive",
        );
      }
    },
  );

  app.post(
    "/api/drive/disconnect",
    driveRateLimit,
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const existing = await storage
        .getDriveToken(req.user!.id)
        .catch(() => null);
      if (existing) {
        await revokeGoogleDriveToken(existing);
      }
      await storage.deleteDriveToken(req.user!.id).catch(() => {});
      res.json({ ok: true });
    },
  );

  app.get(
    "/api/drive/picker-config",
    driveRateLimit,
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
    driveRateLimit,
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const pageToken =
          typeof req.query.pageToken === "string"
            ? req.query.pageToken
            : undefined;
        const listed = await withDriveTokenRetry(req.user!.id, (token) =>
          listGoogleDriveFiles(token, pageToken),
        );
        if (!listed) {
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive is not connected yet.",
          });
          return;
        }
        res.json(listed);
      } catch (err) {
        await handleDriveRouteError(
          req.user!.id,
          res,
          err,
          "Failed to list Google Drive files",
        );
      }
    },
  );

  app.get(
    "/api/drive/files/:fileId",
    driveRateLimit,
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      try {
        const fileId = sanitizeId(String(req.params.fileId ?? ""));
        if (!fileId) {
          res.status(400).json({ error: "Invalid Drive file ID" });
          return;
        }
        const file = await withDriveTokenRetry(req.user!.id, (token) =>
          readGoogleDriveFile(token, fileId),
        );
        if (!file) {
          res.status(403).json({
            needsDriveAuth: true,
            error: "Google Drive is not connected yet.",
          });
          return;
        }
        res.json(file);
      } catch (err) {
        await handleDriveRouteError(
          req.user!.id,
          res,
          err,
          "Failed to load Google Drive file",
        );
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
        let workspaceId: string | null = null;
        if (
          req.body?.workspaceId !== undefined &&
          req.body?.workspaceId !== null &&
          req.body?.workspaceId !== ""
        ) {
          if (typeof req.body.workspaceId !== "string") {
            res.status(400).json({ error: "Invalid group/workspaceId" });
            return;
          }
          workspaceId = req.body.workspaceId;
        }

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
          bearerEndpoint: `${baseUrl}/api/mcp`,
        });
      } catch (err) {
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, Accept",
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      res.status(405).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Method not allowed in stateless Streamable HTTP mode",
        },
        id: null,
      });
      return;
    }

    const pathToken =
      typeof req.params.token === "string" ? req.params.token : "";
    const authHeader = req.headers.authorization ?? "";
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const bearerToken = bearerMatch ? bearerMatch[1].trim() : "";
    const rawToken = bearerToken || pathToken;

    try {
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

  app.all("/api/mcp/:token", mcpRateLimit, handleUserMcp);
  app.all("/api/mcp", mcpRateLimit, handleUserMcp);

  // ===========================================================================
  // User Groups (Workspaces) & Drawings CRUD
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
        res.status(500).json({ error: "Failed to load groups" });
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error("POST /api/workspaces error:", err);
        res.status(500).json({ error: "Failed to create group" });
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
          res.status(400).json({ error: "Invalid group ID" });
          return;
        }
        const index = await storage.updateWorkspace(req.user!.id, wsId, {
          name: typeof req.body?.name === "string" ? req.body.name : undefined,
          setActive: Boolean(req.body?.setActive),
        });
        if (!index) {
          res.status(404).json({ error: "Group not found" });
          return;
        }
        res.json(index);
      } catch (err) {
        console.error("PATCH /api/workspaces error:", err);
        res.status(500).json({ error: "Failed to update group" });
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
          res.status(400).json({ error: "Invalid group ID" });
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
        res.status(500).json({ error: "Failed to delete group" });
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
          res.status(400).json({ error: "Invalid group ID" });
          return;
        }
        const index = await storage.listDrawings(req.user!.id, wsId);
        if (!index) {
          res.status(404).json({ error: "Group not found" });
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
          res.status(400).json({ error: "Invalid group ID" });
          return;
        }
        const meta = await storage.createDrawing(req.user!.id, wsId, {
          title:
            typeof req.body?.title === "string" ? req.body.title : undefined,
          elements: Array.isArray(req.body?.elements)
            ? req.body.elements
            : undefined,
          appState: isPlainObject(req.body?.appState)
            ? req.body.appState
            : undefined,
          files: isPlainObject(req.body?.files) ? req.body.files : undefined,
        });
        if (!meta) {
          res.status(404).json({ error: "Group not found" });
          return;
        }
        res.status(201).json(meta);
      } catch (err) {
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
        if (
          req.body?.files !== undefined &&
          !isPlainObject(req.body.files)
        ) {
          res.status(400).json({ error: "files must be a plain object" });
          return;
        }
        const meta = await storage.saveDrawing(req.user!.id, wsId, drawingId, {
          title:
            typeof req.body?.title === "string" ? req.body.title : undefined,
          elements: req.body.elements,
          appState: isPlainObject(req.body?.appState)
            ? req.body.appState
            : {},
          files: isPlainObject(req.body?.files) ? req.body.files : undefined,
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
        if (preview.contentType === "image/svg+xml") {
          res.setHeader(
            "Content-Security-Policy",
            "default-src 'none'; sandbox",
          );
        }
        // ?v=<updatedAt> changes on every save, so browsers can safely cache per version privately
        res.setHeader(
          "Cache-Control",
          typeof req.query.v === "string" && req.query.v
            ? "private, max-age=86400, immutable"
            : "private, max-age=30",
        );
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
          res.status(400).json({ error: "Invalid group or drawing ID" });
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
        let targetWorkspaceId: string | undefined;
        if (
          req.body?.targetWorkspaceId !== undefined &&
          req.body?.targetWorkspaceId !== null &&
          req.body?.targetWorkspaceId !== ""
        ) {
          const parsedTarget = sanitizeId(String(req.body.targetWorkspaceId));
          if (!parsedTarget) {
            res.status(400).json({ error: "Invalid targetWorkspaceId" });
            return;
          }
          targetWorkspaceId = parsedTarget;
        }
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error("POST /drawing/duplicate error:", err);
        res.status(500).json({ error: "Failed to duplicate drawing" });
      }
    },
  );

  // ===========================================================================
  // Granular Sharing endpoints (Group / Page, Public / Invited Emails)
  // ===========================================================================
  const toPublicShareView = (share: ShareRecord, viewerId?: string | null) => {
    const isOwner = Boolean(viewerId && viewerId === share.ownerUserId);
    return {
      id: share.id,
      ownerName: share.ownerName,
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
    const isOwner = user.id === share.ownerUserId;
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
        const parsed = createShareSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            error:
              parsed.error.issues[0]?.message || "Invalid share configuration",
          });
          return;
        }
        const workspaceId = sanitizeId(parsed.data.workspaceId);
        if (!workspaceId) {
          res.status(400).json({ error: "Invalid workspaceId" });
          return;
        }
        const drawingId =
          typeof parsed.data.drawingId === "string"
            ? sanitizeId(parsed.data.drawingId)
            : null;
        if (parsed.data.scope === "drawing" && !drawingId) {
          res
            .status(400)
            .json({ error: "Valid drawingId is required when sharing a page" });
          return;
        }

        const record = await storage.createShare(req.user!, {
          scope: parsed.data.scope as ShareScope,
          workspaceId,
          drawingId,
          visibility: parsed.data.visibility as ShareVisibility,
          permission: parsed.data.permission as SharePermission,
          allowedEmails: parsed.data.allowedEmails,
        });
        if (!record) {
          res.status(404).json({ error: "Group or drawing not found" });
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
        const parsed = patchShareSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            error: parsed.error.issues[0]?.message || "Invalid share patch",
          });
          return;
        }
        const patch: {
          scope?: ShareScope;
          drawingId?: string | null;
          visibility?: ShareVisibility;
          permission?: SharePermission;
          allowedEmails?: string[];
        } = { ...parsed.data };
        if (typeof parsed.data.drawingId === "string") {
          const safeDwg = sanitizeId(parsed.data.drawingId);
          if (!safeDwg) {
            res.status(400).json({ error: "Invalid drawingId" });
            return;
          }
          patch.drawingId = safeDwg;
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
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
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
        const result = await storage.deleteShare(req.user!.id, shareId);
        const baseUrl = getBaseUrl(req, config.publicUrl);
        res.json({
          shares: result.shares.map((s) => ({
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

  app.get("/api/shared/:shareId", shareRateLimit, async (req, res) => {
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

      const workspacesIndex = await storage.getWorkspacesIndexReadOnly(
        share.ownerUserId,
      );
      const wsMeta = workspacesIndex?.workspaces.find(
        (w) => w.id === share.workspaceId,
      );
      if (!wsMeta) {
        res.status(404).json({ error: "Shared group no longer exists" });
        return;
      }

      const drawingsIndex = await storage.listDrawings(
        share.ownerUserId,
        share.workspaceId,
      );
      const allDrawings = drawingsIndex?.drawings ?? [];

      const setShareCacheHeader = () => {
        if (share.visibility === "public" && share.permission === "view") {
          res.setHeader(
            "Cache-Control",
            "public, s-maxage=30, stale-while-revalidate=300",
          );
        }
      };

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
          { skipOwnershipCheck: true },
        );
        setShareCacheHeader();
        res.json({
          share: {
            ...toPublicShareView(share, access.user?.id),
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
            { skipOwnershipCheck: true },
          )
        : null;

      setShareCacheHeader();
      res.json({
        share: {
          ...toPublicShareView(share, access.user?.id),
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

  app.get(
    "/api/shared/:shareId/drawings/:drawingId",
    shareRateLimit,
    async (req, res) => {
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
        if (share.visibility === "public" && share.permission === "view") {
          res.setHeader(
            "Cache-Control",
            "public, s-maxage=30, stale-while-revalidate=300",
          );
        }
        res.json(data);
      } catch (err) {
        console.error("GET /api/shared/:shareId/drawings/:drawingId error:", err);
        res.status(500).json({ error: "Failed to load shared drawing" });
      }
    },
  );

  app.put(
    "/api/shared/:shareId/drawings/:drawingId",
    shareRateLimit,
    async (req, res) => {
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
        if (!Array.isArray(req.body?.elements)) {
          res.status(400).json({ error: "elements array is required" });
          return;
        }
        if (
          req.body?.files !== undefined &&
          !isPlainObject(req.body.files)
        ) {
          res.status(400).json({ error: "files must be a plain object" });
          return;
        }

        const elements = req.body.elements as unknown[];
        const appState = isPlainObject(req.body?.appState)
          ? req.body.appState
          : undefined;
        const files = isPlainObject(req.body?.files)
          ? req.body.files
          : undefined;
        const title =
          typeof req.body?.title === "string" ? req.body.title : undefined;
        const thumbnailDataUrl =
          typeof req.body?.thumbnailDataUrl === "string"
            ? req.body.thumbnailDataUrl
            : undefined;

        const meta = await storage.saveDrawing(
          share.ownerUserId,
          share.workspaceId,
          drawingId,
          { title, elements, appState, files, thumbnailDataUrl },
        );
        if (!meta) {
          res.status(404).json({ error: "Drawing not found" });
          return;
        }
        res.json(meta);
      } catch (err) {
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error("PUT /api/shared/:shareId/drawings/:drawingId error:", err);
        res.status(500).json({ error: "Failed to save shared drawing" });
      }
    },
  );

  app.post(
    "/api/shared/:shareId/drawings",
    shareRateLimit,
    async (req, res) => {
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
            error: "Creating new pages requires an editable group share",
          });
          return;
        }
        const title = typeof req.body?.title === "string" ? req.body.title : "";
        const elements = Array.isArray(req.body?.elements)
          ? (req.body.elements as unknown[])
          : [];
        const appState = isPlainObject(req.body?.appState)
          ? req.body.appState
          : undefined;
        const files = isPlainObject(req.body?.files)
          ? req.body.files
          : undefined;
        const meta = await storage.createDrawing(
          share.ownerUserId,
          share.workspaceId,
          { title, elements, appState, files },
        );
        if (!meta) {
          res.status(404).json({ error: "Shared group not found" });
          return;
        }
        res.status(201).json(meta);
      } catch (err) {
        if (err instanceof StorageError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error("POST /api/shared/:shareId/drawings error:", err);
        res.status(500).json({ error: "Failed to create shared page" });
      }
    },
  );

  // Explicit JSON 404 for unknown /api/* routes
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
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
    app.get("/{*splat}", (req, res) => {
      if (
        req.path.startsWith("/assets/") ||
        /\.(js|mjs|css|map|woff|woff2|ttf|png|jpe?g|gif|webp|avif|svg|ico|json|webmanifest|wasm|xml|txt)$/i.test(
          req.path,
        )
      ) {
        res.status(404).end();
        return;
      }
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(config.staticDir, "index.html"));
    });
  }

  // Global JSON error handler (malformed JSON, oversized payload, uncaught errors)
  app.use(
    (
      err: any,
      req: Request,
      res: Response,
      _next: NextFunction,
    ) => {
      if (res.headersSent) {
        return;
      }
      const isMcp = req.path.startsWith("/api/mcp");
      if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
        if (isMcp) {
          res.status(400).json({
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error: invalid JSON" },
            id: null,
          });
          return;
        }
        res.status(400).json({ error: "Invalid JSON payload" });
        return;
      }
      if (err?.type === "entity.too.large" || err?.status === 413) {
        if (isMcp) {
          res.status(413).json({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Payload exceeds limit" },
            id: null,
          });
          return;
        }
        res.status(413).json({ error: "Payload exceeds size limit" });
        return;
      }
      console.error("Unhandled Express error:", err);
      if (isMcp) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
        return;
      }
      res.status(err?.status || 500).json({ error: "Internal server error" });
    },
  );

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `Excalidraw cloud server listening on http://${config.host}:${config.port}`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, closing HTTP server gracefully...`);
    httpServer.closeIdleConnections?.();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      httpServer.closeAllConnections?.();
      process.exit(1);
    }, 8_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
