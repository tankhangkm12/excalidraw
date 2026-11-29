import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  createShare,
  deleteShare,
  listShares,
  updateShare,
  type CloudShareRecord,
  type DrawingMeta,
  type SharePermission,
  type ShareScope,
  type ShareVisibility,
  type WorkspaceMeta,
} from "./cloudApi";
import { CloudConfirmModal, CloudDialog } from "./CloudDialog";
import "./ShareCloudModal.scss";

export const ShareCloudModal: React.FC<{
  isOpen: boolean;
  workspace: WorkspaceMeta | undefined;
  drawings: DrawingMeta[];
  activeDrawingId: string;
  isCollabEnabled?: boolean;
  onStartLiveCollab?: () => void;
  onClose: () => void;
}> = ({
  isOpen,
  workspace,
  drawings,
  activeDrawingId,
  isCollabEnabled,
  onStartLiveCollab,
  onClose,
}) => {
  const [scope, setScope] = useState<ShareScope>("drawing");
  const [targetDrawingId, setTargetDrawingId] = useState(activeDrawingId);
  const [visibility, setVisibility] = useState<ShareVisibility>("public");
  const [permission, setPermission] = useState<SharePermission>("view");
  const [emailInput, setEmailInput] = useState("");
  const [allowedEmails, setAllowedEmails] = useState<string[]>([]);

  const [shares, setShares] = useState<CloudShareRecord[]>([]);
  const [loadingShares, setLoadingShares] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyShareId, setBusyShareId] = useState<string | null>(null);
  const [confirmRevokeShare, setConfirmRevokeShare] =
    useState<CloudShareRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [latestLink, setLatestLink] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (activeDrawingId) {
      setTargetDrawingId(activeDrawingId);
    }
    if (drawings.length === 0) {
      setScope("workspace");
    }
  }, [activeDrawingId, drawings.length, isOpen]);

  const refreshShares = useCallback(async () => {
    setLoadingShares(true);
    try {
      const list = await listShares();
      setShares(list);
    } catch (err: any) {
      setError(err?.message || "Failed to load shares");
    } finally {
      setLoadingShares(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      setLatestLink(null);
      setConfirmRevokeShare(null);
      void refreshShares();
    }
  }, [isOpen, refreshShares]);

  const activeDrawing =
    drawings.find((d) => d.id === targetDrawingId) || drawings[0];

  const addEmailsFromInput = () => {
    const parts = emailInput
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s.includes("@"));
    if (parts.length === 0) {
      return;
    }
    setAllowedEmails((prev) => {
      const set = new Set(prev);
      for (const p of parts) {
        set.add(p);
      }
      return Array.from(set);
    });
    setEmailInput("");
  };

  const copyUrl = async (url: string, tag: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(tag);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId((cur) => (cur === tag ? null : cur));
      }, 2000);
    } catch {
      setError("Could not copy automatically — please copy the link manually.");
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace) return;
    setError(null);

    const effectiveScope: ShareScope =
      drawings.length === 0 ? "workspace" : scope;
    if (effectiveScope === "drawing" && !activeDrawing?.id) {
      setError("No drawing available to share in this group.");
      return;
    }

    let nextEmails = allowedEmails;
    if (visibility === "restricted" && emailInput.trim()) {
      const extra = emailInput
        .split(/[\s,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s && s.includes("@"));
      if (extra.length > 0) {
        nextEmails = Array.from(new Set([...allowedEmails, ...extra]));
        setAllowedEmails(nextEmails);
        setEmailInput("");
      }
    }

    if (visibility === "restricted" && nextEmails.length === 0) {
      setError("Please add at least one email address to share privately.");
      return;
    }

    setSubmitting(true);
    try {
      const created = await createShare({
        scope: effectiveScope,
        workspaceId: workspace.id,
        drawingId: effectiveScope === "drawing" ? activeDrawing?.id || null : null,
        visibility,
        permission,
        allowedEmails: visibility === "restricted" ? nextEmails : [],
      });
      setShares((prev) => [created, ...prev]);
      setLatestLink(created.shareUrl);
      await copyUrl(created.shareUrl, "latest");
    } catch (err: any) {
      setError(err?.message || "Could not create share link");
    } finally {
      setSubmitting(false);
    }
  };

  const workspaceShares = workspace
    ? shares.filter((s) => s.workspaceId === workspace.id)
    : [];

  return (
    <>
      <CloudDialog
        isOpen={isOpen && Boolean(workspace)}
        onClose={onClose}
        backdropClassName="share-cloud-backdrop"
        cardClassName="share-cloud-card"
        ariaLabel="Share Diagram or Group"
      >
        {workspace && (
          <>
            <div className="share-cloud-header">
              <div>
                <h2>Share Diagram / Group</h2>
                <p>
                  Share a single page or entire group publicly or with specific
                  people by Google email.
                </p>
              </div>
              <button
                type="button"
                className="share-cloud-close"
                onClick={onClose}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <form className="share-cloud-form" onSubmit={handleCreate}>
              <div className="share-cloud-section">
                <label>What to share</label>
                <div className="share-cloud-segment">
                  <button
                    type="button"
                    className={scope === "drawing" ? "is-active" : ""}
                    disabled={drawings.length === 0}
                    onClick={() => setScope("drawing")}
                  >
                    Single Page
                    <span>
                      {drawings.length === 0
                        ? "No pages in group"
                        : activeDrawing?.title || "Current page"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={scope === "workspace" ? "is-active" : ""}
                    onClick={() => setScope("workspace")}
                  >
                    Entire Group
                    <span>
                      {workspace.name} ({drawings.length} pages)
                    </span>
                  </button>
                </div>
                {scope === "drawing" && drawings.length > 1 && (
                  <select
                    className="share-cloud-select"
                    value={activeDrawing?.id || ""}
                    onChange={(e) => setTargetDrawingId(e.target.value)}
                  >
                    {drawings.map((d) => (
                      <option key={d.id} value={d.id}>
                        Page: {d.title} ({d.elementCount} items)
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="share-cloud-section">
                <label>Who can access</label>
                <div className="share-cloud-segment">
                  <button
                    type="button"
                    className={visibility === "public" ? "is-active" : ""}
                    onClick={() => setVisibility("public")}
                  >
                    Public link
                    <span>Anyone with the link can open</span>
                  </button>
                  <button
                    type="button"
                    className={visibility === "restricted" ? "is-active" : ""}
                    onClick={() => setVisibility("restricted")}
                  >
                    Specific people
                    <span>Only invited Google emails</span>
                  </button>
                </div>
              </div>

              {visibility === "restricted" && (
                <div className="share-cloud-section">
                  <label>Invited emails</label>
                  <div className="share-cloud-email-row">
                    <input
                      type="text"
                      value={emailInput}
                      onChange={(e) => setEmailInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addEmailsFromInput();
                        }
                      }}
                      placeholder="name@gmail.com (press Enter or Add)"
                    />
                    <button type="button" onClick={addEmailsFromInput}>
                      Add
                    </button>
                  </div>
                  {allowedEmails.length > 0 && (
                    <div className="share-cloud-chips">
                      {allowedEmails.map((em) => (
                        <span key={em} className="share-cloud-chip">
                          {em}
                          <button
                            type="button"
                            onClick={() =>
                              setAllowedEmails((prev) =>
                                prev.filter((x) => x !== em),
                              )
                            }
                            title="Remove email"
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="share-cloud-section">
                <label>Permission</label>
                <div className="share-cloud-segment">
                  <button
                    type="button"
                    className={permission === "view" ? "is-active" : ""}
                    onClick={() => setPermission("view")}
                  >
                    Can view
                    <span>Read-only access</span>
                  </button>
                  <button
                    type="button"
                    className={permission === "edit" ? "is-active" : ""}
                    onClick={() => setPermission("edit")}
                  >
                    Can edit
                    <span>Edit and save changes</span>
                  </button>
                </div>
              </div>

              {error && <div className="share-cloud-error">{error}</div>}

              <button
                type="submit"
                className="share-cloud-create-btn"
                disabled={submitting}
              >
                {submitting ? "Creating Share Link..." : "Create Share Link"}
              </button>
            </form>

            {latestLink && (
              <div className="share-cloud-created">
                <input
                  type="text"
                  readOnly
                  value={latestLink}
                  onClick={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  onClick={() => copyUrl(latestLink, "latest")}
                >
                  {copiedId === "latest" ? "Copied!" : "Copy link"}
                </button>
              </div>
            )}

            <div className="share-cloud-list-title">
              Active Share Links in {workspace.name} ({workspaceShares.length})
            </div>
            <div className="share-cloud-list">
              {loadingShares && workspaceShares.length === 0 ? (
                <div className="share-cloud-empty">Loading shares...</div>
              ) : workspaceShares.length === 0 ? (
                <div className="share-cloud-empty">
                  No share links created for this group yet.
                </div>
              ) : (
                workspaceShares.map((s) => (
                  <div key={s.id} className="share-cloud-item">
                    <div className="share-cloud-item-info">
                      <strong>
                        {s.scope === "workspace"
                          ? `Group: ${s.workspaceName}`
                          : `Page: ${s.drawingTitle || "Drawing"}`}
                      </strong>
                      <div className="share-cloud-badges">
                        <span
                          className={`share-cloud-badge ${
                            s.visibility === "public"
                              ? "is-public"
                              : "is-restricted"
                          }`}
                        >
                          {s.visibility === "public"
                            ? "Public"
                            : `${s.allowedEmails.length} invited`}
                        </span>
                        <span className="share-cloud-badge">
                          {s.permission === "edit" ? "Can edit" : "View only"}
                        </span>
                      </div>
                      {s.visibility === "restricted" &&
                        s.allowedEmails.length > 0 && (
                          <small>{s.allowedEmails.join(", ")}</small>
                        )}
                    </div>
                    <div className="share-cloud-item-actions">
                      <button
                        type="button"
                        disabled={busyShareId === s.id}
                        onClick={() => copyUrl(s.shareUrl, s.id)}
                      >
                        {copiedId === s.id ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        disabled={busyShareId === s.id}
                        title="Toggle View / Edit permission"
                        onClick={async () => {
                          setError(null);
                          setBusyShareId(s.id);
                          try {
                            const nextPerm =
                              s.permission === "edit" ? "view" : "edit";
                            const updated = await updateShare(s.id, {
                              permission: nextPerm,
                            });
                            setShares((prev) =>
                              prev.map((x) =>
                                x.id === updated.id ? updated : x,
                              ),
                            );
                          } catch (err: any) {
                            setError(
                              err?.message || "Failed to update share permission",
                            );
                          } finally {
                            setBusyShareId(null);
                          }
                        }}
                      >
                        {s.permission === "edit" ? "Set View" : "Set Edit"}
                      </button>
                      <button
                        type="button"
                        className="is-danger"
                        disabled={busyShareId === s.id}
                        title="Revoke link"
                        onClick={() => setConfirmRevokeShare(s)}
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {isCollabEnabled && onStartLiveCollab && (
              <div className="share-cloud-footer">
                <span>Need real-time multi-cursor whiteboard collaboration?</span>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onStartLiveCollab();
                  }}
                >
                  Live Collaboration...
                </button>
              </div>
            )}
          </>
        )}
      </CloudDialog>

      <CloudConfirmModal
        isOpen={confirmRevokeShare !== null}
        title="Revoke Share Link"
        message={
          confirmRevokeShare
            ? `Revoke share link for "${confirmRevokeShare.scope === "workspace" ? confirmRevokeShare.workspaceName : confirmRevokeShare.drawingTitle || "Drawing"}"? Existing recipients will immediately lose access.`
            : ""
        }
        confirmLabel="Revoke"
        danger
        onCancel={() => setConfirmRevokeShare(null)}
        onConfirm={async () => {
          const target = confirmRevokeShare;
          setConfirmRevokeShare(null);
          if (!target) return;
          setError(null);
          setBusyShareId(target.id);
          try {
            const remaining = await deleteShare(target.id);
            setShares(remaining);
          } catch (err: any) {
            setError(err?.message || "Failed to revoke share link");
          } finally {
            setBusyShareId(null);
          }
        }}
      />
    </>
  );
};
