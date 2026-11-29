import crypto from "node:crypto";
import type { Request, Response } from "express";

export const SESSION_COOKIE = "exc_session";
export const OAUTH_TX_COOKIE = "exc_oauth_tx";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OAUTH_TX_TTL_MS = 10 * 60 * 1000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  picture: string;
}

interface SessionPayload extends SessionUser {
  exp: number;
}

export interface OAuthTxPayload {
  state: string;
  codeVerifier: string;
  mode: "login" | "drive";
  popup?: boolean;
  exp: number;
}

export function sanitizeId(raw: string): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : null;
}

export function newId(prefix = ""): string {
  const id = crypto.randomBytes(12).toString("base64url");
  return prefix ? `${prefix}_${id}` : id;
}

export function generateMcpToken(): string {
  return `excmcp_${crypto.randomBytes(24).toString("base64url")}`;
}

export function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generatePkce(): {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
} {
  const state = crypto.randomBytes(24).toString("base64url");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { state, codeVerifier, codeChallenge };
}

function signToken(payload: object, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

function verifyToken<T extends { exp: number }>(
  token: string | undefined,
  secret: string,
): T | null {
  if (!token || typeof token !== "string") {
    return null;
  }
  const dot = token.indexOf(".");
  if (dot <= 0) {
    return null;
  }
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(data, "base64url").toString("utf8"),
    ) as T;
    if (!parsed || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) {
    return true;
  }
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string") {
    return proto.split(",")[0].trim() === "https";
  }
  return false;
}

export function setOAuthTxCookie(
  req: Request,
  res: Response,
  payload: Omit<OAuthTxPayload, "exp">,
  secret: string,
): void {
  const token = signToken(
    {
      ...payload,
      exp: Date.now() + OAUTH_TX_TTL_MS,
    } satisfies OAuthTxPayload,
    secret,
  );
  res.cookie(OAUTH_TX_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req),
    maxAge: OAUTH_TX_TTL_MS,
    path: "/",
  });
}

export function readOAuthTxCookie(
  req: Request,
  secret: string,
): OAuthTxPayload | null {
  const cookies = parseCookies(req);
  return verifyToken<OAuthTxPayload>(cookies[OAUTH_TX_COOKIE], secret);
}

export function clearOAuthTxCookie(req: Request, res: Response): void {
  res.clearCookie(OAUTH_TX_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req),
    path: "/",
  });
}

export function setSessionCookie(
  req: Request,
  res: Response,
  user: SessionUser,
  secret: string,
): void {
  const token = signToken(
    {
      ...user,
      exp: Date.now() + SESSION_TTL_MS,
    } satisfies SessionPayload,
    secret,
  );
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req),
    maxAge: SESSION_TTL_MS,
    path: "/",
  });
}

export function readSessionCookie(
  req: Request,
  secret: string,
): SessionUser | null {
  const cookies = parseCookies(req);
  const payload = verifyToken<SessionPayload>(cookies[SESSION_COOKIE], secret);
  if (!payload) {
    return null;
  }
  const id = sanitizeId(payload.id);
  if (!id || !payload.email) {
    return null;
  }
  return {
    id,
    email: payload.email,
    name: payload.name,
    picture: payload.picture,
  };
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req),
    path: "/",
  });
}
