import React, { useCallback, useEffect, useRef, useState } from "react";
import type { CloudUser, DrawingMeta, WorkspaceMeta } from "./cloudApi";
import { CloudConfirmModal, CloudPromptModal } from "./CloudDialog";
import "./CloudWorkspaceBar.scss";

export type SyncStatus = "idle" | "saving" | "saved" | "unsaved" | "error";

export interface CloudWorkspaceBarProps {
  user: CloudUser;
  workspaces: WorkspaceMeta[];
  activeWorkspaceId: string;
  drawings: DrawingMeta[];
  activeDrawingId: string;
  syncStatus: SyncStatus;
  onSelectWorkspace: (workspaceId: string) => void | Promise<void>;
  onCreateWorkspace: (name: string) => void | Promise<void>;
  onRenameWorkspace: (workspaceId: string, name: string) => void | Promise<void>;
  onDeleteWorkspace: (workspaceId: string) => void | Promise<void>;
  onSelectDrawing: (drawingId: string) => void | Promise<void>;
  onCreateDrawing: (title: string) => void | Promise<void>;
  onRenameDrawing: (drawingId: string, title: string) => void | Promise<void>;
  onDeleteDrawing: (drawingId: string) => void | Promise<void>;
  onManualSave: () => void | Promise<void>;
  onOpenLoadModal: () => void;
  onOpenGroupManager?: () => void;
  onError?: (message: string) => void;
  onLogout: () => void | Promise<void>;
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
  onOpenLoadModal,
  onOpenGroupManager,
  onError,
  onLogout,
}) => {
  const [openMenu, setOpenMenu] = useState<
    null | "workspaces" | "drawings" | "user"
  >(null);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [newDrawingTitle, setNewDrawingTitle] = useState("");
  const [promptTarget, setPromptTarget] = useState<
    | null
    | { type: "rename_workspace"; id: string; title: string }
    | { type: "rename_drawing"; id: string; title: string }
  >(null);
  const [confirmTarget, setConfirmTarget] = useState<
    | null
    | { type: "delete_workspace"; id: string; title: string }
    | { type: "delete_drawing"; id: string; title: string }
  >(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const runAsync = useCallback(
    (action: () => void | Promise<void>, fallbackMessage: string) => {
      try {
        Promise.resolve(action()).catch((err: any) => {
          onError?.(err?.message || fallbackMessage);
        });
      } catch (err: any) {
        onError?.(err?.message || fallbackMessage);
      }
    },
    [onError],
  );

  useEffect(() => {
    if (!openMenu) {
      return;
    }
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenu]);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const activeDrawing = drawings.find((d) => d.id === activeDrawingId);

  const syncLabel =
    syncStatus === "saving"
      ? "Saving..."
      : syncStatus === "saved"
        ? "Saved"
        : syncStatus === "unsaved"
          ? "Unsaved"
          : syncStatus === "error"
            ? "Sync error"
            : "Cloud";

  return (
    <div className="cloud-ws-bar" ref={rootRef}>
      {/* Group selector */}
      <div className="cloud-ws-dropdown">
        <button
          type="button"
          className="cloud-ws-btn"
          aria-haspopup="menu"
          aria-expanded={openMenu === "workspaces"}
          onClick={() =>
            setOpenMenu((prev) => (prev === "workspaces" ? null : "workspaces"))
          }
          title="Switch group"
        >
          <span className="cloud-ws-badge">GP</span>
          <span className="cloud-ws-name">
            {activeWorkspace?.name || "Group"}
          </span>
          <span className="cloud-ws-caret">▾</span>
        </button>

        {openMenu === "workspaces" && (
          <div className="cloud-ws-popover" role="menu" aria-label="Groups">
            <div className="cloud-ws-popover-header">
              <span>Groups</span>
              {onOpenGroupManager && (
                <button
                  type="button"
                  className="cloud-ws-save-now"
                  onClick={() => {
                    setOpenMenu(null);
                    onOpenGroupManager();
                  }}
                >
                  Manage...
                </button>
              )}
            </div>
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
                      setOpenMenu(null);
                      runAsync(
                        () => onSelectWorkspace(ws.id),
                        "Failed to switch group",
                      );
                    }}
                  >
                    <span>{ws.name}</span>
                  </button>
                  <button
                    type="button"
                    className="cloud-ws-icon-btn"
                    title="Rename group"
                    aria-label={`Rename group ${ws.name}`}
                    onClick={() => {
                      setOpenMenu(null);
                      setPromptTarget({
                        type: "rename_workspace",
                        id: ws.id,
                        title: ws.name,
                      });
                    }}
                  >
                    ✎
                  </button>
                  {workspaces.length > 1 && (
                    <button
                      type="button"
                      className="cloud-ws-icon-btn is-danger"
                      title="Delete group"
                      aria-label={`Delete group ${ws.name}`}
                      onClick={() => {
                        setOpenMenu(null);
                        setConfirmTarget({
                          type: "delete_workspace",
                          id: ws.id,
                          title: ws.name,
                        });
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
                const trimmed = newWorkspaceName.trim();
                if (trimmed) {
                  setNewWorkspaceName("");
                  setOpenMenu(null);
                  runAsync(
                    () => onCreateWorkspace(trimmed),
                    "Failed to create group",
                  );
                }
              }}
            >
              <input
                type="text"
                placeholder="New group name..."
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
          aria-haspopup="menu"
          aria-expanded={openMenu === "drawings"}
          onClick={() =>
            setOpenMenu((prev) => (prev === "drawings" ? null : "drawings"))
          }
          title="Manage cloud drawings in this group"
        >
          <span className="cloud-ws-name">
            {activeDrawing?.title || "Untitled"}
          </span>
          <span className={`cloud-ws-sync is-${syncStatus}`}>{syncLabel}</span>
          <span className="cloud-ws-caret">▾</span>
        </button>

        {openMenu === "drawings" && (
          <div className="cloud-ws-popover" role="menu" aria-label="Drawings">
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
                  Open...
                </button>
                <button
                  type="button"
                  className="cloud-ws-save-now"
                  onClick={() => {
                    runAsync(onManualSave, "Failed to save drawing");
                  }}
                >
                  Save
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
                      setOpenMenu(null);
                      runAsync(
                        () => onSelectDrawing(d.id),
                        "Failed to switch drawing",
                      );
                    }}
                  >
                    <span>{d.title}</span>
                    <small>{d.elementCount} items</small>
                  </button>
                  <button
                    type="button"
                    className="cloud-ws-icon-btn"
                    title="Rename drawing"
                    aria-label={`Rename drawing ${d.title}`}
                    onClick={() => {
                      setOpenMenu(null);
                      setPromptTarget({
                        type: "rename_drawing",
                        id: d.id,
                        title: d.title,
                      });
                    }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className="cloud-ws-icon-btn is-danger"
                    title="Delete drawing"
                    aria-label={`Delete drawing ${d.title}`}
                    onClick={() => {
                      setOpenMenu(null);
                      setConfirmTarget({
                        type: "delete_drawing",
                        id: d.id,
                        title: d.title,
                      });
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
                setNewDrawingTitle("");
                setOpenMenu(null);
                runAsync(
                  () => onCreateDrawing(title),
                  "Failed to create drawing",
                );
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

      {/* User profile */}
      <div className="cloud-ws-dropdown">
        <button
          type="button"
          className="cloud-ws-avatar-btn"
          aria-haspopup="menu"
          aria-expanded={openMenu === "user"}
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
          <div
            className="cloud-ws-popover cloud-ws-popover--right"
            role="menu"
            aria-label="Account"
          >
            <div className="cloud-ws-user-info">
              <strong>{user.name}</strong>
              <span>{user.email}</span>
            </div>
            <button
              type="button"
              className="cloud-ws-logout-btn"
              onClick={() => {
                setOpenMenu(null);
                runAsync(onLogout, "Failed to sign out");
              }}
            >
              Sign out
            </button>
          </div>
        )}
      </div>

      <CloudPromptModal
        isOpen={promptTarget !== null}
        title={
          promptTarget?.type === "rename_workspace"
            ? "Rename Group"
            : "Rename Drawing"
        }
        initialValue={promptTarget?.title || ""}
        placeholder={
          promptTarget?.type === "rename_workspace"
            ? "Group name..."
            : "Drawing title..."
        }
        submitLabel="Rename"
        onCancel={() => setPromptTarget(null)}
        onSubmit={(nextTitle) => {
          const current = promptTarget;
          setPromptTarget(null);
          if (!current) return;
          if (current.type === "rename_workspace") {
            runAsync(
              () => onRenameWorkspace(current.id, nextTitle),
              "Failed to rename group",
            );
          } else {
            runAsync(
              () => onRenameDrawing(current.id, nextTitle),
              "Failed to rename drawing",
            );
          }
        }}
      />

      <CloudConfirmModal
        isOpen={confirmTarget !== null}
        title={
          confirmTarget?.type === "delete_workspace"
            ? "Delete Group"
            : "Delete Drawing"
        }
        message={
          confirmTarget?.type === "delete_workspace"
            ? `Delete group "${confirmTarget.title}" and all its drawings? This cannot be undone.`
            : `Delete drawing "${confirmTarget?.title || ""}"? This cannot be undone.`
        }
        confirmLabel="Delete"
        danger
        onCancel={() => setConfirmTarget(null)}
        onConfirm={() => {
          const current = confirmTarget;
          setConfirmTarget(null);
          if (!current) return;
          if (current.type === "delete_workspace") {
            runAsync(
              () => onDeleteWorkspace(current.id),
              "Failed to delete group",
            );
          } else {
            runAsync(
              () => onDeleteDrawing(current.id),
              "Failed to delete drawing",
            );
          }
        }}
      />
    </div>
  );
};
