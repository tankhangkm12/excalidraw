import React, { useCallback, useEffect, useState } from "react";
import {
  getDrivePickerConfig,
  listDrawings,
  listGoogleDriveFiles,
  readGoogleDriveFile,
  type DrawingMeta,
  type DriveFileMeta,
  type WorkspaceMeta,
} from "./cloudApi";
import { getCachedDrawingsList, setCachedDrawingsList } from "./cloudCache";
import "./LoadDrawingModal.scss";

export type LoadSourceTab = "cloud" | "drive" | "disk";

let pickerApiPromise: Promise<void> | null = null;

function ensureGooglePickerLoaded(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Browser window unavailable"));
  }
  const win = window as any;
  if (win.google?.picker) {
    return Promise.resolve();
  }
  if (!pickerApiPromise) {
    pickerApiPromise = new Promise<void>((resolve, reject) => {
      const finishLoad = () => {
        if (!win.gapi) {
          pickerApiPromise = null;
          reject(new Error("Google API client failed to initialize."));
          return;
        }
        win.gapi.load("picker", {
          callback: () => resolve(),
          onerror: () => {
            pickerApiPromise = null;
            reject(new Error("Failed to load Google Picker library."));
          },
          timeout: 8000,
          ontimeout: () => {
            pickerApiPromise = null;
            reject(new Error("Timed out loading Google Picker."));
          },
        });
      };

      const existing = document.querySelector<HTMLScriptElement>(
        'script[src="https://apis.google.com/js/api.js"]',
      );
      if (win.gapi) {
        finishLoad();
        return;
      }
      if (existing) {
        existing.addEventListener("load", finishLoad, { once: true });
        existing.addEventListener(
          "error",
          () => {
            pickerApiPromise = null;
            reject(new Error("Failed to load Google API script."));
          },
          { once: true },
        );
        return;
      }
      const script = document.createElement("script");
      script.src = "https://apis.google.com/js/api.js";
      script.async = true;
      script.onload = finishLoad;
      script.onerror = () => {
        pickerApiPromise = null;
        reject(new Error("Failed to load Google API script."));
      };
      document.head.appendChild(script);
    });
  }
  return pickerApiPromise;
}

export const LoadDrawingModal: React.FC<{
  isOpen: boolean;
  userId: string;
  workspaces: WorkspaceMeta[];
  activeWorkspaceId: string;
  onClose: () => void;
  onLoadFromDisk: () => void;
  onSelectCloudDrawing: (workspaceId: string, drawingId: string) => Promise<void>;
  onImportSceneContent: (
    title: string,
    rawJson: string,
    asNewDrawing: boolean,
  ) => Promise<void>;
}> = ({
  isOpen,
  userId,
  workspaces,
  activeWorkspaceId,
  onClose,
  onLoadFromDisk,
  onSelectCloudDrawing,
  onImportSceneContent,
}) => {
  const [tab, setTab] = useState<LoadSourceTab>("cloud");
  const [selectedWsId, setSelectedWsId] = useState(activeWorkspaceId);
  const [cloudDrawings, setCloudDrawings] = useState<DrawingMeta[]>([]);
  const [loadingCloud, setLoadingCloud] = useState(false);

  const [driveFiles, setDriveFiles] = useState<DriveFileMeta[]>([]);
  const [driveNeedsAuth, setDriveNeedsAuth] = useState(false);
  const [loadingDrive, setLoadingDrive] = useState(false);
  const [openingPicker, setOpeningPicker] = useState(false);
  const [pickerConfigured, setPickerConfigured] = useState<boolean | null>(null);
  const [importAsNew, setImportAsNew] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (activeWorkspaceId) {
      setSelectedWsId(activeWorkspaceId);
    }
  }, [activeWorkspaceId, isOpen]);

  const refreshCloudList = useCallback(
    async (wsId: string) => {
      if (!wsId) return;
      const cached = getCachedDrawingsList(userId, wsId);
      if (cached) {
        setCloudDrawings(cached);
      } else {
        setLoadingCloud(true);
      }
      setError(null);
      try {
        const res = await listDrawings(wsId);
        setCloudDrawings(res.drawings);
        setCachedDrawingsList(userId, wsId, res.drawings);
      } catch (err: any) {
        setError(err.message || "Failed to load cloud drawings");
      } finally {
        setLoadingCloud(false);
      }
    },
    [userId],
  );

  const refreshDriveList = useCallback(async () => {
    setLoadingDrive(true);
    setError(null);
    setDriveNeedsAuth(false);
    try {
      const [files, pickerCfg] = await Promise.all([
        listGoogleDriveFiles(),
        getDrivePickerConfig().catch(() => null),
      ]);
      setDriveFiles(files);
      if (pickerCfg) {
        setPickerConfigured(pickerCfg.pickerConfigured);
      }
    } catch (err: any) {
      if (err?.status === 403) {
        setDriveNeedsAuth(true);
      } else {
        setError(err.message || "Failed to list Google Drive files");
      }
    } finally {
      setLoadingDrive(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    if (tab === "cloud" && selectedWsId) {
      refreshCloudList(selectedWsId);
    } else if (tab === "drive") {
      refreshDriveList();
    }
  }, [isOpen, tab, selectedWsId, refreshCloudList, refreshDriveList]);

  if (!isOpen) {
    return null;
  }

  const handleConnectDrive = () => {
    const popup = window.open(
      "/api/auth/google/drive?popup=1",
      "excalidraw_google_drive",
      "width=520,height=640",
    );
    if (!popup) {
      window.location.href = "/api/auth/google/drive";
      return;
    }
    const handler = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data?.type === "excalidraw_drive_connected") {
        window.removeEventListener("message", handler);
        refreshDriveList();
      } else if (ev.data?.type === "excalidraw_drive_error") {
        window.removeEventListener("message", handler);
        setError(`Google Drive authorization failed: ${ev.data.error}`);
      }
    };
    window.addEventListener("message", handler);
  };

  const handleOpenDriveFile = async (file: { id: string }) => {
    setBusyId(file.id);
    setError(null);
    try {
      const loaded = await readGoogleDriveFile(file.id);
      const title = loaded.name.replace(/\.excalidraw$/i, "") || "Imported";
      await onImportSceneContent(title, loaded.content, importAsNew);
      onClose();
    } catch (err: any) {
      setError(err.message || "Failed to load file from Google Drive");
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenDrivePicker = async () => {
    setOpeningPicker(true);
    setError(null);
    try {
      const cfg = await getDrivePickerConfig();
      setPickerConfigured(cfg.pickerConfigured);
      if (!cfg.pickerConfigured) {
        setError(
          "Google Drive Picker needs GOOGLE_PICKER_API_KEY configured on the server. Use \"Open Google Drive ↗\" or select a saved drawing below.",
        );
        return;
      }
      await ensureGooglePickerLoaded();
      const googleApi = (window as any).google;
      const docsView = new googleApi.picker.DocsView(
        googleApi.picker.ViewId.DOCS,
      )
        .setIncludeFolders(true)
        .setSelectFolderEnabled(false);

      const picker = new googleApi.picker.PickerBuilder()
        .addView(docsView)
        .setOAuthToken(cfg.accessToken)
        .setDeveloperKey(cfg.developerKey)
        .setAppId(cfg.appId)
        .setOrigin(`${window.location.protocol}//${window.location.host}`)
        .setCallback((data: any) => {
          if (data?.action === googleApi.picker.Action.PICKED) {
            const doc = data.docs?.[0];
            if (doc?.id) {
              void handleOpenDriveFile({ id: doc.id });
            }
          }
        })
        .build();

      picker.setVisible(true);
    } catch (err: any) {
      if (err?.status === 403) {
        setDriveNeedsAuth(true);
      } else {
        setError(err?.message || "Could not open Google Drive Picker");
      }
    } finally {
      setOpeningPicker(false);
    }
  };

  return (
    <div className="load-modal-backdrop" onMouseDown={onClose}>
      <div
        className="load-modal-card"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="load-modal-header">
          <div>
            <h2>Load Drawing</h2>
            <p>Open a diagram from Cloud (S3), Google Drive, or local Disk.</p>
          </div>
          <button
            type="button"
            className="load-modal-close"
            onClick={onClose}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        <div className="load-modal-tabs">
          <button
            type="button"
            className={tab === "cloud" ? "is-active" : ""}
            onClick={() => setTab("cloud")}
          >
            Cloud (S3)
          </button>
          <button
            type="button"
            className={tab === "drive" ? "is-active" : ""}
            onClick={() => setTab("drive")}
          >
            Google Drive
          </button>
          <button
            type="button"
            className={tab === "disk" ? "is-active" : ""}
            onClick={() => setTab("disk")}
          >
            Disk
          </button>
        </div>

        {error && <div className="load-modal-error">{error}</div>}

        {tab === "cloud" && (
          <div className="load-modal-body">
            <div className="load-modal-toolbar">
              <label>
                Workspace:
                <select
                  value={selectedWsId}
                  onChange={(e) => setSelectedWsId(e.target.value)}
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="load-modal-refresh"
                onClick={() => refreshCloudList(selectedWsId)}
              >
                Refresh
              </button>
            </div>
            <div className="load-modal-list">
              {loadingCloud && cloudDrawings.length === 0 ? (
                <div className="load-modal-empty">Loading S3 drawings...</div>
              ) : cloudDrawings.length === 0 ? (
                <div className="load-modal-empty">
                  No drawings found in this workspace.
                </div>
              ) : (
                cloudDrawings.map((d) => (
                  <div key={d.id} className="load-modal-row">
                    <div className="load-modal-row-info">
                      <strong>{d.title}</strong>
                      <span>
                        {d.elementCount} items ·{" "}
                        {new Date(d.updatedAt).toLocaleString()}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="load-modal-action"
                      disabled={busyId === d.id}
                      onClick={async () => {
                        setBusyId(d.id);
                        try {
                          await onSelectCloudDrawing(selectedWsId, d.id);
                          onClose();
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      {busyId === d.id ? "Opening..." : "Open"}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === "drive" && (
          <div className="load-modal-body">
            {driveNeedsAuth ? (
              <div className="load-modal-drive-connect">
                <p>
                  Connect your Google Drive to pick and load your saved{" "}
                  <code>.excalidraw</code> files.
                </p>
                <div className="load-modal-drive-actions">
                  <button
                    type="button"
                    className="load-modal-primary"
                    onClick={handleConnectDrive}
                  >
                    Connect Google Drive
                  </button>
                  <a
                    href="https://drive.google.com"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="load-modal-link-btn"
                  >
                    Open Google Drive ↗
                  </a>
                </div>
              </div>
            ) : (
              <>
                <div className="load-modal-drive-bar">
                  <button
                    type="button"
                    className="load-modal-action"
                    disabled={openingPicker}
                    onClick={handleOpenDrivePicker}
                    title={
                      pickerConfigured === false
                        ? "Requires GOOGLE_PICKER_API_KEY on server"
                        : "Browse Google Drive using Google Picker"
                    }
                  >
                    {openingPicker ? "Opening Picker..." : "Pick from Google Drive"}
                  </button>
                  <a
                    href="https://drive.google.com"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="load-modal-link-btn"
                  >
                    Open Google Drive ↗
                  </a>
                </div>
                <div className="load-modal-toolbar">
                  <label className="load-modal-checkbox">
                    <input
                      type="checkbox"
                      checked={importAsNew}
                      onChange={(e) => setImportAsNew(e.target.checked)}
                    />
                    Create as a new drawing in current workspace
                  </label>
                  <button
                    type="button"
                    className="load-modal-refresh"
                    onClick={refreshDriveList}
                  >
                    Refresh
                  </button>
                </div>
                <div className="load-modal-list">
                  {loadingDrive ? (
                    <div className="load-modal-empty">
                      Loading Google Drive files...
                    </div>
                  ) : driveFiles.length === 0 ? (
                    <div className="load-modal-empty">
                      No <code>.excalidraw</code> files found in Google Drive yet.
                    </div>
                  ) : (
                    driveFiles.map((f) => (
                      <div key={f.id} className="load-modal-row">
                        <div className="load-modal-row-info">
                          <strong>{f.name}</strong>
                          <span>
                            {f.modifiedTime
                              ? new Date(f.modifiedTime).toLocaleString()
                              : "Google Drive"}
                          </span>
                        </div>
                        <div className="load-modal-row-actions">
                          {f.webViewLink && (
                            <a
                              href={f.webViewLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="load-modal-row-link"
                              title="Open in Google Drive"
                            >
                              Drive ↗
                            </a>
                          )}
                          <button
                            type="button"
                            className="load-modal-action"
                            disabled={busyId === f.id}
                            onClick={() => handleOpenDriveFile(f)}
                          >
                            {busyId === f.id ? "Opening..." : "Open"}
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "disk" && (
          <div className="load-modal-body load-modal-disk">
            <p>
              Select an <code>.excalidraw</code>, <code>.json</code>,{" "}
              <code>.png</code>, or <code>.svg</code> file from your computer.
            </p>
            <button
              type="button"
              className="load-modal-primary"
              onClick={() => {
                onClose();
                onLoadFromDisk();
              }}
            >
              Choose File from Disk...
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
