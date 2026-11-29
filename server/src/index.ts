import fs from "node:fs";
import path from "node:path";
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
import { WorkspaceStorage } from "./s3.js";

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

  app.get("/api/auth/google", (req, res) => {
    if (!config.googleClientId || !config.googleClientSecret) {
      res.status(503).json({
        error: "Google OAuth is not configured on this server.",
      });
      return;
    }

    const { state, codeVerifier, codeChallenge } = generatePkce();
    setOAuthTxCookie(req, res, state, codeVerifier, config.sessionSecret);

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

  app.get("/api/auth/google/callback", async (req, res) => {
    try {
      const code = typeof req.query.code === "string" ? req.query.code : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      const oauthError =
        typeof req.query.error === "string" ? req.query.error : "";

      if (oauthError) {
        clearOAuthTxCookie(req, res);
        res.redirect(
          302,
          `/?auth_error=${encodeURIComponent(oauthError)}`,
        );
        return;
      }

      const tx = readOAuthTxCookie(req, config.sessionSecret);
      clearOAuthTxCookie(req, res);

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
        res.redirect(302, "/?auth_error=token_exchange_failed");
        return;
      }

      const tokens = (await tokenResp.json()) as { access_token?: string };
      if (!tokens.access_token) {
        res.redirect(302, "/?auth_error=missing_access_token");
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

  app.get("/api/workspaces", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const index = await storage.ensureWorkspaces(req.user!.id);
      res.json(index);
    } catch (err) {
      console.error("GET /api/workspaces error:", err);
      res.status(500).json({ error: "Failed to load workspaces" });
    }
  });

  app.post("/api/workspaces", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const result = await storage.createWorkspace(req.user!.id, name);
      res.status(201).json(result);
    } catch (err) {
      console.error("POST /api/workspaces error:", err);
      res.status(500).json({ error: "Failed to create workspace" });
    }
  });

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
          title: typeof req.body?.title === "string" ? req.body.title : undefined,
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
          title: typeof req.body?.title === "string" ? req.body.title : undefined,
          elements: req.body.elements,
          appState:
            req.body?.appState && typeof req.body.appState === "object"
              ? req.body.appState
              : {},
          files:
            req.body?.files && typeof req.body.files === "object"
              ? req.body.files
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

  if (config.staticDir && fs.existsSync(config.staticDir)) {
    app.use(
      "/assets",
      express.static(path.join(config.staticDir, "assets"), {
        maxAge: "1y",
        immutable: true,
      }),
    );
    app.use(
      express.static(config.staticDir, {
        index: false,
      }),
    );
    app.get("/{*splat}", (req, res, next) => {
      if (req.path.startsWith("/api/")) {
        next();
        return;
      }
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
