import React, { useCallback, useEffect, useRef, useState } from "react";
import { CloudConfirmModal, CloudDialog } from "./CloudDialog";
import {
  getDrivePickerConfig,
  listDrawings,
  readGoogleDriveFile,
  type DrawingMeta,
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
            existing.remove();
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
        script.remove();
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
  onDeletePageInWorkspace: (
    workspaceId: string,
    drawingId: string,
  ) => Promise<DrawingMeta[]>;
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
  onDeletePageInWorkspace,
  onImportSceneContent,
}) => {
  const [tab, setTab] = useState<LoadSourceTab>("cloud");
  const [selectedWsId, setSelectedWsId] = useState(activeWorkspaceId);
  const [cloudDrawings, setCloudDrawings] = useState<DrawingMeta[]>([]);
  const [loadingCloud, setLoadingCloud] = useState(false);

  const [openingPicker, setOpeningPicker] = useState(false);
  const [importAsNew, setImportAsNew] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    wsId: string;
    drawing: DrawingMeta;
  } | null>(null);

  const requestIdRef = useRef(0);
  const selectedWsRef = useRef(selectedWsId);
  selectedWsRef.current = selectedWsId;

  const popupCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      popupCleanupRef.current?.();
      popupCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      popupCleanupRef.current?.();
      popupCleanupRef.current = null;
      setPendingDelete(null);
      return;
    }
    if (activeWorkspaceId) {
      setSelectedWsId(activeWorkspaceId);
    }
  }, [activeWorkspaceId, isOpen]);

  useEffect(() => {
    if (
      workspaces.length > 0 &&
      !workspaces.some((w) => w.id === selectedWsId)
    ) {
      setSelectedWsId(workspaces[0].id);
    }
  }, [workspaces, selectedWsId]);

  const refreshCloudList = useCallback(
    async (wsId: string) => {
      if (!wsId) return;
      const reqId = ++requestIdRef.current;
      const cached = getCachedDrawingsList(userId, wsId);
      if (cached) {
        setCloudDrawings(cached);
        setLoadingCloud(false);
      } else {
        setCloudDrawings([]);
        setLoadingCloud(true);
      }
      setError(null);
      try {
        const res = await listDrawings(wsId);
        if (reqId !== requestIdRef.current || selectedWsRef.current !== wsId) {
          return;
        }
        setCloudDrawings(res.drawings);
        setCachedDrawingsList(userId, wsId, res.drawings);
      } catch (err: any) {
        if (reqId !== requestIdRef.current || selectedWsRef.current !== wsId) {
          return;
        }
        setError(err?.message || "Failed to load cloud drawings");
      } finally {
        if (reqId === requestIdRef.current) {
          setLoadingCloud(false);
        }
      }
    },
    [userId],
  );

  useEffect(() => {
    if (!isOpen) return;
    if (tab === "cloud" && selectedWsId) {
      void refreshCloudList(selectedWsId);
    }
  }, [isOpen, tab, selectedWsId, refreshCloudList]);

  const handleOpenDriveFile = async (file: { id: string }) => {
    setBusyId(file.id);
    setError(null);
    try {
      const loaded = await readGoogleDriveFile(file.id);
      const title = loaded.name.replace(/\.excalidraw$/i, "") || "Imported";
      await onImportSceneContent(title, loaded.content, importAsNew);
      onClose();
    } catch (err: any) {
      setError(err?.message || "Failed to load file from Google Drive");
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenDrivePicker = async () => {
    setOpeningPicker(true);
    setError(null);
    try {
      const cfg = await getDrivePickerConfig();
      if (!cfg.pickerConfigured) {
        setError("Google Picker API key is not configured on the server.");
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
        handleConnectDriveAndPick();
      } else {
        setError(err?.message || "Could not open Google Drive Picker");
      }
    } finally {
      setOpeningPicker(false);
    }
  };

  const handleConnectDriveAndPick = () => {
    popupCleanupRef.current?.();
    const popup = window.open(
      "/api/auth/google/drive?popup=1",
      "excalidraw_google_drive",
      "width=520,height=640",
    );
    if (!popup) {
      window.location.href = "/api/auth/google/drive";
      return;
    }

    const cleanup = () => {
      window.removeEventListener("message", handler);
      window.clearInterval(pollTimer);
      window.clearTimeout(timeoutTimer);
      if (popupCleanupRef.current === cleanup) {
        popupCleanupRef.current = null;
      }
    };

    const handler = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data?.type === "excalidraw_drive_connected") {
        cleanup();
        void handleOpenDrivePicker();
      } else if (ev.data?.type === "excalidraw_drive_error") {
        cleanup();
        setError(`Google Drive authorization failed: ${ev.data.error}`);
      }
    };

    const pollTimer = window.setInterval(() => {
      if (popup.closed) {
        cleanup();
      }
    }, 500);

    const timeoutTimer = window.setTimeout(() => {
      cleanup();
      setError("Google Drive authorization timed out.");
    }, 5 * 60_000);

    popupCleanupRef.current = cleanup;
    window.addEventListener("message", handler);
  };

  const handleOpenCloudCard = async (wsId: string, drawingId: string) => {
    if (busyId) return;
    setBusyId(drawingId);
    setError(null);
    try {
      await onSelectCloudDrawing(wsId, drawingId);
      onClose();
    } catch (err: any) {
      setError(err?.message || "Failed to open drawing");
    } finally {
      setBusyId(null);
    }
  };

  const confirmDeleteCard = async () => {
    if (!pendingDelete) return;
    const { wsId, drawing } = pendingDelete;
    setPendingDelete(null);
    setBusyId(drawing.id);
    setError(null);
    try {
      const nextDrawings = await onDeletePageInWorkspace(wsId, drawing.id);
      if (selectedWsRef.current === wsId) {
        setCloudDrawings(nextDrawings);
      }
    } catch (err: any) {
      setError(err?.message || "Failed to delete drawing");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <CloudDialog
        isOpen={isOpen}
        onClose={onClose}
        backdropClassName="load-modal-backdrop"
        cardClassName={`load-modal-card ${tab === "cloud" ? "is-wide" : ""}`}
        ariaLabel="Load Drawing"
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

        <div className="load-modal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "cloud"}
            className={tab === "cloud" ? "is-active" : ""}
            onClick={() => setTab("cloud")}
          >
            Cloud (S3)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "drive"}
            className={tab === "drive" ? "is-active" : ""}
            onClick={() => setTab("drive")}
          >
            Google Drive
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "disk"}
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
                Group:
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
            <div className="load-modal-cloud-grid">
              {loadingCloud && cloudDrawings.length === 0 ? (
                <div className="load-modal-empty">Loading S3 drawings...</div>
              ) : cloudDrawings.length === 0 ? (
                <div className="load-modal-empty">
                  No drawings found in this group.
                </div>
              ) : (
                cloudDrawings.map((d) => (
                  <div key={d.id} className="load-modal-cloud-card">
                    <div
                      className="load-modal-cloud-thumb"
                      role="button"
                      tabIndex={0}
                      aria-label={`Open ${d.title}`}
                      onClick={() => void handleOpenCloudCard(selectedWsId, d.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void handleOpenCloudCard(selectedWsId, d.id);
                        }
                      }}
                    >
                      <img
                        src={`/api/workspaces/${encodeURIComponent(selectedWsId)}/drawings/${encodeURIComponent(d.id)}/preview?v=${encodeURIComponent(d.updatedAt)}`}
                        alt={d.title}
                        loading="lazy"
                      />
                    </div>
                    <div className="load-modal-cloud-card-info">
                      <strong>{d.title}</strong>
                      <span>
                        {d.elementCount} items ·{" "}
                        {new Date(d.updatedAt).toLocaleString()}
                      </span>
                    </div>
                    <div className="load-modal-cloud-card-actions">
                      <button
                        type="button"
                        className="load-modal-action"
                        disabled={busyId === d.id}
                        onClick={() => void handleOpenCloudCard(selectedWsId, d.id)}
                      >
                        {busyId === d.id ? "Opening..." : "Open"}
                      </button>
                      <button
                        type="button"
                        className="load-modal-danger-btn"
                        disabled={busyId === d.id}
                        title="Delete drawing"
                        onClick={() =>
                          setPendingDelete({ wsId: selectedWsId, drawing: d })
                        }
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === "drive" && (
          <div className="load-modal-body load-modal-disk">
            <label className="load-modal-checkbox load-modal-drive-toggle">
              <input
                type="checkbox"
                checked={importAsNew}
                onChange={(e) => setImportAsNew(e.target.checked)}
              />
              Create as a new drawing in current group
            </label>
            <div>
              <button
                type="button"
                className="load-modal-primary"
                disabled={openingPicker || busyId !== null}
                onClick={handleOpenDrivePicker}
              >
                {openingPicker
                  ? "Opening..."
                  : busyId
                    ? "Loading..."
                    : "Open from Google Drive..."}
              </button>
            </div>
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
      </CloudDialog>

      <CloudConfirmModal
        isOpen={Boolean(pendingDelete)}
        title="Delete drawing?"
        message={`Delete "${pendingDelete?.drawing.title || "Untitled"}" permanently from Cloud storage?`}
        confirmLabel="Delete"
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void confirmDeleteCard()}
      />
    </>
  );
};
