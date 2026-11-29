import React, { useEffect, useRef, useState } from "react";
import type { CloudUser, DrawingMeta, WorkspaceMeta } from "./cloudApi";
import "./CloudWorkspaceBar.scss";

export type SyncStatus = "idle" | "saving" | "saved" | "error";

export interface CloudWorkspaceBarProps {
  user: CloudUser;
  workspaces: WorkspaceMeta[];
  activeWorkspaceId: string;
  drawings: DrawingMeta[];
  activeDrawingId: string;
  syncStatus: SyncStatus;
  onSelectWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: (name: string) => void;
  onRenameWorkspace: (workspaceId: string, name: string) => void;
  onDeleteWorkspace: (workspaceId: string) => void;
  onSelectDrawing: (drawingId: string) => void;
  onCreateDrawing: (title: string) => void;
  onRenameDrawing: (drawingId: string, title: string) => void;
  onDeleteDrawing: (drawingId: string) => void;
  onManualSave: () => void;
  onSaveToDrive: () => void;
  onOpenLoadModal: () => void;
  onOpenMcp: () => void;
  onLogout: () => void;
}

export const CloudWorkspaceBar: React.FC<CloudWorkspaceBarProps> = ({
  user,
  workspaces,
  activeWorkspaceId,
  drawings,
  activeDrawingId,
  syncStatus,
  onSelectWorkspace,
  onCreateWorkspace,
  onRenameWorkspace,
  onDeleteWorkspace,
  onSelectDrawing,
  onCreateDrawing,
  onRenameDrawing,
  onDeleteDrawing,
  onManualSave,
  onSaveToDrive,
  onOpenLoadModal,
  onOpenMcp,
  onLogout,
}) => {
  const [openMenu, setOpenMenu] = useState<
    null | "workspaces" | "drawings" | "user"
  >(null);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [newDrawingTitle, setNewDrawingTitle] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const activeDrawing = drawings.find((d) => d.id === activeDrawingId);

  const syncLabel =
    syncStatus === "saving"
      ? "Saving..."
      : syncStatus === "saved"
        ? "Saved"
        : syncStatus === "error"
          ? "Sync error"
          : "Cloud";

  return (
    <div className="cloud-ws-bar" ref={rootRef}>
      {/* Workspace selector */}
      <div className="cloud-ws-dropdown">
        <button
          type="button"
          className="cloud-ws-btn"
          onClick={() =>
            setOpenMenu((prev) => (prev === "workspaces" ? null : "workspaces"))
          }
          title="Switch workspace"
        >
          <span className="cloud-ws-badge">WS</span>
          <span className="cloud-ws-name">
            {activeWorkspace?.name || "Workspace"}
          </span>
          <span className="cloud-ws-caret">▾</span>
        </button>

        {openMenu === "workspaces" && (
          <div className="cloud-ws-popover">
            <div className="cloud-ws-popover-header">Workspaces</div>
            <div className="cloud-ws-list">
              {workspaces.map((ws) => (
                <div
                  key={ws.id}
                  className={`cloud-ws-item ${
                    ws.id === activeWorkspaceId ? "is-active" : ""
                  }`}
                >
                  <button
                    type="button"
                    className="cloud-ws-item-main"
                    onClick={() => {
                      onSelectWorkspace(ws.id);
                      setOpenMenu(null);
                    }}
                  >
                    {ws.name}
                  </button>
                  <button
                    type="button"
                    className="cloud-ws-icon-btn"
                    title="Rename workspace"
                    onClick={() => {
                      const next = window.prompt("Rename workspace:", ws.name);
                      if (next && next.trim()) {
                        onRenameWorkspace(ws.id, next.trim());
                      }
                    }}
                  >
                    ✎
                  </button>
                  {workspaces.length > 1 && (
                    <button
                      type="button"
                      className="cloud-ws-icon-btn is-danger"
                      title="Delete workspace"
                      onClick={() => {
                        if (
                          window.confirm(
                            `Delete workspace "${ws.name}" and all its drawings?`,
                          )
                        ) {
                          onDeleteWorkspace(ws.id);
                        }
                      }}
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
            <form
              className="cloud-ws-create-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (newWorkspaceName.trim()) {
                  onCreateWorkspace(newWorkspaceName.trim());
                  setNewWorkspaceName("");
                  setOpenMenu(null);
                }
              }}
            >
              <input
                type="text"
                placeholder="New workspace name..."
                value={newWorkspaceName}
                onChange={(e) => setNewWorkspaceName(e.target.value)}
              />
              <button type="submit">Add</button>
            </form>
          </div>
        )}
      </div>

      {/* Drawing selector + sync status */}
      <div className="cloud-ws-dropdown">
        <button
          type="button"
          className="cloud-ws-btn"
          onClick={() =>
            setOpenMenu((prev) => (prev === "drawings" ? null : "drawings"))
          }
          title="Manage cloud drawings in this workspace"
        >
          <span className="cloud-ws-name">
            {activeDrawing?.title || "Untitled"}
          </span>
          <span className={`cloud-ws-sync is-${syncStatus}`}>{syncLabel}</span>
          <span className="cloud-ws-caret">▾</span>
        </button>

        {openMenu === "drawings" && (
          <div className="cloud-ws-popover">
            <div className="cloud-ws-popover-header">
              <span>Drawings ({drawings.length})</span>
              <div style={{ display: "inline-flex", gap: "8px" }}>
                <button
                  type="button"
                  className="cloud-ws-save-now"
                  onClick={() => {
                    setOpenMenu(null);
                    onOpenLoadModal();
                  }}
                >
                  Load...
                </button>
                <button
                  type="button"
                  className="cloud-ws-save-now"
                  onClick={() => {
                    setOpenMenu(null);
                    onSaveToDrive();
                  }}
                >
                  Save to Drive
                </button>
                <button
                  type="button"
                  className="cloud-ws-save-now"
                  onClick={onManualSave}
                >
                  Save now
                </button>
              </div>
            </div>
            <div className="cloud-ws-list">
              {drawings.map((d) => (
                <div
                  key={d.id}
                  className={`cloud-ws-item ${
                    d.id === activeDrawingId ? "is-active" : ""
                  }`}
                >
                  <button
                    type="button"
                    className="cloud-ws-item-main"
                    onClick={() => {
                      onSelectDrawing(d.id);
                      setOpenMenu(null);
                    }}
                  >
                    <span>{d.title}</span>
                    <small>{d.elementCount} items</small>
                  </button>
                  <button
                    type="button"
                    className="cloud-ws-icon-btn"
                    title="Rename drawing"
                    onClick={() => {
                      const next = window.prompt("Rename drawing:", d.title);
                      if (next && next.trim()) {
                        onRenameDrawing(d.id, next.trim());
                      }
                    }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className="cloud-ws-icon-btn is-danger"
                    title="Delete drawing"
                    onClick={() => {
                      if (window.confirm(`Delete drawing "${d.title}"?`)) {
                        onDeleteDrawing(d.id);
                      }
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <form
              className="cloud-ws-create-form"
              onSubmit={(e) => {
                e.preventDefault();
                const title = newDrawingTitle.trim() || "Untitled";
                onCreateDrawing(title);
                setNewDrawingTitle("");
                setOpenMenu(null);
              }}
            >
              <input
                type="text"
                placeholder="New drawing title..."
                value={newDrawingTitle}
                onChange={(e) => setNewDrawingTitle(e.target.value)}
              />
              <button type="submit">New</button>
            </form>
          </div>
        )}
      </div>

      {/* Personal MCP button */}
      <button
        type="button"
        className="cloud-ws-btn"
        onClick={onOpenMcp}
        title="Create or manage your personal MCP endpoint"
      >
        <span className="cloud-ws-badge">MCP</span>
        <span>My MCP</span>
      </button>

      {/* User profile */}
      <div className="cloud-ws-dropdown">
        <button
          type="button"
          className="cloud-ws-avatar-btn"
          onClick={() =>
            setOpenMenu((prev) => (prev === "user" ? null : "user"))
          }
          title={user.email}
        >
          {user.picture ? (
            <img src={user.picture} alt={user.name} referrerPolicy="no-referrer" />
          ) : (
            <span>{user.name.slice(0, 1).toUpperCase()}</span>
          )}
        </button>

        {openMenu === "user" && (
          <div className="cloud-ws-popover cloud-ws-popover--right">
            <div className="cloud-ws-user-info">
              <strong>{user.name}</strong>
              <span>{user.email}</span>
            </div>
            <button
              type="button"
              className="cloud-ws-logout-btn"
              onClick={onLogout}
            >
              Sign out
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
