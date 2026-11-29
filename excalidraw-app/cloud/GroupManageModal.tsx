import React, { useCallback, useEffect, useState } from "react";
import {
  listDrawings,
  type DrawingMeta,
  type WorkspaceMeta,
} from "./cloudApi";
import { getCachedDrawingsList, setCachedDrawingsList } from "./cloudCache";
import "./GroupManageModal.scss";

export const GroupManageModal: React.FC<{
  isOpen: boolean;
  userId: string;
  groups: WorkspaceMeta[];
  activeGroupId: string;
  onClose: () => void;
  onSelectCloudDrawing: (groupId: string, drawingId: string) => Promise<void>;
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (groupId: string, name: string) => Promise<void>;
  onDeleteGroup: (groupId: string) => Promise<void>;
  onSwitchGroup: (groupId: string) => Promise<void>;
  onCreatePageInGroup: (groupId: string, title: string) => Promise<DrawingMeta | void>;
  onRenamePageInGroup: (groupId: string, drawingId: string, title: string) => Promise<void>;
  onDeletePageInGroup: (groupId: string, drawingId: string) => Promise<DrawingMeta[]>;
  onMovePageBetweenGroups: (
    sourceGroupId: string,
    drawingId: string,
    targetGroupId: string,
  ) => Promise<{ sourceDrawings: DrawingMeta[]; targetDrawings: DrawingMeta[] }>;
  onDuplicatePageInGroup: (
    groupId: string,
    drawingId: string,
  ) => Promise<DrawingMeta | void>;
}> = ({
  isOpen,
  userId,
  groups,
  activeGroupId,
  onClose,
  onSelectCloudDrawing,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onSwitchGroup,
  onCreatePageInGroup,
  onRenamePageInGroup,
  onDeletePageInGroup,
  onMovePageBetweenGroups,
  onDuplicatePageInGroup,
}) => {
  const [selectedGroupId, setSelectedGroupId] = useState(activeGroupId);
  const [pages, setPages] = useState<DrawingMeta[]>([]);
  const [loadingPages, setLoadingPages] = useState(false);

  const [newGroupName, setNewGroupName] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState("");
  const [newPageTitle, setNewPageTitle] = useState("");
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [editingPageTitle, setEditingPageTitle] = useState("");
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({});
  const [groupActionBusy, setGroupActionBusy] = useState(false);
  const [busyPageId, setBusyPageId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeGroupId) {
      setSelectedGroupId(activeGroupId);
    }
  }, [activeGroupId, isOpen]);

  useEffect(() => {
    if (groups.length > 0 && !groups.some((g) => g.id === selectedGroupId)) {
      setSelectedGroupId(groups[0].id);
    }
  }, [groups, selectedGroupId]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  const refreshPages = useCallback(
    async (groupId: string) => {
      if (!groupId) return;
      const cached = getCachedDrawingsList(userId, groupId);
      if (cached) {
        setPages(cached);
      } else {
        setLoadingPages(true);
      }
      setError(null);
      try {
        const res = await listDrawings(groupId);
        setPages(res.drawings);
        setCachedDrawingsList(userId, groupId, res.drawings);
      } catch (err: any) {
        setError(err?.message || "Failed to load pages");
      } finally {
        setLoadingPages(false);
      }
    },
    [userId],
  );

  useEffect(() => {
    if (isOpen && selectedGroupId) {
      void refreshPages(selectedGroupId);
    }
  }, [isOpen, selectedGroupId, refreshPages]);

  if (!isOpen) {
    return null;
  }

  const otherGroups = groups.filter((g) => g.id !== selectedGroupId);
  const selectedGroupObj = groups.find((g) => g.id === selectedGroupId);

  const handleDeletePage = async (groupId: string, page: DrawingMeta) => {
    if (!window.confirm(`Delete "${page.title}"?`)) {
      return;
    }
    setBusyPageId(page.id);
    setError(null);
    try {
      const nextPages = await onDeletePageInGroup(groupId, page.id);
      setPages(nextPages);
    } catch (err: any) {
      setError(err?.message || "Failed to delete page");
    } finally {
      setBusyPageId(null);
    }
  };

  return (
    <div className="group-modal-backdrop" onMouseDown={onClose}>
      <div
        className="group-modal-card"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="group-modal-header">
          <div>
            <h2>Manage Groups</h2>
            <p>
              Create, rename, or delete groups, manage pages, and move pages
              between groups.
            </p>
          </div>
          <button
            type="button"
            className="group-modal-close"
            onClick={onClose}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {error && <div className="group-modal-error">{error}</div>}

        <div className="group-modal-split">
          <div className="group-modal-groups-pane">
            <div className="group-modal-pane-title">Groups ({groups.length})</div>
            <form
              className="group-modal-inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                const name = newGroupName.trim();
                if (!name || groupActionBusy) return;
                setGroupActionBusy(true);
                setError(null);
                try {
                  await onCreateGroup(name);
                  setNewGroupName("");
                } catch (err: any) {
                  setError(err?.message || "Failed to create group");
                } finally {
                  setGroupActionBusy(false);
                }
              }}
            >
              <input
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="New group name..."
              />
              <button type="submit" disabled={groupActionBusy}>
                + Add
              </button>
            </form>

            <div className="group-modal-list">
              {groups.map((grp) => (
                <div
                  key={grp.id}
                  className={`group-modal-row ${
                    grp.id === selectedGroupId ? "is-selected" : ""
                  }`}
                  onClick={() => setSelectedGroupId(grp.id)}
                >
                  {editingGroupId === grp.id ? (
                    <form
                      className="group-modal-inline-edit"
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const trimmed = editingGroupName.trim();
                        if (!trimmed) return;
                        setGroupActionBusy(true);
                        try {
                          await onRenameGroup(grp.id, trimmed);
                          setEditingGroupId(null);
                        } catch (err: any) {
                          setError(err?.message || "Failed to rename group");
                        } finally {
                          setGroupActionBusy(false);
                        }
                      }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="text"
                        value={editingGroupName}
                        onChange={(e) => setEditingGroupName(e.target.value)}
                        autoFocus
                      />
                      <button type="submit" disabled={groupActionBusy}>
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingGroupId(null)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <>
                      <div className="group-modal-row-info">
                        <strong>{grp.name}</strong>
                        {grp.id === activeGroupId && (
                          <span className="group-modal-pill">Active</span>
                        )}
                      </div>
                      <div
                        className="group-modal-row-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {grp.id !== activeGroupId && (
                          <button
                            type="button"
                            title="Switch to this group"
                            onClick={async () => {
                              setGroupActionBusy(true);
                              try {
                                await onSwitchGroup(grp.id);
                                setSelectedGroupId(grp.id);
                              } finally {
                                setGroupActionBusy(false);
                              }
                            }}
                          >
                            Use
                          </button>
                        )}
                        <button
                          type="button"
                          title="Rename group"
                          onClick={() => {
                            setEditingGroupId(grp.id);
                            setEditingGroupName(grp.name);
                          }}
                        >
                          ✎
                        </button>
                        {groups.length > 1 && (
                          <button
                            type="button"
                            className="is-danger"
                            title="Delete group"
                            onClick={async () => {
                              if (
                                !window.confirm(
                                  `Delete group "${grp.name}" and all its pages?`,
                                )
                              ) {
                                return;
                              }
                              setGroupActionBusy(true);
                              try {
                                await onDeleteGroup(grp.id);
                              } catch (err: any) {
                                setError(
                                  err?.message || "Failed to delete group",
                                );
                              } finally {
                                setGroupActionBusy(false);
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

          <div className="group-modal-pages-pane">
            <div className="group-modal-pane-title">
              Pages in "{selectedGroupObj?.name || "Group"}" ({pages.length})
            </div>
            <form
              className="group-modal-inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                const title = newPageTitle.trim();
                if (!title || !selectedGroupId || groupActionBusy) return;
                setGroupActionBusy(true);
                setError(null);
                try {
                  const created = await onCreatePageInGroup(
                    selectedGroupId,
                    title,
                  );
                  if (created) {
                    setPages((prev) => [created, ...prev]);
                  } else {
                    await refreshPages(selectedGroupId);
                  }
                  setNewPageTitle("");
                } catch (err: any) {
                  setError(err?.message || "Failed to create page");
                } finally {
                  setGroupActionBusy(false);
                }
              }}
            >
              <input
                type="text"
                value={newPageTitle}
                onChange={(e) => setNewPageTitle(e.target.value)}
                placeholder="New page title..."
              />
              <button type="submit" disabled={groupActionBusy}>
                + Add Page
              </button>
            </form>

            <div className="group-modal-pages-list">
              {loadingPages && pages.length === 0 ? (
                <div className="group-modal-empty">Loading pages...</div>
              ) : pages.length === 0 ? (
                <div className="group-modal-empty">No pages yet.</div>
              ) : (
                pages.map((d) => {
                  const chosenTarget =
                    moveTargets[d.id] || otherGroups[0]?.id || "";
                  return (
                    <div key={d.id} className="group-modal-page-row">
                      <img
                        className="group-modal-page-mini-thumb"
                        src={`/api/workspaces/${encodeURIComponent(selectedGroupId)}/drawings/${encodeURIComponent(d.id)}/preview?v=${encodeURIComponent(d.updatedAt)}`}
                        alt={d.title}
                        loading="lazy"
                      />
                      <div className="group-modal-page-info">
                        {editingPageId === d.id ? (
                          <form
                            className="group-modal-inline-edit"
                            onSubmit={async (e) => {
                              e.preventDefault();
                              const trimmed = editingPageTitle.trim();
                              if (!trimmed) return;
                              setGroupActionBusy(true);
                              try {
                                await onRenamePageInGroup(
                                  selectedGroupId,
                                  d.id,
                                  trimmed,
                                );
                                setPages((prev) =>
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
                                setGroupActionBusy(false);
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
                            <button type="submit" disabled={groupActionBusy}>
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
                        <div className="group-modal-page-actions">
                          {otherGroups.length > 0 && (
                            <div className="group-modal-move-wrap">
                              <select
                                value={chosenTarget}
                                onChange={(e) =>
                                  setMoveTargets((prev) => ({
                                    ...prev,
                                    [d.id]: e.target.value,
                                  }))
                                }
                                title="Move page to group"
                              >
                                {otherGroups.map((tg) => (
                                  <option key={tg.id} value={tg.id}>
                                    {tg.name}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                disabled={busyPageId === d.id || !chosenTarget}
                                title="Move page to selected group"
                                onClick={async () => {
                                  if (!chosenTarget) return;
                                  setBusyPageId(d.id);
                                  setError(null);
                                  try {
                                    const moved =
                                      await onMovePageBetweenGroups(
                                        selectedGroupId,
                                        d.id,
                                        chosenTarget,
                                      );
                                    setPages(moved.sourceDrawings);
                                  } catch (err: any) {
                                    setError(
                                      err?.message || "Failed to move page",
                                    );
                                  } finally {
                                    setBusyPageId(null);
                                  }
                                }}
                              >
                                Move
                              </button>
                            </div>
                          )}
                          <button
                            type="button"
                            className="group-modal-open-btn"
                            disabled={busyPageId === d.id}
                            onClick={async () => {
                              setBusyPageId(d.id);
                              try {
                                await onSelectCloudDrawing(
                                  selectedGroupId,
                                  d.id,
                                );
                                onClose();
                              } finally {
                                setBusyPageId(null);
                              }
                            }}
                          >
                            Open
                          </button>
                          <button
                            type="button"
                            title="Duplicate page"
                            disabled={busyPageId === d.id}
                            onClick={async () => {
                              setBusyPageId(d.id);
                              try {
                                const copy = await onDuplicatePageInGroup(
                                  selectedGroupId,
                                  d.id,
                                );
                                if (copy) {
                                  setPages((prev) => [copy, ...prev]);
                                } else {
                                  await refreshPages(selectedGroupId);
                                }
                              } catch (err: any) {
                                setError(
                                  err?.message || "Failed to duplicate page",
                                );
                              } finally {
                                setBusyPageId(null);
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
                            disabled={busyPageId === d.id}
                            onClick={() =>
                              handleDeletePage(selectedGroupId, d)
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
      </div>
    </div>
  );
};
