import React, { useEffect, useState } from "react";
import { Card } from "@excalidraw/excalidraw/components/Card";
import { IconButton } from "@excalidraw/excalidraw/components/IconButton";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import type { NonDeletedExcalidrawElement } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";
import { getDriveStatus, saveToGoogleDrive } from "./cloudApi";

const GoogleDriveIcon = (
  <svg viewBox="0 0 87.3 78" width="40" height="36" aria-hidden="true">
    <path
      d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z"
      fill="#0066da"
    />
    <path
      d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z"
      fill="#00ac47"
    />
    <path
      d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z"
      fill="#ea4335"
    />
    <path
      d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z"
      fill="#00832d"
    />
    <path
      d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z"
      fill="#2684fc"
    />
    <path
      d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z"
      fill="#ffba00"
    />
  </svg>
);

export const ExportToGoogleDrive: React.FC<{
  elements: readonly NonDeletedExcalidrawElement[];
  appState: Partial<AppState>;
  files: BinaryFiles;
  name: string;
  onError: (error: Error) => void;
  onSuccess: (result: { name: string; webViewLink: string }) => void;
}> = ({ elements, appState, files, name, onError, onSuccess }) => {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedLink, setSavedLink] = useState<string | null>(null);

  useEffect(() => {
    getDriveStatus()
      .then((ok) => setConnected(ok))
      .catch(() => setConnected(false));
  }, []);

  const performSave = async () => {
    setSaving(true);
    setSavedLink(null);
    try {
      const content = serializeAsJSON(elements, appState, files, "local");
      const res = await saveToGoogleDrive(name || "Untitled", content);
      setConnected(true);
      setSavedLink(res.webViewLink);
      onSuccess(res);
    } catch (err: any) {
      if (err?.status === 403) {
        const popup = window.open(
          "/api/auth/google/drive?popup=1",
          "excalidraw_google_drive",
          "width=520,height=640",
        );
        if (!popup) {
          window.location.href = "/api/auth/google/drive";
          return;
        }
        const handler = async (ev: MessageEvent) => {
          if (ev.origin !== window.location.origin) return;
          if (ev.data?.type === "excalidraw_drive_connected") {
            window.removeEventListener("message", handler);
            try {
              const content = serializeAsJSON(elements, appState, files, "local");
              const res = await saveToGoogleDrive(name || "Untitled", content);
              setConnected(true);
              setSavedLink(res.webViewLink);
              onSuccess(res);
            } catch (uploadErr: any) {
              onError(uploadErr);
            } finally {
              setSaving(false);
            }
          } else if (ev.data?.type === "excalidraw_drive_error") {
            window.removeEventListener("message", handler);
            setSaving(false);
            onError(new Error(`Google Drive authorization failed: ${ev.data.error}`));
          }
        };
        window.addEventListener("message", handler);
        return;
      }
      onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card color="primary">
      <div className="Card-icon">{GoogleDriveIcon}</div>
      <h2>Google Drive</h2>
      <div className="Card-details">
        {savedLink ? (
          <span>
            Saved!{" "}
            <a href={savedLink} target="_blank" rel="noopener noreferrer">
              Open in Google Drive
            </a>
          </span>
        ) : (
          "Save a copy of this drawing to your Google Drive Excalidraw folder."
        )}
      </div>
      <IconButton
        className="Card-button"
        type="button"
        title={
          saving
            ? "Saving..."
            : connected === false
              ? "Connect & Save to Drive"
              : "Save to Drive"
        }
        aria-label="Save to Google Drive"
        showAriaLabel={true}
        onClick={performSave}
        disabled={saving}
      />
    </Card>
  );
};
