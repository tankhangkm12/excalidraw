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
}

export function loadConfig(): AppConfig {
  const sessionSecret = process.env.SESSION_SECRET ?? "";
  if (!sessionSecret && process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET is required in production");
  }

  return {
    host: process.env.HOST ?? "0.0.0.0",
    port: parseInt(process.env.PORT ?? "8086", 10),
    publicUrl: (process.env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
    staticDir: process.env.STATIC_DIR ?? "",
    sessionSecret: sessionSecret || "dev-only-insecure-secret-change-me",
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
  };
}
