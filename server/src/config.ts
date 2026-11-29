import crypto from "node:crypto";
import path from "node:path";

export interface AppConfig {
  host: string;
  port: number;
  publicUrl: string;
  staticDir: string;
  sessionSecret: string;
  googleClientId: string;
  googleClientSecret: string;
  googlePickerApiKey: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3ForcePathStyle: boolean;
  s3Prefix: string;
  nodeEnv: string;
}

const DEV_INSECURE_DEFAULT = "dev-only-insecure-secret-change-me";

export function loadConfig(): AppConfig {
  const nodeEnv = (process.env.NODE_ENV ?? "development").trim() || "development";
  const isDevOrTest = nodeEnv === "development" || nodeEnv === "test";
  let sessionSecret = (process.env.SESSION_SECRET ?? "").trim();

  if (!isDevOrTest) {
    if (!sessionSecret || sessionSecret === DEV_INSECURE_DEFAULT) {
      throw new Error(
        `SESSION_SECRET must be explicitly configured when NODE_ENV=${nodeEnv}`,
      );
    }
    if (sessionSecret.length < 32) {
      throw new Error(
        "SESSION_SECRET must be at least 32 characters in non-development environments",
      );
    }
  } else if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString("hex");
    console.warn(
      "[excalidraw-cloud] SESSION_SECRET not set in dev/test; generated ephemeral secret for this process.",
    );
  }

  const rawPort = process.env.PORT ?? "8086";
  const parsedPort = Number(rawPort);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }

  const rawPublicUrl = (process.env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  let publicUrl = "";
  if (rawPublicUrl) {
    const u = new URL(rawPublicUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(`PUBLIC_URL must use http: or https:, got "${u.protocol}"`);
    }
    publicUrl = u.toString().replace(/\/+$/, "");
  } else if (!isDevOrTest) {
    console.warn(
      "[excalidraw-cloud] PUBLIC_URL is unset in production; falling back to Express request host.",
    );
  }

  const rawStaticDir = (process.env.STATIC_DIR ?? "").trim();
  const staticDir = rawStaticDir ? path.resolve(rawStaticDir) : "";

  return {
    host: (process.env.HOST ?? "0.0.0.0").trim() || "0.0.0.0",
    port: parsedPort,
    publicUrl,
    staticDir,
    sessionSecret,
    googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
    googlePickerApiKey: process.env.GOOGLE_PICKER_API_KEY ?? "",
    s3Endpoint: process.env.S3_ENDPOINT ?? "",
    s3Region: process.env.S3_REGION ?? "auto",
    s3Bucket: process.env.S3_BUCKET ?? "excalidraw-workspaces",
    s3AccessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
    s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
    s3ForcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
    s3Prefix: (process.env.S3_PREFIX ?? "").replace(/^\/+|\/+$/g, ""),
    nodeEnv,
  };
}
