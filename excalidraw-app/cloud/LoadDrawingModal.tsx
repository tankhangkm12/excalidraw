import React, { useCallback, useEffect, useState } from "react";
import {
  getDrivePickerConfig,
  listDrawings,
  readGoogleDriveFile,
  type DrawingMeta,
  type WorkspaceMeta,
} from "./cloudApi";
import { getCachedDrawingsList, setCachedDrawingsList } from "./cloudCache";
import "./LoadDrawingModal.scss";

export type LoadSourceTab = "cloud" | "workspaces" | "drive" | "disk";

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
  onCreateWorkspace: (name: string) => Promise<void>;
  onRenameWorkspace: (workspaceId: string, name: string) => Promise<void>;
  onDeleteWorkspace: (workspaceId: string) => Promise<void>;
  onSwitchWorkspace: (workspaceId: string) => Promise<void>;
  onCreatePageInWorkspace: (
    workspaceId: string,
    title: string,
  ) => Promise<DrawingMeta | void>;
  onRenamePageInWorkspace: (
    workspaceId: string,
    drawingId: string,
    title: string,
  ) => Promise<void>;
  onDeletePageInWorkspace: (
    workspaceId: string,
    drawingId: string,
  ) => Promise<DrawingMeta[]>;
  onMovePageBetweenWorkspaces: (
    sourceWorkspaceId: string,
    drawingId: string,
    targetWorkspaceId: string,
  ) => Promise<{ sourceDrawings: DrawingMeta[]; targetDrawings: DrawingMeta[] }>;
  onDuplicatePageInWorkspace: (
    workspaceId: string,
    drawingId: string,
  ) => Promise<DrawingMeta | void>;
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
  onCreateWorkspace,
  onRenameWorkspace,
  onDeleteWorkspace,
  onSwitchWorkspace,
  onCreatePageInWorkspace,
  onRenamePageInWorkspace,
  onDeletePageInWorkspace,
  onMovePageBetweenWorkspaces,
  onDuplicatePageInWorkspace,
  onImportSceneContent,
}) => {
  const [tab, setTab] = useState<LoadSourceTab>("cloud");
  const [selectedWsId, setSelectedWsId] = useState(activeWorkspaceId);
  const [cloudDrawings, setCloudDrawings] = useState<DrawingMeta[]>([]);
  const [loadingCloud, setLoadingCloud] = useState(false);

  const [newWsName, setNewWsName] = useState("");
  const [editingWsId, setEditingWsId] = useState<string | null>(null);
  const [editingWsName, setEditingWsName] = useState("");
  const [newPageTitle, setNewPageTitle] = useState("");
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [editingPageTitle, setEditingPageTitle] = useState("");
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({});
  const [wsActionBusy, setWsActionBusy] = useState(false);

  const [openingPicker, setOpeningPicker] = useState(false);
  const [importAsNew, setImportAsNew] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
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

  useEffect(() => {
    if (!isOpen) return;
    if ((tab === "cloud" || tab === "workspaces") && selectedWsId) {
      refreshCloudList(selectedWsId);
    }
  }, [isOpen, tab, selectedWsId, refreshCloudList]);

  if (!isOpen) {
    return null;
  }

  const handleConnectDriveAndPick = () => {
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
        void handleOpenDrivePicker();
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

  const otherWorkspaces = workspaces.filter((w) => w.id !== selectedWsId);
  const selectedWorkspaceObj = workspaces.find((w) => w.id === selectedWsId);

  const handleDeleteCard = async (wsId: string, d: DrawingMeta) => {
    if (!window.confirm(`Delete "${d.title}"?`)) {
      return;
    }
    setBusyId(d.id);
    setError(null);
    try {
      const nextDrawings = await onDeletePageInWorkspace(wsId, d.id);
      setCloudDrawings(nextDrawings);
    } catch (err: any) {
      setError(err?.message || "Failed to delete drawing");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="load-modal-backdrop" onMouseDown={onClose}>
      <div
        className={`load-modal-card ${
          tab === "cloud" || tab === "workspaces" ? "is-wide" : ""
        }`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="load-modal-header">
          <div>
            <h2>Load &amp; Manage</h2>
            <p>
              Open drawings, manage workspaces, or move pages across workspaces.
            </p>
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
            className={tab === "workspaces" ? "is-active" : ""}
            onClick={() => setTab("workspaces")}
          >
            Workspaces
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
            <div className="load-modal-cloud-grid">
              {loadingCloud && cloudDrawings.length === 0 ? (
                <div className="load-modal-empty">Loading S3 drawings...</div>
              ) : cloudDrawings.length === 0 ? (
                <div className="load-modal-empty">
                  No drawings found in this workspace.
                </div>
              ) : (
                cloudDrawings.map((d) => (
                  <div key={d.id} className="load-modal-cloud-card">
                    <div
                      className="load-modal-cloud-thumb"
                      onClick={async () => {
                        if (busyId) return;
                        setBusyId(d.id);
                        try {
                          await onSelectCloudDrawing(selectedWsId, d.id);
                          onClose();
                        } finally {
                          setBusyId(null);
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
                      <button
                        type="button"
                        className="load-modal-danger-btn"
                        disabled={busyId === d.id}
                        title="Delete drawing"
                        onClick={() => handleDeleteCard(selectedWsId, d)}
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

        {tab === "workspaces" && (
          <div className="load-modal-body load-modal-ws-split">
            <div className="load-modal-ws-pane">
              <div className="load-modal-pane-title">
                Workspaces ({workspaces.length})
              </div>
              <form
                className="load-modal-inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const name = newWsName.trim();
                  if (!name || wsActionBusy) return;
                  setWsActionBusy(true);
                  setError(null);
                  try {
                    await onCreateWorkspace(name);
                    setNewWsName("");
                  } catch (err: any) {
                    setError(err?.message || "Failed to create workspace");
                  } finally {
                    setWsActionBusy(false);
                  }
                }}
              >
                <input
                  type="text"
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                  placeholder="New workspace name..."
                />
                <button type="submit" disabled={wsActionBusy}>
                  + Add
                </button>
              </form>

              <div className="load-modal-ws-list">
                {workspaces.map((ws) => (
                  <div
                    key={ws.id}
                    className={`load-modal-ws-row ${
                      ws.id === selectedWsId ? "is-selected" : ""
                    }`}
                    onClick={() => setSelectedWsId(ws.id)}
                  >
                    {editingWsId === ws.id ? (
                      <form
                        className="load-modal-inline-edit"
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const trimmed = editingWsName.trim();
                          if (!trimmed) return;
                          setWsActionBusy(true);
                          try {
                            await onRenameWorkspace(ws.id, trimmed);
                            setEditingWsId(null);
                          } catch (err: any) {
                            setError(err?.message || "Failed to rename workspace");
                          } finally {
                            setWsActionBusy(false);
                          }
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="text"
                          value={editingWsName}
                          onChange={(e) => setEditingWsName(e.target.value)}
                          autoFocus
                        />
                        <button type="submit" disabled={wsActionBusy}>
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingWsId(null)}
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <>
                        <div className="load-modal-ws-row-info">
                          <strong>{ws.name}</strong>
                          {ws.id === activeWorkspaceId && (
                            <span className="load-modal-pill">Active</span>
                          )}
                        </div>
                        <div
                          className="load-modal-ws-row-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {ws.id !== activeWorkspaceId && (
                            <button
                              type="button"
                              title="Switch to this workspace"
                              onClick={async () => {
                                setWsActionBusy(true);
                                try {
                                  await onSwitchWorkspace(ws.id);
                                  setSelectedWsId(ws.id);
                                } finally {
                                  setWsActionBusy(false);
                                }
                              }}
                            >
                              Use
                            </button>
                          )}
                          <button
                            type="button"
                            title="Rename workspace"
                            onClick={() => {
                              setEditingWsId(ws.id);
                              setEditingWsName(ws.name);
                            }}
                          >
                            ✎
                          </button>
                          {workspaces.length > 1 && (
                            <button
                              type="button"
                              className="is-danger"
                              title="Delete workspace"
                              onClick={async () => {
                                if (
                                  !window.confirm(
                                    `Delete workspace "${ws.name}" and all its pages?`,
                                  )
                                ) {
                                  return;
                                }
                                setWsActionBusy(true);
                                try {
                                  await onDeleteWorkspace(ws.id);
                                } catch (err: any) {
                                  setError(
                                    err?.message || "Failed to delete workspace",
                                  );
                                } finally {
                                  setWsActionBusy(false);
                                }
                              }}
                            >
                              ✕
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="load-modal-pages-pane">
              <div className="load-modal-pane-title">
                Pages in "{selectedWorkspaceObj?.name || "Workspace"}" (
                {cloudDrawings.length})
              </div>
              <form
                className="load-modal-inline-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const title = newPageTitle.trim();
                  if (!title || !selectedWsId || wsActionBusy) return;
                  setWsActionBusy(true);
                  setError(null);
                  try {
                    const created = await onCreatePageInWorkspace(
                      selectedWsId,
                      title,
                    );
                    if (created) {
                      setCloudDrawings((prev) => [created, ...prev]);
                    } else {
                      await refreshCloudList(selectedWsId);
                    }
                    setNewPageTitle("");
                  } catch (err: any) {
                    setError(err?.message || "Failed to create page");
                  } finally {
                    setWsActionBusy(false);
                  }
                }}
              >
                <input
                  type="text"
                  value={newPageTitle}
                  onChange={(e) => setNewPageTitle(e.target.value)}
                  placeholder="New page title..."
                />
                <button type="submit" disabled={wsActionBusy}>
                  + Add Page
                </button>
              </form>

              <div className="load-modal-pages-list">
                {loadingCloud && cloudDrawings.length === 0 ? (
                  <div className="load-modal-empty">Loading pages...</div>
                ) : cloudDrawings.length === 0 ? (
                  <div className="load-modal-empty">No pages yet.</div>
                ) : (
                  cloudDrawings.map((d) => {
                    const chosenTarget =
                      moveTargets[d.id] || otherWorkspaces[0]?.id || "";
                    return (
                      <div key={d.id} className="load-modal-page-row">
                        <img
                          className="load-modal-page-mini-thumb"
                          src={`/api/workspaces/${encodeURIComponent(selectedWsId)}/drawings/${encodeURIComponent(d.id)}/preview?v=${encodeURIComponent(d.updatedAt)}`}
                          alt={d.title}
                          loading="lazy"
                        />
                        <div className="load-modal-page-info">
                          {editingPageId === d.id ? (
                            <form
                              className="load-modal-inline-edit"
                              onSubmit={async (e) => {
                                e.preventDefault();
                                const trimmed = editingPageTitle.trim();
                                if (!trimmed) return;
                                setWsActionBusy(true);
                                try {
                                  await onRenamePageInWorkspace(
                                    selectedWsId,
                                    d.id,
                                    trimmed,
                                  );
                                  setCloudDrawings((prev) =>
                                    prev.map((x) =>
                                      x.id === d.id
                                        ? { ...x, title: trimmed }
                                        : x,
                                    ),
                                  );
                                  setEditingPageId(null);
                                } catch (err: any) {
                                  setError(
                                    err?.message || "Failed to rename page",
                                  );
                                } finally {
                                  setWsActionBusy(false);
                                }
                              }}
                            >
                              <input
                                type="text"
                                value={editingPageTitle}
                                onChange={(e) =>
                                  setEditingPageTitle(e.target.value)
                                }
                                autoFocus
                              />
                              <button type="submit" disabled={wsActionBusy}>
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingPageId(null)}
                              >
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <>
                              <strong>{d.title}</strong>
                              <span>
                                {d.elementCount} items ·{" "}
                                {new Date(d.updatedAt).toLocaleString()}
                              </span>
                            </>
                          )}
                        </div>
                        {editingPageId !== d.id && (
                          <div className="load-modal-page-actions">
                            {otherWorkspaces.length > 0 && (
                              <div className="load-modal-move-group">
                                <select
                                  value={chosenTarget}
                                  onChange={(e) =>
                                    setMoveTargets((prev) => ({
                                      ...prev,
                                      [d.id]: e.target.value,
                                    }))
                                  }
                                  title="Move page to workspace"
                                >
                                  {otherWorkspaces.map((tw) => (
                                    <option key={tw.id} value={tw.id}>
                                      {tw.name}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  disabled={busyId === d.id || !chosenTarget}
                                  title="Move page to selected workspace"
                                  onClick={async () => {
                                    if (!chosenTarget) return;
                                    setBusyId(d.id);
                                    setError(null);
                                    try {
                                      const moved =
                                        await onMovePageBetweenWorkspaces(
                                          selectedWsId,
                                          d.id,
                                          chosenTarget,
                                        );
                                      setCloudDrawings(moved.sourceDrawings);
                                    } catch (err: any) {
                                      setError(
                                        err?.message || "Failed to move page",
                                      );
                                    } finally {
                                      setBusyId(null);
                                    }
                                  }}
                                >
                                  Move
                                </button>
                              </div>
                            )}
                            <button
                              type="button"
                              className="load-modal-action"
                              disabled={busyId === d.id}
                              onClick={async () => {
                                setBusyId(d.id);
                                try {
                                  await onSelectCloudDrawing(
                                    selectedWsId,
                                    d.id,
                                  );
                                  onClose();
                                } finally {
                                  setBusyId(null);
                                }
                              }}
                            >
                              Open
                            </button>
                            <button
                              type="button"
                              title="Duplicate page"
                              disabled={busyId === d.id}
                              onClick={async () => {
                                setBusyId(d.id);
                                try {
                                  const copy = await onDuplicatePageInWorkspace(
                                    selectedWsId,
                                    d.id,
                                  );
                                  if (copy) {
                                    setCloudDrawings((prev) => [copy, ...prev]);
                                  } else {
                                    await refreshCloudList(selectedWsId);
                                  }
                                } catch (err: any) {
                                  setError(
                                    err?.message || "Failed to duplicate page",
                                  );
                                } finally {
                                  setBusyId(null);
                                }
                              }}
                            >
                              Copy
                            </button>
                            <button
                              type="button"
                              title="Rename page"
                              onClick={() => {
                                setEditingPageId(d.id);
                                setEditingPageTitle(d.title);
                              }}
                            >
                              ✎
                            </button>
                            <button
                              type="button"
                              className="is-danger"
                              title="Delete page"
                              disabled={busyId === d.id}
                              onClick={() =>
                                handleDeleteCard(selectedWsId, d)
                              }
                            >
                              ✕
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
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
              Create as a new drawing in current workspace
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
                    : "Google Drive"}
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
      </div>
    </div>
  );
};
