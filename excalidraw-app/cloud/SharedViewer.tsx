import React, { useCallback, useEffect, useRef, useState } from "react";
import { CaptureUpdateAction, Excalidraw } from "@excalidraw/excalidraw";
import { restoreAppState, restoreElements } from "@excalidraw/excalidraw/data/restore";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { useHandleAppTheme } from "../useHandleAppTheme";
import { CloudLoginScreen } from "./CloudLoginScreen";
import {
  createDrawing,
  createSharedDrawing,
  fetchMe,
  fetchSharedDrawing,
  fetchSharedView,
  listWorkspaces,
  logout,
  saveDrawing,
  saveSharedDrawing,
  type CloudDrawingData,
  type CloudUser,
  type DrawingMeta,
  type PublicShareView,
} from "./cloudApi";
import { CloudConfirmModal, CloudPromptModal } from "./CloudDialog";
import { generateDrawingThumbnail } from "./thumbnail";
import "./SharedViewer.scss";

export const PENDING_SHARE_STORAGE_KEY = "exc_pending_share_id";

export const SharedViewer: React.FC<{
  shareId: string;
}> = ({ shareId }) => {
  const [excalidrawAPI, setExcalidrawAPI] =
    useState<ExcalidrawImperativeAPI | null>(null);
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "needsAuth" }
    | { status: "error"; message: string; currentEmail?: string }
    | {
        status: "ready";
        share: PublicShareView;
        drawings: DrawingMeta[];
        initialDrawing: CloudDrawingData | null;
      }
  >({ status: "loading" });

  const [viewerUser, setViewerUser] = useState<CloudUser | null>(null);
  const [activeDrawingId, setActiveDrawingId] = useState("");
  const [saving, setSaving] = useState(false);
  const [copying, setCopying] = useState(false);
  const [creatingPage, setCreatingPage] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [showNewPagePrompt, setShowNewPagePrompt] = useState(false);
  const [pendingSwitchDrawingId, setPendingSwitchDrawingId] = useState<
    string | null
  >(null);
  const appliedInitialRef = useRef(false);
  const lastSavedSigRef = useRef("");
  const pageReqSeqRef = useRef(0);

  const { editorTheme, setAppTheme } = useHandleAppTheme();

  const computeSceneSig = (elements: readonly any[]) =>
    elements
      .map((el) => `${el.id}:${el.version}:${el.isDeleted ? 1 : 0}`)
      .join("|");

  useEffect(() => {
    let cancelled = false;
    appliedInitialRef.current = false;
    lastSavedSigRef.current = "";
    setDirty(false);
    setActiveDrawingId("");
    setState({ status: "loading" });

    (async () => {
      try {
        const [sharedRes, me] = await Promise.all([
          fetchSharedView(shareId),
          fetchMe().catch(() => null),
        ]);
        if (cancelled) return;
        setViewerUser(me);
        try {
          localStorage.removeItem(PENDING_SHARE_STORAGE_KEY);
        } catch {
          // ignore
        }
        const firstId =
          sharedRes.initialDrawing?.meta.id || sharedRes.drawings[0]?.id || "";
        setActiveDrawingId(firstId);
        setState({
          status: "ready",
          share: sharedRes.share,
          drawings: sharedRes.drawings,
          initialDrawing: sharedRes.initialDrawing,
        });
      } catch (err: any) {
        if (cancelled) return;
        if (err?.status === 401 || err?.needsAuth) {
          try {
            localStorage.setItem(PENDING_SHARE_STORAGE_KEY, shareId);
          } catch {
            // ignore
          }
          setState({ status: "needsAuth" });
          return;
        }
        setState({
          status: "error",
          message: err?.message || "Could not open shared link",
          currentEmail: err?.currentEmail,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shareId]);

  const applyDrawingData = useCallback(
    (data: CloudDrawingData | null) => {
      if (!excalidrawAPI || !data) return;
      const elements = restoreElements(data.scene.elements as any, null, {
        repairBindings: true,
        deleteInvisibleElements: true,
      });
      const appState = restoreAppState(
        {
          ...(data.scene.appState || {}),
          name: data.meta.title,
        },
        excalidrawAPI.getAppState(),
      );
      lastSavedSigRef.current = computeSceneSig(elements);
      setDirty(false);
      excalidrawAPI.updateScene({
        elements,
        appState,
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      const fileList = Object.values(data.files || {});
      if (fileList.length) {
        excalidrawAPI.addFiles(fileList as any);
      }
    },
    [excalidrawAPI],
  );

  useEffect(() => {
    if (
      state.status === "ready" &&
      excalidrawAPI &&
      !appliedInitialRef.current
    ) {
      appliedInitialRef.current = true;
      applyDrawingData(state.initialDrawing);
    }
  }, [state, excalidrawAPI, applyDrawingData]);

  const loadSharedPage = useCallback(
    async (drawingId: string) => {
      const seq = ++pageReqSeqRef.current;
      try {
        const loaded = await fetchSharedDrawing(shareId, drawingId);
        if (seq !== pageReqSeqRef.current) return;
        setActiveDrawingId(loaded.meta.id);
        applyDrawingData(loaded);
      } catch (err: any) {
        if (seq !== pageReqSeqRef.current) return;
        excalidrawAPI?.setToast({
          message: err?.message || "Failed to load shared page",
        });
      }
    },
    [shareId, applyDrawingData, excalidrawAPI],
  );

  const handleSelectPage = async (drawingId: string) => {
    if (drawingId === activeDrawingId) return;
    if (state.status === "ready" && state.share.permission === "edit" && dirty) {
      setPendingSwitchDrawingId(drawingId);
      return;
    }
    await loadSharedPage(drawingId);
  };

  const handleSaveShared = useCallback(async () => {
    if (!excalidrawAPI || !activeDrawingId || state.status !== "ready") return;
    if (state.share.permission !== "edit" || saving) return;
    setSaving(true);
    try {
      const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
      const appState = excalidrawAPI.getAppState();
      const files = excalidrawAPI.getFiles();
      const thumbnailDataUrl = await generateDrawingThumbnail(
        elements,
        appState,
        files,
      );
      const updated = await saveSharedDrawing(shareId, activeDrawingId, {
        elements,
        appState: {
          viewBackgroundColor: appState.viewBackgroundColor,
          gridSize: appState.gridSize,
          gridStep: appState.gridStep,
          gridModeEnabled: appState.gridModeEnabled,
          name: appState.name,
        },
        files,
        thumbnailDataUrl,
      });
      lastSavedSigRef.current = computeSceneSig(elements);
      setDirty(false);
      setState((prev) =>
        prev.status === "ready"
          ? {
              ...prev,
              drawings: prev.drawings.map((d) =>
                d.id === updated.id ? updated : d,
              ),
            }
          : prev,
      );
      excalidrawAPI.setToast({ message: `Saved "${updated.title}"` });
    } catch (err: any) {
      excalidrawAPI.setToast({
        message: err?.message || "Failed to save shared drawing",
      });
    } finally {
      setSaving(false);
    }
  }, [excalidrawAPI, activeDrawingId, state, shareId, saving]);

  useEffect(() => {
    if (state.status !== "ready" || state.share.permission !== "edit") {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "s"
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (!showNewPagePrompt && !pendingSwitchDrawingId) {
          void handleSaveShared();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    state,
    showNewPagePrompt,
    pendingSwitchDrawingId,
    handleSaveShared,
  ]);

  const handleCreateSharedPage = async (title: string) => {
    if (state.status !== "ready" || creatingPage) return;
    setCreatingPage(true);
    try {
      const created = await createSharedDrawing(shareId, title);
      setState((prev) =>
        prev.status === "ready"
          ? { ...prev, drawings: [created, ...prev.drawings] }
          : prev,
      );
      await loadSharedPage(created.id);
    } catch (err: any) {
      excalidrawAPI?.setToast({
        message: err?.message || "Failed to create shared page",
      });
    } finally {
      setCreatingPage(false);
    }
  };

  const handleCopyToMyCloud = async () => {
    if (!excalidrawAPI || !viewerUser) return;
    setCopying(true);
    try {
      const wsIndex = await listWorkspaces();
      const targetWs =
        wsIndex.activeWorkspaceId || wsIndex.workspaces[0]?.id;
      if (!targetWs) return;
      const baseTitle = excalidrawAPI.getName() || "Shared Drawing";
      const created = await createDrawing(targetWs, `${baseTitle} (Copy)`);
      const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
      const appState = excalidrawAPI.getAppState();
      const files = excalidrawAPI.getFiles();
      const thumbnailDataUrl = await generateDrawingThumbnail(
        elements,
        appState,
        files,
      );
      await saveDrawing(targetWs, created.id, {
        title: created.title,
        elements,
        appState: {
          viewBackgroundColor: appState.viewBackgroundColor,
          gridSize: appState.gridSize,
          gridStep: appState.gridStep,
          gridModeEnabled: appState.gridModeEnabled,
          name: created.title,
        },
        files,
        thumbnailDataUrl,
      });
      excalidrawAPI.setToast({
        message: `Saved copy "${created.title}" to your Cloud group`,
      });
    } catch (err: any) {
      excalidrawAPI.setToast({
        message: err?.message || "Failed to copy drawing",
      });
    } finally {
      setCopying(false);
    }
  };

  if (state.status === "loading") {
    return (
      <div className="shared-viewer-loading">Loading shared Excalidraw...</div>
    );
  }

  if (state.status === "needsAuth") {
    return (
      <CloudLoginScreen notice="Sign in with an invited Google account to access this shared link." />
    );
  }

  if (state.status === "error") {
    return (
      <div className="shared-viewer-error-wrap">
        <div className="shared-viewer-error-card">
          <h2>Cannot Open Shared Link</h2>
          <p>{state.message}</p>
          <div className="shared-viewer-error-actions">
            {state.currentEmail && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    localStorage.setItem(PENDING_SHARE_STORAGE_KEY, shareId);
                  } catch {
                    // ignore
                  }
                  await logout().catch(() => {});
                  window.location.href = "/api/auth/google";
                }}
              >
                Switch Google Account
              </button>
            )}
            <a href="/" className="is-primary">
              Go to My Group
            </a>
          </div>
        </div>
      </div>
    );
  }

  const { share, drawings } = state;
  const isEditable = share.permission === "edit";

  return (
    <div style={{ width: "100%", height: "100vh" }}>
      <Excalidraw
        onExcalidrawAPI={(api) => setExcalidrawAPI(api)}
        viewModeEnabled={!isEditable}
        theme={editorTheme}
        onThemeChange={setAppTheme}
        onChange={(elements) => {
          if (isEditable && appliedInitialRef.current) {
            const sig = computeSceneSig(elements);
            setDirty(sig !== lastSavedSigRef.current);
          }
        }}
        UIOptions={{
          canvasActions: {
            toggleTheme: true,
          },
        }}
        renderTopRightUI={() => (
          <div className="shared-bar">
            <div className="shared-bar-pill">
              <strong>
                {share.scope === "workspace"
                  ? share.workspaceName
                  : share.drawingTitle || "Shared Page"}
              </strong>
              <span className="shared-bar-tag">
                {share.visibility === "public" ? "Public" : "Invited"} ·{" "}
                {isEditable ? "Can edit" : "View only"}
              </span>
            </div>

            {share.scope === "workspace" && drawings.length > 0 && (
              <select
                className="shared-bar-select"
                value={activeDrawingId}
                onChange={(e) => {
                  void handleSelectPage(e.target.value);
                }}
              >
                {drawings.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </select>
            )}

            {share.scope === "workspace" && isEditable && (
              <button
                type="button"
                className="shared-bar-btn"
                disabled={creatingPage}
                onClick={() => setShowNewPagePrompt(true)}
              >
                {creatingPage ? "Creating..." : "+ New page"}
              </button>
            )}

            {isEditable && (
              <button
                type="button"
                className="shared-bar-btn is-primary"
                disabled={saving}
                onClick={() => {
                  void handleSaveShared();
                }}
              >
                {saving ? "Saving..." : dirty ? "Save *" : "Save"}
              </button>
            )}

            {viewerUser && (
              <button
                type="button"
                className="shared-bar-btn"
                disabled={copying}
                onClick={() => {
                  void handleCopyToMyCloud();
                }}
              >
                {copying ? "Copying..." : "Copy to my Cloud"}
              </button>
            )}

            <a href="/" className="shared-bar-btn">
              {viewerUser ? "My Group" : "Sign in"}
            </a>
          </div>
        )}
      />

      <CloudPromptModal
        isOpen={showNewPagePrompt}
        title="New Shared Page"
        initialValue="Untitled"
        placeholder="Page title..."
        submitLabel="Create"
        onCancel={() => setShowNewPagePrompt(false)}
        onSubmit={(title) => {
          setShowNewPagePrompt(false);
          void handleCreateSharedPage(title);
        }}
      />

      <CloudConfirmModal
        isOpen={pendingSwitchDrawingId !== null}
        title="Unsaved Changes"
        message="You have unsaved edits on this shared page. Switch pages without saving?"
        confirmLabel="Switch page"
        danger
        onCancel={() => setPendingSwitchDrawingId(null)}
        onConfirm={() => {
          const targetId = pendingSwitchDrawingId;
          setPendingSwitchDrawingId(null);
          if (targetId) {
            void loadSharedPage(targetId);
          }
        }}
      />
    </div>
  );
};
