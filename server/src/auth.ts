import crypto from "node:crypto";
import type { Request, Response } from "express";

export const SESSION_COOKIE = "exc_session";
export const OAUTH_TX_COOKIE = "exc_oauth_tx";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OAUTH_TX_TTL_MS = 10 * 60 * 1000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  picture: string;
}

interface SessionPayload extends SessionUser {
  typ?: "session";
  exp: number;
}

export interface OAuthTxPayload {
  typ?: "oauth_tx";
  state: string;
  codeVerifier: string;
  mode: "login" | "drive";
  popup?: boolean;
  userId?: string;
  exp: number;
}

export function sanitizeId(raw: string): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (FORBIDDEN_IDS.has(trimmed)) {
    return null;
  }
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

export function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function signToken(
  payload: object,
  secret: string,
  domain: "session" | "oauth_tx",
): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${domain}.${data}`)
    .digest("base64url");
  return `${data}.${sig}`;
}

function verifyToken<T extends { exp: number }>(
  token: string | undefined,
  secret: string,
  domain: "session" | "oauth_tx",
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

  const expectedScopedSig = crypto
    .createHmac("sha256", secret)
    .update(`${domain}.${data}`)
    .digest("base64url");

  let valid = timingSafeStringEqual(sig, expectedScopedSig);

  // Allow existing non-expired sessions signed prior to domain-separation rollout
  if (!valid && domain === "session") {
    const legacySig = crypto
      .createHmac("sha256", secret)
      .update(data)
      .digest("base64url");
    valid = timingSafeStringEqual(sig, legacySig);
  }

  if (!valid) {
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
  const out: Record<string, string> = Object.create(null);
  const header = req.headers.cookie;
  if (!header) {
    return out;
  }
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    if (!key || FORBIDDEN_IDS.has(key) || key in out) {
      // RFC 6265: more specific cookies appear first; keep first occurrence
      continue;
    }
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isHttpsRequest(req: Request, publicUrl = ""): boolean {
  if (req.secure) {
    return true;
  }
  if (publicUrl.startsWith("https://")) {
    return true;
  }
  return false;
}

export function setOAuthTxCookie(
  req: Request,
  res: Response,
  payload: Omit<OAuthTxPayload, "exp" | "typ">,
  secret: string,
  publicUrl = "",
): void {
  const fullPayload: OAuthTxPayload = {
    ...payload,
    typ: "oauth_tx",
    exp: Date.now() + OAUTH_TX_TTL_MS,
  };
  const token = signToken(fullPayload, secret, "oauth_tx");
  res.cookie(OAUTH_TX_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req, publicUrl),
    maxAge: OAUTH_TX_TTL_MS,
    path: "/",
  });
}

export function readOAuthTxCookie(
  req: Request,
  secret: string,
): OAuthTxPayload | null {
  const cookies = parseCookies(req);
  const parsed = verifyToken<OAuthTxPayload>(
    cookies[OAUTH_TX_COOKIE],
    secret,
    "oauth_tx",
  );
  if (
    !parsed ||
    parsed.typ !== "oauth_tx" ||
    typeof parsed.state !== "string" ||
    !parsed.state ||
    typeof parsed.codeVerifier !== "string" ||
    !parsed.codeVerifier ||
    (parsed.mode !== "login" && parsed.mode !== "drive")
  ) {
    return null;
  }
  if (parsed.popup !== undefined && typeof parsed.popup !== "boolean") {
    return null;
  }
  if (parsed.userId !== undefined && typeof parsed.userId !== "string") {
    return null;
  }
  return parsed;
}

export function clearOAuthTxCookie(
  req: Request,
  res: Response,
  publicUrl = "",
): void {
  res.clearCookie(OAUTH_TX_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req, publicUrl),
    path: "/",
  });
}

export function setSessionCookie(
  req: Request,
  res: Response,
  user: SessionUser,
  secret: string,
  publicUrl = "",
): void {
  const fullPayload: SessionPayload = {
    ...user,
    typ: "session",
    exp: Date.now() + SESSION_TTL_MS,
  };
  const token = signToken(fullPayload, secret, "session");
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req, publicUrl),
    maxAge: SESSION_TTL_MS,
    path: "/",
  });
}

export function readSessionCookie(
  req: Request,
  secret: string,
): SessionUser | null {
  const cookies = parseCookies(req);
  const payload = verifyToken<SessionPayload & { state?: unknown; mode?: unknown }>(
    cookies[SESSION_COOKIE],
    secret,
    "session",
  );
  if (!payload) {
    return null;
  }
  // Reject OAuth transaction payloads if presented as session
  if (payload.typ && payload.typ !== "session") {
    return null;
  }
  if (payload.state !== undefined || payload.mode !== undefined) {
    return null;
  }
  const id = sanitizeId(payload.id);
  if (!id || typeof payload.email !== "string" || !payload.email) {
    return null;
  }
  return {
    id,
    email: payload.email,
    name: typeof payload.name === "string" ? payload.name : "",
    picture: typeof payload.picture === "string" ? payload.picture : "",
  };
}

export function clearSessionCookie(
  req: Request,
  res: Response,
  publicUrl = "",
): void {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req, publicUrl),
    path: "/",
  });
}
