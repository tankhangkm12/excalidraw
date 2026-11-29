import {
  Excalidraw,
  LiveCollaborationTrigger,
  TTDDialogTrigger,
  CaptureUpdateAction,
  reconcileElements,
  useEditorInterface,
  ExcalidrawAPIProvider,
  useExcalidrawAPI,
} from "@excalidraw/excalidraw";
import { trackEvent } from "@excalidraw/excalidraw/analytics";
import {
  CommandPalette,
  DEFAULT_CATEGORIES,
} from "@excalidraw/excalidraw/components/CommandPalette/CommandPalette";
import { ErrorDialog } from "@excalidraw/excalidraw/components/ErrorDialog";
import { OverwriteConfirmDialog } from "@excalidraw/excalidraw/components/OverwriteConfirm/OverwriteConfirm";
import { openConfirmModal } from "@excalidraw/excalidraw/components/OverwriteConfirm/OverwriteConfirmState";
import Trans from "@excalidraw/excalidraw/components/Trans";
import {
  APP_NAME,
  EVENT,
  VERSION_TIMEOUT,
  debounce,
  getVersion,
  getFrame,
  isTestEnv,
  preventUnload,
  resolvablePromise,
  isRunningInIframe,
  isDevEnv,
} from "@excalidraw/common";
import polyfill from "@excalidraw/excalidraw/polyfill";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { saveAsJSON, serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { t } from "@excalidraw/excalidraw/i18n";

import {
  usersIcon,
  share,
} from "@excalidraw/excalidraw/components/icons";
import { isElementLink } from "@excalidraw/element";
import {
  bumpElementVersions,
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw/data/restore";
import { newElementWith } from "@excalidraw/element";
import { isInitializedImageElement } from "@excalidraw/element";
import clsx from "clsx";
import {
  parseLibraryTokensFromUrl,
  useHandleLibrary,
} from "@excalidraw/excalidraw/data/library";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { RestoredDataState } from "@excalidraw/excalidraw/data/restore";
import type {
  FileId,
  NonDeletedExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  ExcalidrawImperativeAPI,
  BinaryFiles,
  ExcalidrawInitialDataState,
  UIAppState,
  ExcalidrawProps,
} from "@excalidraw/excalidraw/types";
import type { ResolutionType } from "@excalidraw/common/utility-types";
import type { ResolvablePromise } from "@excalidraw/common/utils";

import CustomStats from "./CustomStats";
import {
  Provider,
  useAtom,
  useAtomValue,
  useAtomWithInitialValue,
  appJotaiStore,
} from "./app-jotai";
import {
  FIREBASE_STORAGE_PREFIXES,
  STORAGE_KEYS,
  SYNC_BROWSER_TABS_TIMEOUT,
} from "./app_constants";
import Collab, {
  collabAPIAtom,
  isCollaboratingAtom,
  isOfflineAtom,
  userToFollowAtom,
} from "./collab/Collab";
import { AppFooter } from "./components/AppFooter";
import { AppMainMenu } from "./components/AppMainMenu";
import { AppWelcomeScreen } from "./components/AppWelcomeScreen";
import { TopErrorBoundary } from "./components/TopErrorBoundary";

import {
  getCollaborationLinkData,
  importFromBackend,
  isCollaborationLink,
} from "./data";

import { updateStaleImageStatuses } from "./data/FileManager";
import { FileStatusStore } from "./data/fileStatusStore";
import {
  importFromLocalStorage,
  importUsernameFromLocalStorage,
} from "./data/localStorage";

import { loadFilesFromFirebase } from "./data/firebase";
import {
  LibraryIndexedDBAdapter,
  LibraryLocalStorageMigrationAdapter,
  LocalData,
  localStorageQuotaExceededAtom,
} from "./data/LocalData";
import { isBrowserStorageStateNewer } from "./data/tabSync";
import { ShareDialog, shareDialogStateAtom } from "./share/ShareDialog";
import CollabError, { collabErrorIndicatorAtom } from "./collab/CollabError";
import { useHandleAppTheme } from "./useHandleAppTheme";
import { getPreferredLanguage } from "./app-language/language-detector";
import { useAppLangCode } from "./app-language/language-state";
import DebugCanvas, {
  debugRenderer,
  isVisualDebuggerEnabled,
  loadSavedDebugState,
} from "./components/DebugCanvas";
import { useSimulatedCollaborators } from "./debugCollaborators";
import { AIComponents } from "./components/AI";
import { CloudLoginScreen } from "./cloud/CloudLoginScreen";
import { ExportToCloudS3 } from "./cloud/ExportToCloudS3";
import { ExportToGoogleDrive } from "./cloud/ExportToGoogleDrive";
import { ExportToImageCard } from "./cloud/ExportToImageCard";
import { GroupManageModal } from "./cloud/GroupManageModal";
import { LoadDrawingModal } from "./cloud/LoadDrawingModal";
import { McpModal } from "./cloud/McpModal";
import { SaveNameModal, type SaveTargetKind } from "./cloud/SaveNameModal";
import { ShareCloudModal } from "./cloud/ShareCloudModal";
import {
  PENDING_SHARE_STORAGE_KEY,
  SharedViewer,
} from "./cloud/SharedViewer";
import { generateDrawingThumbnail } from "./cloud/thumbnail";
import {
  clearMemoryCache,
  clearUserLocalCache,
  deleteCachedDrawing,
  deleteWorkspaceCache,
  getCachedDrawing,
  getCachedDrawingFromIdb,
  getCachedDrawingsList,
  getCachedWorkspaces,
  setCachedDrawing,
  setCachedDrawingsList,
  setCachedWorkspaces,
} from "./cloud/cloudCache";
import {
  CloudWorkspaceBar,
  type SyncStatus,
} from "./cloud/CloudWorkspaceBar";
import {
  createDrawing,
  createWorkspace,
  deleteDrawing,
  deleteWorkspace,
  duplicateDrawing,
  fetchMe,
  getDrawing,
  listDrawings,
  listWorkspaces,
  logout,
  moveDrawing,
  renameDrawing,
  saveDrawing,
  saveToGoogleDrive,
  updateWorkspace,
  type CloudUser,
  type DrawingMeta,
  type WorkspaceMeta,
} from "./cloud/cloudApi";

import "./index.scss";

import type { CollabAPI } from "./collab/Collab";

polyfill();

window.EXCALIDRAW_THROTTLE_RENDER = true;

declare global {
  interface BeforeInstallPromptEventChoiceResult {
    outcome: "accepted" | "dismissed";
  }

  interface BeforeInstallPromptEvent extends Event {
    prompt(): Promise<void>;
    userChoice: Promise<BeforeInstallPromptEventChoiceResult>;
  }

  interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent;
  }
}

let pwaEvent: BeforeInstallPromptEvent | null = null;

// Adding a listener outside of the component as it may (?) need to be
// subscribed early to catch the event.
//
// Also note that it will fire only if certain heuristics are met (user has
// used the app for some time, etc.)
window.addEventListener(
  "beforeinstallprompt",
  (event: BeforeInstallPromptEvent) => {
    // prevent Chrome <= 67 from automatically showing the prompt
    event.preventDefault();
    // cache for later use
    pwaEvent = event;
  },
);

let isSelfEmbedding = false;

if (window.self !== window.top) {
  try {
    const parentUrl = new URL(document.referrer);
    const currentUrl = new URL(window.location.href);
    if (parentUrl.origin === currentUrl.origin) {
      isSelfEmbedding = true;
    }
  } catch (error) {
    // ignore
  }
}

const shareableLinkConfirmDialog = {
  title: t("overwriteConfirm.modal.shareableLink.title"),
  description: (
    <Trans
      i18nKey="overwriteConfirm.modal.shareableLink.description"
      bold={(text) => <strong>{text}</strong>}
      br={() => <br />}
    />
  ),
  actionLabel: t("overwriteConfirm.modal.shareableLink.button"),
  color: "danger",
} as const;

const initializeScene = async (opts: {
  collabAPI: CollabAPI | null;
  excalidrawAPI: ExcalidrawImperativeAPI;
}): Promise<
  { scene: ExcalidrawInitialDataState | null } & (
    | { isExternalScene: true; id: string; key: string }
    | { isExternalScene: false; id?: null; key?: null }
  )
> => {
  const searchParams = new URLSearchParams(window.location.search);
  const id = searchParams.get("id");
  const jsonBackendMatch = window.location.hash.match(
    /^#json=([a-zA-Z0-9_-]+),([a-zA-Z0-9_-]+)$/,
  );
  const externalUrlMatch = window.location.hash.match(/^#url=(.*)$/);

  const localDataState = importFromLocalStorage();

  let scene: Omit<
    RestoredDataState,
    // we're not storing files in the scene database/localStorage, and instead
    // fetch them async from a different store
    "files"
  > & {
    scrollToContent?: boolean;
  } = {
    elements: restoreElements(localDataState?.elements, null, {
      repairBindings: true,
      deleteInvisibleElements: true,
    }),
    appState: restoreAppState(localDataState?.appState, null),
  };

  let roomLinkData = getCollaborationLinkData(window.location.href);
  const isExternalScene = !!(id || jsonBackendMatch || roomLinkData);
  if (isExternalScene) {
    if (
      // don't prompt if scene is empty
      !scene.elements.length ||
      // don't prompt for collab scenes because we don't override local storage
      roomLinkData ||
      // otherwise, prompt whether user wants to override current scene
      (await openConfirmModal(shareableLinkConfirmDialog))
    ) {
      if (jsonBackendMatch) {
        const imported = await importFromBackend(
          jsonBackendMatch[1],
          jsonBackendMatch[2],
        );

        scene = {
          elements: bumpElementVersions(
            restoreElements(imported.elements, null, {
              repairBindings: true,
              deleteInvisibleElements: true,
            }),
            localDataState?.elements,
          ),
          appState: restoreAppState(
            imported.appState,
            // local appState when importing from backend to ensure we restore
            // localStorage user settings which we do not persist on server.
            localDataState?.appState,
          ),
        };
      }
      scene.scrollToContent = true;
      if (!roomLinkData) {
        window.history.replaceState({}, APP_NAME, window.location.origin);
      }
    } else {
      // https://github.com/excalidraw/excalidraw/issues/1919
      if (document.hidden) {
        return new Promise((resolve, reject) => {
          window.addEventListener(
            "focus",
            () => initializeScene(opts).then(resolve).catch(reject),
            {
              once: true,
            },
          );
        });
      }

      roomLinkData = null;
      window.history.replaceState({}, APP_NAME, window.location.origin);
    }
  } else if (externalUrlMatch) {
    window.history.replaceState({}, APP_NAME, window.location.origin);

    const url = externalUrlMatch[1];
    try {
      const request = await fetch(window.decodeURIComponent(url));
      const data = await loadFromBlob(await request.blob(), null, null);
      if (
        !scene.elements.length ||
        (await openConfirmModal(shareableLinkConfirmDialog))
      ) {
        return { scene: data, isExternalScene };
      }
    } catch (error: any) {
      return {
        scene: {
          appState: {
            errorMessage: t("alerts.invalidSceneUrl"),
          },
        },
        isExternalScene,
      };
    }
  }

  if (roomLinkData && opts.collabAPI) {
    const { excalidrawAPI } = opts;

    const scene = await opts.collabAPI.startCollaboration(roomLinkData);

    return {
      // when collaborating, the state may have already been updated at this
      // point (we may have received updates from other clients), so reconcile
      // elements and appState with existing state
      scene: {
        ...scene,
        appState: {
          ...restoreAppState(
            {
              ...scene?.appState,
              theme: localDataState?.appState?.theme || scene?.appState?.theme,
            },
            excalidrawAPI.getAppState(),
          ),
          // necessary if we're invoking from a hashchange handler which doesn't
          // go through App.initializeScene() that resets this flag
          isLoading: false,
        },
        elements: reconcileElements(
          scene?.elements || [],
          excalidrawAPI.getSceneElementsIncludingDeleted() as RemoteExcalidrawElement[],
          excalidrawAPI.getAppState(),
        ),
      },
      isExternalScene: true,
      id: roomLinkData.roomId,
      key: roomLinkData.roomKey,
    };
  } else if (scene) {
    return isExternalScene && jsonBackendMatch
      ? {
          scene,
          isExternalScene,
          id: jsonBackendMatch[1],
          key: jsonBackendMatch[2],
        }
      : { scene, isExternalScene: false };
  }
  return { scene: null, isExternalScene: false };
};

function computeQuickSnapshotHash(
  elements: readonly { versionNonce: number }[],
  appState: Partial<AppState>,
  files: Record<string, unknown>,
): string {
  let xor = 0;
  for (let i = 0; i < elements.length; i++) {
    xor ^= elements[i].versionNonce;
  }
  const fileKeys = Object.keys(files).sort().join(",");
  return `${elements.length}:${xor}:${fileKeys}:${appState.name ?? ""}:${appState.viewBackgroundColor ?? ""}:${appState.gridModeEnabled ? 1 : 0}:${appState.gridSize ?? ""}:${appState.gridStep ?? ""}`;
}

const ExcalidrawWrapper = ({
  user,
  onLogout,
}: {
  user: CloudUser;
  onLogout: () => void;
}) => {
  const excalidrawAPI = useExcalidrawAPI();

  const [errorMessage, setErrorMessage] = useState("");
  const isCollabDisabled = isRunningInIframe();

  const [workspaces, setWorkspaces] = useState<WorkspaceMeta[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState("");
  const [drawings, setDrawings] = useState<DrawingMeta[]>([]);
  const [activeDrawingId, setActiveDrawingId] = useState("");
  const [syncStatus, _setSyncStatus] = useState<SyncStatus>("idle");
  const syncStatusRef = useRef<SyncStatus>("idle");
  const setSyncStatus = useCallback((next: SyncStatus) => {
    syncStatusRef.current = next;
    _setSyncStatus(next);
  }, []);
  const [isMcpModalOpen, setIsMcpModalOpen] = useState(false);
  const [isGroupModalOpen, setIsGroupModalOpen] = useState(false);
  const [isLoadModalOpen, setIsLoadModalOpen] = useState(false);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const [saveModalTarget, setSaveModalTarget] = useState<SaveTargetKind | null>(
    null,
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeTargetRef = useRef<{
    workspaceId: string;
    drawingId: string;
  }>({ workspaceId: "", drawingId: "" });
  const savedFileIdsRef = useRef<Set<string>>(new Set());
  const loadedSnapshotHashRef = useRef<string>("");
  const dirtyLocalTargetsRef = useRef<Set<string>>(new Set());
  const isSwitchingSceneRef = useRef(false);
  const openRequestIdRef = useRef(0);
  const workspaceSwitchIdRef = useRef(0);

  const { editorTheme, appTheme, setAppTheme } = useHandleAppTheme();

  const [langCode, setLangCode] = useAppLangCode();

  const editorInterface = useEditorInterface();

  // initial state
  // ---------------------------------------------------------------------------

  const initialStatePromiseRef = useRef<{
    promise: ResolvablePromise<ExcalidrawInitialDataState | null>;
  }>({ promise: null! });
  if (!initialStatePromiseRef.current.promise) {
    initialStatePromiseRef.current.promise =
      resolvablePromise<ExcalidrawInitialDataState | null>();
  }

  const debugCanvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    trackEvent("load", "frame", getFrame());
    // Delayed so that the app has a time to load the latest SW
    setTimeout(() => {
      trackEvent("load", "version", getVersion());
    }, VERSION_TIMEOUT);
  }, []);

  const [, setShareDialogState] = useAtom(shareDialogStateAtom);
  const [collabAPI] = useAtom(collabAPIAtom);
  const [isCollaborating] = useAtomWithInitialValue(isCollaboratingAtom, () => {
    return isCollaborationLink(window.location.href);
  });
  const collabError = useAtomValue(collabErrorIndicatorAtom);
  const userToFollow = useAtomValue(userToFollowAtom);

  const viewportStatusFrame = useMemo(
    () =>
      userToFollow
        ? {
            border: "var(--color-primary-hover)",
            label: {
              label: (
                <>
                  Following{" "}
                  <span
                    style={{
                      display: "block",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      maxWidth: 100,
                    }}
                    title={userToFollow.username}
                  >
                    {userToFollow.username}
                  </span>
                </>
              ),
              onClose: () => collabAPI?.setUserToFollow(null),
            },
          }
        : null,
    [userToFollow, collabAPI],
  );

  useHandleLibrary({
    excalidrawAPI,
    adapter: LibraryIndexedDBAdapter,
    // TODO maybe remove this in several months (shipped: 24-03-11)
    migrationAdapter: LibraryLocalStorageMigrationAdapter,
  });

  const [, forceRefresh] = useState(false);

  useEffect(() => {
    if (isDevEnv()) {
      const debugState = loadSavedDebugState();

      if (debugState.enabled && !window.visualDebug) {
        window.visualDebug = {
          data: [],
        };
      } else {
        delete window.visualDebug;
      }
      forceRefresh((prev) => !prev);
    }
  }, [excalidrawAPI]);

  // ?collaborators=<N> — populate the canvas with N static fake
  // collaborators for exercising avatar/UserList UI without a real
  // collab room
  useSimulatedCollaborators(excalidrawAPI);

  // ---------------------------------------------------------------------------
  // Hoisted loadImages
  // ---------------------------------------------------------------------------
  const loadImages = useCallback(
    (data: ResolutionType<typeof initializeScene>, isInitialLoad = false) => {
      if (!data.scene || !excalidrawAPI) {
        return;
      }

      if (collabAPI?.isCollaborating()) {
        if (data.scene.elements) {
          collabAPI
            .fetchImageFilesFromFirebase({
              elements: data.scene.elements,
              forceFetchFiles: true,
            })
            .then(({ loadedFiles, erroredFiles }) => {
              excalidrawAPI.addFiles(loadedFiles);
              updateStaleImageStatuses({
                excalidrawAPI,
                erroredFiles,
                elements: excalidrawAPI.getSceneElementsIncludingDeleted(),
              });
            });
        }
      } else {
        const fileIds =
          data.scene.elements?.reduce((acc, element) => {
            if (isInitializedImageElement(element)) {
              return acc.concat(element.fileId);
            }
            return acc;
          }, [] as FileId[]) || [];

        if (data.isExternalScene) {
          if (fileIds.length) {
            // Direct Firebase call (not through FileManager), so track manually
            FileStatusStore.updateStatuses(
              fileIds.map((id) => [id, "loading"]),
            );
          }
          loadFilesFromFirebase(
            `${FIREBASE_STORAGE_PREFIXES.shareLinkFiles}/${data.id}`,
            data.key,
            fileIds,
          ).then(({ loadedFiles, erroredFiles }) => {
            excalidrawAPI.addFiles(loadedFiles);
            updateStaleImageStatuses({
              excalidrawAPI,
              erroredFiles,
              elements: excalidrawAPI.getSceneElementsIncludingDeleted(),
            });
            FileStatusStore.updateStatuses([
              ...loadedFiles.map((f) => [f.id, "loaded"] as [FileId, "loaded"]),
              ...[...erroredFiles.keys()].map(
                (id) => [id, "error"] as [FileId, "error"],
              ),
            ]);
          });
        } else if (isInitialLoad) {
          if (fileIds.length) {
            LocalData.fileStorage
              .getFiles(fileIds)
              .then(async ({ loadedFiles, erroredFiles }) => {
                if (loadedFiles.length) {
                  excalidrawAPI.addFiles(loadedFiles);
                }
                updateStaleImageStatuses({
                  excalidrawAPI,
                  erroredFiles,
                  elements: excalidrawAPI.getSceneElementsIncludingDeleted(),
                });
              });
          }
          // on fresh load, clear unused files from IDB (from previous
          // session)
          LocalData.fileStorage.clearObsoleteFiles({
            currentFileIds: fileIds,
          });
        }
      }
    },
    [collabAPI, excalidrawAPI],
  );

  // Cache unsaved local changes when switching drawings/workspaces or hiding tab (zero work on stroke/onChange)
  const cacheCurrentDrawingLocally = useCallback(() => {
    if (!excalidrawAPI || isSwitchingSceneRef.current) {
      return;
    }
    const { workspaceId, drawingId } = activeTargetRef.current;
    if (!workspaceId || !drawingId) {
      return;
    }
    const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
    const appState = excalidrawAPI.getAppState();
    const files = excalidrawAPI.getFiles();
    const currentHash = computeQuickSnapshotHash(elements, appState, files);
    if (currentHash === loadedSnapshotHashRef.current) {
      return;
    }
    const prevCached = getCachedDrawing(user.id, workspaceId, drawingId);
    const updatedAt = prevCached?.meta?.updatedAt || "";
    dirtyLocalTargetsRef.current.add(`${workspaceId}:${drawingId}`);
    setCachedDrawing(
      user.id,
      workspaceId,
      drawingId,
      {
        meta: {
          id: drawingId,
          title: prevCached?.meta?.title || appState.name || "Untitled",
          createdAt: prevCached?.meta?.createdAt || new Date().toISOString(),
          updatedAt,
          elementCount: elements.filter((e) => !e.isDeleted).length,
        },
        scene: {
          type: "excalidraw",
          version: 2,
          elements: [...elements],
          appState: {
            viewBackgroundColor: appState.viewBackgroundColor,
            gridSize: appState.gridSize,
            gridStep: appState.gridStep,
            gridModeEnabled: appState.gridModeEnabled,
            name: appState.name,
          },
          updatedAt,
        },
        files,
      },
      { dirty: true },
    );
  }, [excalidrawAPI, user.id]);

  useEffect(() => {
    (window as any).__excalidrawFlushDraft = cacheCurrentDrawingLocally;
    return () => {
      if ((window as any).__excalidrawFlushDraft === cacheCurrentDrawingLocally) {
        delete (window as any).__excalidrawFlushDraft;
      }
    };
  }, [cacheCurrentDrawingLocally]);

  const prefetchWorkspaceDrawings = useCallback(
    (workspaceId: string, drawingList: DrawingMeta[], excludeId?: string) => {
      for (const d of drawingList.slice(0, 6)) {
        if (d.id === excludeId) continue;
        if (!getCachedDrawing(user.id, workspaceId, d.id)) {
          getDrawing(workspaceId, d.id)
            .then((fresh) => setCachedDrawing(user.id, workspaceId, d.id, fresh))
            .catch(() => {});
        }
      }
    },
    [user.id],
  );

  const resetToBlankWorkspaceState = useCallback(
    (workspaceId: string) => {
      if (!excalidrawAPI) return;
      isSwitchingSceneRef.current = true;
      try {
        activeTargetRef.current = { workspaceId, drawingId: "" };
        setActiveDrawingId("");
        savedFileIdsRef.current = new Set();
        loadedSnapshotHashRef.current = "";
        excalidrawAPI.resetScene();
        setSyncStatus("idle");
      } finally {
        isSwitchingSceneRef.current = false;
      }
    },
    [excalidrawAPI, setSyncStatus],
  );

  const openCloudDrawing = useCallback(
    async (
      workspaceId: string,
      drawingId: string,
      isInitialResolve = false,
    ) => {
      if (!excalidrawAPI) {
        return;
      }
      const reqId = ++openRequestIdRef.current;
      isSwitchingSceneRef.current = true;
      const applyToCanvas = (
        data: Awaited<ReturnType<typeof getDrawing>>,
        resolveInitial: boolean,
        keepDirtyHash = false,
      ) => {
        savedFileIdsRef.current = new Set(Object.keys(data.files || {}));
        const restoredElements = restoreElements(
          data.scene.elements as any,
          null,
          { repairBindings: true, deleteInvisibleElements: true },
        );
        const restoredAppState = restoreAppState(
          {
            ...(data.scene.appState || {}),
            name: data.meta.title,
          },
          excalidrawAPI.getAppState(),
        );
        const filesList = Object.values(data.files || {});
        if (!keepDirtyHash) {
          loadedSnapshotHashRef.current = computeQuickSnapshotHash(
            restoredElements,
            restoredAppState,
            data.files || {},
          );
        } else {
          loadedSnapshotHashRef.current = "__dirty_local_draft__";
        }

        if (resolveInitial) {
          initialStatePromiseRef.current.promise.resolve({
            elements: restoredElements,
            appState: restoredAppState,
            files: data.files || {},
          });
          if (filesList.length) {
            excalidrawAPI.addFiles(filesList as any);
          }
        } else {
          excalidrawAPI.updateScene({
            elements: restoredElements,
            appState: restoredAppState,
            captureUpdate: CaptureUpdateAction.IMMEDIATELY,
          });
          if (filesList.length) {
            excalidrawAPI.addFiles(filesList as any);
          }
        }
      };

      try {
        activeTargetRef.current = { workspaceId, drawingId };
        setActiveWorkspaceId(workspaceId);
        setActiveDrawingId(drawingId);
        try {
          localStorage.setItem(`exc_cloud_${user.id}_ws`, workspaceId);
          localStorage.setItem(
            `exc_cloud_${user.id}_dwg_${workspaceId}`,
            drawingId,
          );
        } catch {
          // ignore storage errors
        }

        const targetKey = `${workspaceId}:${drawingId}`;
        let cached = getCachedDrawing(user.id, workspaceId, drawingId);
        if (!cached) {
          cached = await getCachedDrawingFromIdb(user.id, workspaceId, drawingId);
          if (reqId !== openRequestIdRef.current) {
            return;
          }
        }

        if (cached) {
          const isDirty =
            Boolean(cached.dirty) || dirtyLocalTargetsRef.current.has(targetKey);
          if (isDirty) {
            dirtyLocalTargetsRef.current.add(targetKey);
          }
          applyToCanvas(cached, isInitialResolve, isDirty);
          setSyncStatus(isDirty ? "unsaved" : "saved");
          isSwitchingSceneRef.current = false;

          // Refresh silently from S3 in background only if no unsaved local draft and request still active
          const cachedUpdatedAt = cached.meta?.updatedAt || "";
          getDrawing(workspaceId, drawingId)
            .then((fresh) => {
              if (
                reqId !== openRequestIdRef.current ||
                dirtyLocalTargetsRef.current.has(targetKey)
              ) {
                return;
              }
              setCachedDrawing(user.id, workspaceId, drawingId, fresh);
              if (
                activeTargetRef.current.workspaceId === workspaceId &&
                activeTargetRef.current.drawingId === drawingId &&
                fresh.meta.updatedAt > cachedUpdatedAt
              ) {
                isSwitchingSceneRef.current = true;
                try {
                  applyToCanvas(fresh, false);
                  setSyncStatus("saved");
                } finally {
                  isSwitchingSceneRef.current = false;
                }
              }
            })
            .catch(() => {});
          return;
        }

        const data = await getDrawing(workspaceId, drawingId);
        if (reqId !== openRequestIdRef.current) {
          return;
        }
        setCachedDrawing(user.id, workspaceId, drawingId, data);
        applyToCanvas(data, isInitialResolve);
        setSyncStatus("saved");
      } finally {
        if (reqId === openRequestIdRef.current) {
          isSwitchingSceneRef.current = false;
        }
      }
    },
    [excalidrawAPI, setSyncStatus, user.id],
  );

  const handleSelectWorkspace = useCallback(
    async (workspaceId: string) => {
      if (workspaceId === activeWorkspaceId) {
        return;
      }
      const swId = ++workspaceSwitchIdRef.current;
      cacheCurrentDrawingLocally();
      const cachedList = getCachedDrawingsList(user.id, workspaceId);
      if (cachedList && cachedList.length > 0) {
        setDrawings(cachedList);
        let rememberedId = cachedList[0].id;
        try {
          const r = localStorage.getItem(
            `exc_cloud_${user.id}_dwg_${workspaceId}`,
          );
          if (r && cachedList.some((d) => d.id === r)) {
            rememberedId = r;
          }
        } catch {
          // ignore
        }
        await openCloudDrawing(workspaceId, rememberedId);
        if (swId !== workspaceSwitchIdRef.current) {
          return;
        }
      }
      updateWorkspace(workspaceId, { setActive: true }).catch(() => {});
      const dwgs = await listDrawings(workspaceId);
      if (swId !== workspaceSwitchIdRef.current) {
        return;
      }
      setDrawings(dwgs.drawings);
      setCachedDrawingsList(user.id, workspaceId, dwgs.drawings);
      prefetchWorkspaceDrawings(workspaceId, dwgs.drawings);
      if (!cachedList || cachedList.length === 0) {
        let targetDwgId = dwgs.drawings[0]?.id;
        try {
          const remembered = localStorage.getItem(
            `exc_cloud_${user.id}_dwg_${workspaceId}`,
          );
          if (remembered && dwgs.drawings.some((d) => d.id === remembered)) {
            targetDwgId = remembered;
          }
        } catch {
          // ignore
        }
        if (targetDwgId) {
          await openCloudDrawing(workspaceId, targetDwgId);
        } else {
          setActiveWorkspaceId(workspaceId);
          resetToBlankWorkspaceState(workspaceId);
        }
      }
    },
    [
      activeWorkspaceId,
      cacheCurrentDrawingLocally,
      openCloudDrawing,
      prefetchWorkspaceDrawings,
      resetToBlankWorkspaceState,
      user.id,
    ],
  );

  const handleCreateWorkspace = useCallback(
    async (name: string) => {
      cacheCurrentDrawingLocally();
      const { index, workspace } = await createWorkspace(name);
      setWorkspaces(index.workspaces);
      setCachedWorkspaces(user.id, index);
      const dwgs = await listDrawings(workspace.id);
      setDrawings(dwgs.drawings);
      setCachedDrawingsList(user.id, workspace.id, dwgs.drawings);
      if (dwgs.drawings[0]) {
        await openCloudDrawing(workspace.id, dwgs.drawings[0].id);
      }
    },
    [cacheCurrentDrawingLocally, openCloudDrawing, user.id],
  );

  const handleRenameWorkspace = useCallback(
    async (workspaceId: string, name: string) => {
      const index = await updateWorkspace(workspaceId, { name });
      setWorkspaces(index.workspaces);
      setCachedWorkspaces(user.id, index);
    },
    [user.id],
  );

  const handleDeleteWorkspace = useCallback(
    async (workspaceId: string) => {
      cacheCurrentDrawingLocally();
      for (const k of Array.from(dirtyLocalTargetsRef.current)) {
        if (k.startsWith(`${workspaceId}:`)) {
          dirtyLocalTargetsRef.current.delete(k);
        }
      }
      deleteWorkspaceCache(user.id, workspaceId);
      const index = await deleteWorkspace(workspaceId);
      setWorkspaces(index.workspaces);
      setCachedWorkspaces(user.id, index);
      if (workspaceId === activeWorkspaceId) {
        const nextWsId = index.activeWorkspaceId || index.workspaces[0]?.id;
        if (nextWsId) {
          const dwgs = await listDrawings(nextWsId);
          setDrawings(dwgs.drawings);
          setCachedDrawingsList(user.id, nextWsId, dwgs.drawings);
          if (dwgs.drawings[0]) {
            await openCloudDrawing(nextWsId, dwgs.drawings[0].id);
          } else {
            setActiveWorkspaceId(nextWsId);
            resetToBlankWorkspaceState(nextWsId);
          }
        }
      }
    },
    [
      activeWorkspaceId,
      cacheCurrentDrawingLocally,
      openCloudDrawing,
      resetToBlankWorkspaceState,
      user.id,
    ],
  );

  const handleSelectDrawing = useCallback(
    async (drawingId: string) => {
      if (drawingId === activeDrawingId || !activeWorkspaceId) {
        return;
      }
      cacheCurrentDrawingLocally();
      await openCloudDrawing(activeWorkspaceId, drawingId);
    },
    [
      activeDrawingId,
      activeWorkspaceId,
      cacheCurrentDrawingLocally,
      openCloudDrawing,
    ],
  );

  const handleCreateDrawing = useCallback(
    async (title: string) => {
      if (!activeWorkspaceId) {
        return;
      }
      cacheCurrentDrawingLocally();
      const created = await createDrawing(activeWorkspaceId, title);
      setDrawings((prev) => [created, ...prev]);
      await openCloudDrawing(activeWorkspaceId, created.id);
    },
    [activeWorkspaceId, cacheCurrentDrawingLocally, openCloudDrawing],
  );

  const handleRenameDrawing = useCallback(
    async (drawingId: string, title: string) => {
      if (!activeWorkspaceId) {
        return;
      }
      const updated = await renameDrawing(activeWorkspaceId, drawingId, title);
      setDrawings((prev) =>
        prev.map((d) => (d.id === updated.id ? updated : d)),
      );
      if (drawingId === activeDrawingId && excalidrawAPI) {
        excalidrawAPI.updateScene({
          appState: { name: updated.title },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      }
    },
    [activeDrawingId, activeWorkspaceId, excalidrawAPI],
  );

  const handleDeleteDrawing = useCallback(
    async (drawingId: string) => {
      if (!activeWorkspaceId) {
        return;
      }
      dirtyLocalTargetsRef.current.delete(`${activeWorkspaceId}:${drawingId}`);
      deleteCachedDrawing(user.id, activeWorkspaceId, drawingId);
      const index = await deleteDrawing(activeWorkspaceId, drawingId);
      setDrawings(index.drawings);
      setCachedDrawingsList(user.id, activeWorkspaceId, index.drawings);
      if (drawingId === activeDrawingId) {
        if (index.drawings[0]) {
          await openCloudDrawing(activeWorkspaceId, index.drawings[0].id);
        } else {
          resetToBlankWorkspaceState(activeWorkspaceId);
        }
      }
    },
    [
      activeDrawingId,
      activeWorkspaceId,
      openCloudDrawing,
      resetToBlankWorkspaceState,
      user.id,
    ],
  );

  const handleCreatePageInWorkspace = useCallback(
    async (workspaceId: string, title: string) => {
      const created = await createDrawing(workspaceId, title);
      const cached = getCachedDrawingsList(user.id, workspaceId) || [];
      const next = [created, ...cached.filter((d) => d.id !== created.id)];
      setCachedDrawingsList(user.id, workspaceId, next);
      if (workspaceId === activeWorkspaceId) {
        setDrawings((prev) => [created, ...prev.filter((d) => d.id !== created.id)]);
      }
      return created;
    },
    [activeWorkspaceId, user.id],
  );

  const handleRenamePageInWorkspace = useCallback(
    async (workspaceId: string, drawingId: string, title: string) => {
      const updated = await renameDrawing(workspaceId, drawingId, title);
      const cached = getCachedDrawingsList(user.id, workspaceId);
      if (cached) {
        setCachedDrawingsList(
          user.id,
          workspaceId,
          cached.map((d) => (d.id === updated.id ? updated : d)),
        );
      }
      if (workspaceId === activeWorkspaceId) {
        setDrawings((prev) =>
          prev.map((d) => (d.id === updated.id ? updated : d)),
        );
      }
      if (
        workspaceId === activeWorkspaceId &&
        drawingId === activeDrawingId &&
        excalidrawAPI
      ) {
        excalidrawAPI.updateScene({
          appState: { name: updated.title },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      }
    },
    [activeDrawingId, activeWorkspaceId, excalidrawAPI, user.id],
  );

  const handleDeletePageInWorkspace = useCallback(
    async (workspaceId: string, drawingId: string) => {
      dirtyLocalTargetsRef.current.delete(`${workspaceId}:${drawingId}`);
      deleteCachedDrawing(user.id, workspaceId, drawingId);
      const index = await deleteDrawing(workspaceId, drawingId);
      setCachedDrawingsList(user.id, workspaceId, index.drawings);
      if (workspaceId === activeWorkspaceId) {
        setDrawings(index.drawings);
        if (drawingId === activeDrawingId) {
          if (index.drawings[0]) {
            await openCloudDrawing(workspaceId, index.drawings[0].id);
          } else {
            resetToBlankWorkspaceState(workspaceId);
          }
        }
      }
      return index.drawings;
    },
    [
      activeDrawingId,
      activeWorkspaceId,
      openCloudDrawing,
      resetToBlankWorkspaceState,
      user.id,
    ],
  );

  const handleMovePageBetweenWorkspaces = useCallback(
    async (
      sourceWorkspaceId: string,
      drawingId: string,
      targetWorkspaceId: string,
    ) => {
      dirtyLocalTargetsRef.current.delete(`${sourceWorkspaceId}:${drawingId}`);
      deleteCachedDrawing(user.id, sourceWorkspaceId, drawingId);
      const res = await moveDrawing(
        sourceWorkspaceId,
        drawingId,
        targetWorkspaceId,
      );
      setCachedDrawingsList(user.id, sourceWorkspaceId, res.sourceDrawings);
      setCachedDrawingsList(user.id, targetWorkspaceId, res.targetDrawings);

      if (sourceWorkspaceId === activeWorkspaceId) {
        setDrawings(res.sourceDrawings);
        if (drawingId === activeDrawingId) {
          if (res.sourceDrawings[0]) {
            await openCloudDrawing(sourceWorkspaceId, res.sourceDrawings[0].id);
          } else {
            resetToBlankWorkspaceState(sourceWorkspaceId);
          }
        }
      } else if (targetWorkspaceId === activeWorkspaceId) {
        setDrawings(res.targetDrawings);
      }

      return {
        sourceDrawings: res.sourceDrawings,
        targetDrawings: res.targetDrawings,
      };
    },
    [
      activeDrawingId,
      activeWorkspaceId,
      openCloudDrawing,
      resetToBlankWorkspaceState,
      user.id,
    ],
  );

  const handleDuplicatePageInWorkspace = useCallback(
    async (workspaceId: string, drawingId: string) => {
      const res = await duplicateDrawing(workspaceId, drawingId);
      const cached = getCachedDrawingsList(user.id, workspaceId) || [];
      const next = [res.drawing, ...cached.filter((d) => d.id !== res.drawing.id)];
      setCachedDrawingsList(user.id, workspaceId, next);
      if (workspaceId === activeWorkspaceId) {
        setDrawings((prev) => [
          res.drawing,
          ...prev.filter((d) => d.id !== res.drawing.id),
        ]);
      }
      return res.drawing;
    },
    [activeWorkspaceId, user.id],
  );

  const handleManualSave = useCallback(
    async (customTitle?: string) => {
      if (!excalidrawAPI || !activeTargetRef.current.drawingId) {
        return;
      }
      const { workspaceId, drawingId } = activeTargetRef.current;
      const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
      const appState = excalidrawAPI.getAppState();
      const files = excalidrawAPI.getFiles();
      const targetTitle = customTitle?.trim() || appState.name || "Untitled";

      const unsavedFiles: Record<string, any> = {};
      for (const [fileId, fileData] of Object.entries(files)) {
        if (!savedFileIdsRef.current.has(fileId)) {
          unsavedFiles[fileId] = fileData;
        }
      }

      setSyncStatus("saving");
      try {
        const appStatePatch = {
          viewBackgroundColor: appState.viewBackgroundColor,
          gridSize: appState.gridSize,
          gridStep: appState.gridStep,
          gridModeEnabled: appState.gridModeEnabled,
          name: targetTitle,
        };
        const thumbnailDataUrl = await generateDrawingThumbnail(
          elements,
          appStatePatch,
          files,
        );
        const updated = await saveDrawing(workspaceId, drawingId, {
          title: targetTitle,
          elements,
          appState: appStatePatch,
          files: Object.keys(unsavedFiles).length ? unsavedFiles : undefined,
          thumbnailDataUrl,
        });
        const isStillSameTarget =
          activeTargetRef.current.workspaceId === workspaceId &&
          activeTargetRef.current.drawingId === drawingId;
        if (isStillSameTarget) {
          for (const fileId of Object.keys(unsavedFiles)) {
            savedFileIdsRef.current.add(fileId);
          }
          const nextAppState = { ...appState, name: targetTitle };
          loadedSnapshotHashRef.current = computeQuickSnapshotHash(
            elements,
            nextAppState,
            files,
          );
          excalidrawAPI.updateScene({
            appState: { name: targetTitle, openDialog: null },
            captureUpdate: CaptureUpdateAction.NEVER,
          });
          setSyncStatus("saved");
        }
        dirtyLocalTargetsRef.current.delete(`${workspaceId}:${drawingId}`);
        setCachedDrawing(
          user.id,
          workspaceId,
          drawingId,
          {
            meta: updated,
            scene: {
              type: "excalidraw",
              version: 2,
              elements: [...elements],
              appState: appStatePatch,
              updatedAt: updated.updatedAt,
            },
            files,
          },
          { dirty: false },
        );
        setDrawings((prev) => {
          const next = prev.map((d) => (d.id === updated.id ? updated : d));
          setCachedDrawingsList(user.id, workspaceId, next);
          return next;
        });
        excalidrawAPI.setToast({
          message: `Saved "${updated.title}" to Cloud (S3)`,
        });
      } catch (err) {
        console.error("Cloud save failed:", err);
        if (
          activeTargetRef.current.workspaceId === workspaceId &&
          activeTargetRef.current.drawingId === drawingId
        ) {
          setSyncStatus("error");
        }
        throw err;
      }
    },
    [excalidrawAPI, setSyncStatus, user.id],
  );

  const handleSaveCurrentToDrive = useCallback(
    async (customName?: string) => {
      if (!excalidrawAPI) {
        return;
      }
      const elements = excalidrawAPI.getSceneElements();
      const appState = excalidrawAPI.getAppState();
      const files = excalidrawAPI.getFiles();
      const name =
        customName?.trim() || excalidrawAPI.getName() || "Untitled";
      const content = serializeAsJSON(
        elements,
        { ...appState, name },
        files,
        "local",
      );

      try {
        const res = await saveToGoogleDrive(name, content);
        excalidrawAPI.updateScene({
          appState: { name, openDialog: null },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        excalidrawAPI.setToast({
          message: `Saved "${res.name}" to Google Drive`,
        });
      } catch (err: any) {
        if (err?.status === 403) {
          await new Promise<void>((resolve, reject) => {
            const popup = window.open(
              "/api/auth/google/drive?popup=1",
              "excalidraw_google_drive",
              "width=520,height=640",
            );
            if (!popup) {
              cacheCurrentDrawingLocally();
              window.location.href = "/api/auth/google/drive";
              resolve();
              return;
            }
            let settled = false;
            const cleanup = () => {
              window.removeEventListener("message", handler);
              window.clearInterval(closedPoll);
              window.clearTimeout(timeoutId);
            };
            const handler = async (ev: MessageEvent) => {
              if (ev.origin !== window.location.origin) return;
              if (ev.data?.type === "excalidraw_drive_connected") {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                  const res = await saveToGoogleDrive(name, content);
                  excalidrawAPI.updateScene({
                    appState: { name, openDialog: null },
                    captureUpdate: CaptureUpdateAction.NEVER,
                  });
                  excalidrawAPI.setToast({
                    message: `Saved "${res.name}" to Google Drive`,
                  });
                  resolve();
                } catch (uploadErr: any) {
                  reject(
                    uploadErr instanceof Error
                      ? uploadErr
                      : new Error("Failed to save to Google Drive"),
                  );
                }
              } else if (ev.data?.type === "excalidraw_drive_error") {
                if (settled) return;
                settled = true;
                cleanup();
                reject(
                  new Error(`Google Drive authorization failed: ${ev.data.error}`),
                );
              }
            };
            const closedPoll = window.setInterval(() => {
              if (popup.closed && !settled) {
                settled = true;
                cleanup();
                reject(new Error("Google Drive sign-in was cancelled"));
              }
            }, 400);
            const timeoutId = window.setTimeout(() => {
              if (!settled) {
                settled = true;
                cleanup();
                reject(new Error("Google Drive authorization timed out"));
              }
            }, 5 * 60 * 1000);
            window.addEventListener("message", handler);
          });
          return;
        }
        throw err instanceof Error
          ? err
          : new Error(err?.message || "Failed to save to Google Drive");
      }
    },
    [cacheCurrentDrawingLocally, excalidrawAPI],
  );

  const handleConfirmSaveName = useCallback(
    async (target: SaveTargetKind, chosenName: string) => {
      if (!excalidrawAPI) {
        return;
      }
      if (target === "cloud") {
        await handleManualSave(chosenName);
        return;
      }
      if (target === "drive") {
        await handleSaveCurrentToDrive(chosenName);
        return;
      }
      if (target === "image") {
        excalidrawAPI.updateScene({
          appState: {
            name: chosenName,
            openDialog: { name: "imageExport" },
          },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        return;
      }
      if (target === "disk") {
        let cur = FileStatusStore.getSnapshot();
        const deadline = Date.now() + 10_000;
        while (
          Date.now() < deadline &&
          FileStatusStore.getPendingCount(cur.value).pending > 0
        ) {
          cur = await Promise.race([
            FileStatusStore.pull(cur.version),
            new Promise<typeof cur>((resolve) =>
              window.setTimeout(() => resolve(cur), 1000),
            ),
          ]);
        }
        const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
        const appState = excalidrawAPI.getAppState();
        const files = excalidrawAPI.getFiles();
        await saveAsJSON({
          data: {
            elements: elements as any,
            appState: { ...appState, name: chosenName } as any,
            files,
          },
          filename: chosenName,
          fileHandle: null,
        });
        excalidrawAPI.updateScene({
          appState: { name: chosenName, openDialog: null },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        excalidrawAPI.setToast({
          message: `Saved "${chosenName}.excalidraw"`,
        });
      }
    },
    [excalidrawAPI, handleManualSave, handleSaveCurrentToDrive],
  );

  const handleSelectAnyCloudDrawing = useCallback(
    async (workspaceId: string, drawingId: string) => {
      cacheCurrentDrawingLocally();
      if (workspaceId !== activeWorkspaceId) {
        updateWorkspace(workspaceId, { setActive: true }).catch(() => {});
        const dwgs = await listDrawings(workspaceId);
        setDrawings(dwgs.drawings);
        setCachedDrawingsList(user.id, workspaceId, dwgs.drawings);
      }
      await openCloudDrawing(workspaceId, drawingId);
    },
    [activeWorkspaceId, cacheCurrentDrawingLocally, openCloudDrawing, user.id],
  );

  const handleImportSceneContent = useCallback(
    async (title: string, rawJson: string, asNewDrawing: boolean) => {
      if (!excalidrawAPI) {
        return;
      }
      const parsed = JSON.parse(rawJson) as {
        elements?: any[];
        appState?: Record<string, any>;
        files?: Record<string, any>;
      };
      const restoredElements = restoreElements(
        parsed.elements || [],
        null,
        { repairBindings: true, deleteInvisibleElements: true },
      );
      const restoredAppState = restoreAppState(
        {
          ...(parsed.appState || {}),
          name: title,
        },
        excalidrawAPI.getAppState(),
      );
      const filesMap = parsed.files || {};

      if (asNewDrawing && activeWorkspaceId) {
        cacheCurrentDrawingLocally();
        const created = await createDrawing(activeWorkspaceId, title);
        setDrawings((prev) => {
          const next = [created, ...prev];
          setCachedDrawingsList(user.id, activeWorkspaceId, next);
          return next;
        });
        const thumbnailDataUrl = await generateDrawingThumbnail(
          restoredElements,
          restoredAppState,
          filesMap,
        );
        const savedMeta = await saveDrawing(activeWorkspaceId, created.id, {
          title,
          elements: restoredElements,
          appState: restoredAppState,
          files: Object.keys(filesMap).length ? filesMap : undefined,
          thumbnailDataUrl,
        });
        setDrawings((prev) => {
          const next = prev.map((d) => (d.id === savedMeta.id ? savedMeta : d));
          setCachedDrawingsList(user.id, activeWorkspaceId, next);
          return next;
        });
        setCachedDrawing(user.id, activeWorkspaceId, created.id, {
          meta: savedMeta,
          scene: {
            type: "excalidraw",
            version: 2,
            elements: restoredElements,
            appState: restoredAppState,
            updatedAt: savedMeta.updatedAt,
          },
          files: filesMap,
        });
        await openCloudDrawing(activeWorkspaceId, created.id);
      } else {
        excalidrawAPI.updateScene({
          elements: restoredElements,
          appState: restoredAppState,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        const fileList = Object.values(filesMap);
        if (fileList.length) {
          excalidrawAPI.addFiles(fileList as any);
        }
      }
    },
    [
      activeWorkspaceId,
      cacheCurrentDrawingLocally,
      excalidrawAPI,
      openCloudDrawing,
      user.id,
    ],
  );

  const handleDiskFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || !excalidrawAPI) {
        return;
      }
      try {
        const data = await loadFromBlob(
          file,
          excalidrawAPI.getAppState(),
          excalidrawAPI.getSceneElements(),
        );
        excalidrawAPI.updateScene({
          elements: data.elements,
          appState: data.appState,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        if (data.files) {
          excalidrawAPI.addFiles(Object.values(data.files));
        }
      } catch (err: any) {
        setErrorMessage(err?.message || "Failed to load file from disk");
      }
    },
    [excalidrawAPI],
  );

  useEffect(() => {
    if (!excalidrawAPI || (!isCollabDisabled && !collabAPI)) {
      return;
    }

    initializeScene({ collabAPI, excalidrawAPI }).then(async (data) => {
      try {
        // Fast path: hydrate immediately from per-user local cache if available
        let resolvedFromCache = false;
        const cachedWs = getCachedWorkspaces(user.id);
        let rememberedWsId: string | null = null;
        try {
          rememberedWsId = localStorage.getItem(`exc_cloud_${user.id}_ws`);
        } catch {
          // ignore
        }

        if (cachedWs && cachedWs.workspaces.length > 0 && !data.isExternalScene) {
          setWorkspaces(cachedWs.workspaces);
          const wsId =
            rememberedWsId &&
            cachedWs.workspaces.some((w) => w.id === rememberedWsId)
              ? rememberedWsId
              : cachedWs.activeWorkspaceId || cachedWs.workspaces[0].id;
          const cachedDwgs = getCachedDrawingsList(user.id, wsId);
          if (cachedDwgs && cachedDwgs.length > 0) {
            setDrawings(cachedDwgs);
            let dwgId = cachedDwgs[0].id;
            try {
              const r = localStorage.getItem(
                `exc_cloud_${user.id}_dwg_${wsId}`,
              );
              if (r && cachedDwgs.some((d) => d.id === r)) {
                dwgId = r;
              }
            } catch {
              // ignore
            }
            if (await getCachedDrawingFromIdb(user.id, wsId, dwgId)) {
              await openCloudDrawing(wsId, dwgId, true);
              resolvedFromCache = true;
            }
          }
        }

        const wsIndex = await listWorkspaces();
        setWorkspaces(wsIndex.workspaces);
        setCachedWorkspaces(user.id, wsIndex);

        let targetWsId = wsIndex.activeWorkspaceId || wsIndex.workspaces[0]?.id;
        if (
          rememberedWsId &&
          wsIndex.workspaces.some((w) => w.id === rememberedWsId)
        ) {
          targetWsId = rememberedWsId;
        }

        if (targetWsId) {
          const dwgIndex = await listDrawings(targetWsId);
          setDrawings(dwgIndex.drawings);
          setCachedDrawingsList(user.id, targetWsId, dwgIndex.drawings);
          let targetDwgId = dwgIndex.drawings[0]?.id;
          try {
            const rememberedDwg = localStorage.getItem(
              `exc_cloud_${user.id}_dwg_${targetWsId}`,
            );
            if (
              rememberedDwg &&
              dwgIndex.drawings.some((d) => d.id === rememberedDwg)
            ) {
              targetDwgId = rememberedDwg;
            }
          } catch {
            // ignore
          }

          prefetchWorkspaceDrawings(targetWsId, dwgIndex.drawings, targetDwgId);

          if (!data.isExternalScene && targetDwgId && !resolvedFromCache) {
            await openCloudDrawing(targetWsId, targetDwgId, true);
            return;
          }
          if (resolvedFromCache) {
            return;
          }
          setActiveWorkspaceId(targetWsId);
          if (targetDwgId) {
            setActiveDrawingId(targetDwgId);
            activeTargetRef.current = {
              workspaceId: targetWsId,
              drawingId: targetDwgId,
            };
          }
        }
      } catch (err) {
        console.error("Failed to bootstrap cloud workspace:", err);
        setSyncStatus("error");
      }

      loadImages(data, /* isInitialLoad */ true);
      initialStatePromiseRef.current.promise.resolve(data.scene);
    });

    const onHashChange = async (event: HashChangeEvent) => {
      event.preventDefault();
      const libraryUrlTokens = parseLibraryTokensFromUrl();
      if (!libraryUrlTokens) {
        if (
          collabAPI?.isCollaborating() &&
          !isCollaborationLink(window.location.href)
        ) {
          collabAPI.stopCollaboration(false);
        }
        excalidrawAPI.updateScene({ appState: { isLoading: true } });

        initializeScene({ collabAPI, excalidrawAPI }).then((data) => {
          loadImages(data);
          if (data.scene) {
            excalidrawAPI.updateScene({
              elements: restoreElements(data.scene.elements, null, {
                repairBindings: true,
              }),
              appState: restoreAppState(data.scene.appState, null),
              captureUpdate: CaptureUpdateAction.IMMEDIATELY,
            });
          }
        });
      }
    };

    const syncData = debounce(() => {
      if (isTestEnv()) {
        return;
      }
      if (
        !document.hidden &&
        ((collabAPI && !collabAPI.isCollaborating()) || isCollabDisabled)
      ) {
        // NOTE: Do NOT call importFromLocalStorage() to overwrite the active Cloud scene!
        // Only sync library items and collab username across tabs.
        if (isBrowserStorageStateNewer(STORAGE_KEYS.VERSION_DATA_STATE)) {
          const username = importUsernameFromLocalStorage();
          setLangCode(getPreferredLanguage());
          LibraryIndexedDBAdapter.load().then((data) => {
            if (data) {
              excalidrawAPI.updateLibrary({
                libraryItems: data.libraryItems,
              });
            }
          });
          collabAPI?.setUsername(username || "");
        }
      }
    }, SYNC_BROWSER_TABS_TIMEOUT);

    const onUnload = () => {
      cacheCurrentDrawingLocally();
      LocalData.flushSave();
    };

    const visibilityChange = (event: FocusEvent | Event) => {
      if (
        event.type === EVENT.BLUR ||
        event.type === "pagehide" ||
        document.hidden
      ) {
        cacheCurrentDrawingLocally();
        LocalData.flushSave();
      }
      if (
        event.type === EVENT.VISIBILITY_CHANGE ||
        event.type === EVENT.FOCUS
      ) {
        syncData();
      }
    };

    window.addEventListener(EVENT.HASHCHANGE, onHashChange, false);
    window.addEventListener(EVENT.UNLOAD, onUnload, false);
    window.addEventListener("pagehide", visibilityChange, false);
    window.addEventListener(EVENT.BLUR, visibilityChange, false);
    document.addEventListener(EVENT.VISIBILITY_CHANGE, visibilityChange, false);
    window.addEventListener(EVENT.FOCUS, visibilityChange, false);
    return () => {
      window.removeEventListener(EVENT.HASHCHANGE, onHashChange, false);
      window.removeEventListener(EVENT.UNLOAD, onUnload, false);
      window.removeEventListener("pagehide", visibilityChange, false);
      window.removeEventListener(EVENT.BLUR, visibilityChange, false);
      window.removeEventListener(EVENT.FOCUS, visibilityChange, false);
      document.removeEventListener(
        EVENT.VISIBILITY_CHANGE,
        visibilityChange,
        false,
      );
    };
  }, [
    isCollabDisabled,
    collabAPI,
    excalidrawAPI,
    setLangCode,
    loadImages,
    user.id,
    openCloudDrawing,
    prefetchWorkspaceDrawings,
    cacheCurrentDrawingLocally,
    setSyncStatus,
  ]);

  useEffect(() => {
    const unloadHandler = (event: BeforeUnloadEvent) => {
      cacheCurrentDrawingLocally();
      LocalData.flushSave();

      const hasCloudUnsaved =
        syncStatusRef.current === "unsaved" ||
        dirtyLocalTargetsRef.current.size > 0;
      if (
        (hasCloudUnsaved ||
          (excalidrawAPI &&
            LocalData.fileStorage.shouldPreventUnload(
              excalidrawAPI.getSceneElements(),
            ))) &&
        import.meta.env.VITE_APP_DISABLE_PREVENT_UNLOAD !== "true"
      ) {
        preventUnload(event);
      }
    };
    window.addEventListener(EVENT.BEFORE_UNLOAD, unloadHandler);
    return () => {
      window.removeEventListener(EVENT.BEFORE_UNLOAD, unloadHandler);
    };
  }, [excalidrawAPI, cacheCurrentDrawingLocally]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditableTarget =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      const hasOpenDialog = Boolean(document.querySelector('[role="dialog"]'));

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "s"
      ) {
        if (hasOpenDialog || isEditableTarget) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (activeTargetRef.current.drawingId) {
          void handleManualSave().catch((err: any) =>
            setErrorMessage(err?.message || "Failed to save to Cloud"),
          );
        } else {
          setSaveModalTarget("cloud");
        }
        return;
      }

      if (hasOpenDialog || isEditableTarget) {
        return;
      }

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "o"
      ) {
        event.preventDefault();
        event.stopPropagation();
        setIsLoadModalOpen(true);
      } else if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "e"
      ) {
        event.preventDefault();
        event.stopPropagation();
        setSaveModalTarget("image");
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [handleManualSave]);

  const onChange = (
    elements: readonly OrderedExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ) => {
    if (collabAPI?.isCollaborating()) {
      collabAPI.syncElements(elements);
    }

    if (
      !isSwitchingSceneRef.current &&
      activeTargetRef.current.drawingId &&
      (syncStatusRef.current === "saved" || syncStatusRef.current === "idle")
    ) {
      const currentHash = computeQuickSnapshotHash(elements, appState, files);
      if (
        loadedSnapshotHashRef.current &&
        currentHash !== loadedSnapshotHashRef.current
      ) {
        dirtyLocalTargetsRef.current.add(
          `${activeTargetRef.current.workspaceId}:${activeTargetRef.current.drawingId}`,
        );
        setSyncStatus("unsaved");
      }
    }

    // this check is redundant, but since this is a hot path, it's best
    // not to evaludate the nested expression every time
    if (!LocalData.isSavePaused()) {
      LocalData.save(elements, appState, files, () => {
        if (excalidrawAPI) {
          let didChange = false;

          const elements = excalidrawAPI
            .getSceneElementsIncludingDeleted()
            .map((element) => {
              if (
                LocalData.fileStorage.shouldUpdateImageElementStatus(element)
              ) {
                const newElement = newElementWith(element, { status: "saved" });
                if (newElement !== element) {
                  didChange = true;
                }
                return newElement;
              }
              return element;
            });

          if (didChange) {
            excalidrawAPI.updateScene({
              elements,
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }
        }
      });
    }

    // Render the debug scene if the debug canvas is available
    if (debugCanvasRef.current && excalidrawAPI) {
      debugRenderer(
        debugCanvasRef.current,
        appState,
        elements,
        window.devicePixelRatio,
      );
    }
  };

  const onExportToBackend = async () => {
    excalidrawAPI?.updateScene({
      appState: { openDialog: null },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    setIsShareModalOpen(true);
  };

  const renderCustomStats = (
    elements: readonly NonDeletedExcalidrawElement[],
    appState: UIAppState,
  ) => {
    return (
      <CustomStats
        setToast={(message) => excalidrawAPI!.setToast({ message })}
        appState={appState}
        elements={elements}
      />
    );
  };

  const isOffline = useAtomValue(isOfflineAtom);
  const isCollabAvailable =
    !isCollabDisabled && (!isOffline || isCollaborating);

  useEffect(() => {
    if (!isCollabAvailable) {
      setShareDialogState({ isOpen: false });
    }
  }, [isCollabAvailable, setShareDialogState]);

  const localStorageQuotaExceeded = useAtomValue(localStorageQuotaExceededAtom);

  const onCollabDialogOpen = useCallback(
    () => setShareDialogState({ isOpen: true, type: "collaborationOnly" }),
    [setShareDialogState],
  );

  // ---------------------------------------------------------------------------
  // onExport — intercepts file save to wait for pending image loads
  // ---------------------------------------------------------------------------
  const onExport: Required<ExcalidrawProps>["onExport"] = useCallback(
    async function* () {
      let snapshot = FileStatusStore.getSnapshot();
      const { pending, total } = FileStatusStore.getPendingCount(
        snapshot.value,
      );
      if (pending === 0) {
        return;
      }

      // Yield initial progress
      yield {
        type: "progress",
        progress: (total - pending) / total,
        message: `Loading images (${total - pending}/${total})...`,
      };

      // Wait for all pending images to finish
      while (true) {
        snapshot = await FileStatusStore.pull(snapshot.version);
        const { pending: nowPending, total: nowTotal } =
          FileStatusStore.getPendingCount(snapshot.value);

        yield {
          type: "progress",
          progress: (nowTotal - nowPending) / nowTotal,
          message: `Loading images (${nowTotal - nowPending}/${nowTotal})...`,
        };

        if (nowPending === 0) {
          await new Promise((r) => setTimeout(r, 500));
          yield {
            type: "progress",
            message: `Preparing export...`,
          };
          return;
        }
      }
    },
    [],
  );

  // const onExport = () => {
  //   return new Promise((r) => setTimeout(r, 2500));
  //   // console.log("onExport");
  // };

  // browsers generally prevent infinite self-embedding, there are
  // cases where it still happens, and while we disallow self-embedding
  // by not whitelisting our own origin, this serves as an additional guard
  if (isSelfEmbedding) {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          textAlign: "center",
          height: "100%",
        }}
      >
        <h1>I'm not a pretzel!</h1>
      </div>
    );
  }

  return (
    <div
      style={{ height: "100%" }}
      className={clsx("excalidraw-app", {
        "is-collaborating": isCollaborating,
      })}
    >
      <Excalidraw
        viewportStatusFrame={viewportStatusFrame}
        userToFollow={userToFollow}
        onChange={onChange}
        onExport={onExport}
        initialData={initialStatePromiseRef.current.promise}
        isCollaborating={isCollaborating}
        onPointerUpdate={collabAPI?.onPointerUpdate}
        UIOptions={{
          canvasActions: {
            toggleTheme: true,
            export: {
              onExportToBackend,
              onSaveFileToDiskClick: () => setSaveModalTarget("disk"),
              renderCustomUI: excalidrawAPI
                ? () => {
                    const activeWorkspace = workspaces.find(
                      (w) => w.id === activeWorkspaceId,
                    );
                    const activeDrawing = drawings.find(
                      (d) => d.id === activeDrawingId,
                    );
                    return (
                      <>
                        <ExportToImageCard
                          onRequestExportImage={() =>
                            setSaveModalTarget("image")
                          }
                        />
                        <ExportToCloudS3
                          workspaceName={activeWorkspace?.name}
                          drawingTitle={
                            activeDrawing?.title || excalidrawAPI.getName()
                          }
                          onRequestSaveToCloud={() =>
                            setSaveModalTarget("cloud")
                          }
                        />
                        <ExportToGoogleDrive
                          onRequestSaveToDrive={() =>
                            setSaveModalTarget("drive")
                          }
                        />
                      </>
                    );
                  }
                : undefined,
            },
          },
        }}
        langCode={langCode}
        renderCustomStats={renderCustomStats}
        detectScroll={false}
        handleKeyboardGlobally={true}
        autoFocus={true}
        theme={editorTheme}
        onThemeChange={setAppTheme}
        renderTopRightUI={(isMobile) => {
          if (isMobile) {
            return null;
          }

          return (
            <div className="excalidraw-ui-top-right">
              <CloudWorkspaceBar
                user={user}
                workspaces={workspaces}
                activeWorkspaceId={activeWorkspaceId}
                drawings={drawings}
                activeDrawingId={activeDrawingId}
                syncStatus={syncStatus}
                onSelectWorkspace={handleSelectWorkspace}
                onCreateWorkspace={handleCreateWorkspace}
                onRenameWorkspace={handleRenameWorkspace}
                onDeleteWorkspace={handleDeleteWorkspace}
                onSelectDrawing={handleSelectDrawing}
                onCreateDrawing={handleCreateDrawing}
                onRenameDrawing={handleRenameDrawing}
                onDeleteDrawing={handleDeleteDrawing}
                onManualSave={() => handleManualSave()}
                onOpenLoadModal={() => setIsLoadModalOpen(true)}
                onOpenGroupManager={() => setIsGroupModalOpen(true)}
                onError={(msg) => setErrorMessage(msg)}
                onLogout={onLogout}
              />
              {collabError.message && <CollabError collabError={collabError} />}
              {collabAPI && isCollabAvailable && (
                <LiveCollaborationTrigger
                  isCollaborating={isCollaborating}
                  onSelect={() => {
                    if (isCollaborating) {
                      setShareDialogState({ isOpen: true, type: "share" });
                    } else {
                      setIsShareModalOpen(true);
                    }
                  }}
                  editorInterface={editorInterface}
                />
              )}
            </div>
          );
        }}
        onLinkOpen={(element, event) => {
          if (element.link && isElementLink(element.link)) {
            event.preventDefault();
            excalidrawAPI?.setViewport({
              target: element.link,
              fit: "scale-down",
              animation: true,
            });
          }
        }}
      >
        <AppMainMenu
          onCollabDialogOpen={onCollabDialogOpen}
          isCollaborating={isCollaborating}
          isCollabEnabled={isCollabAvailable}
          theme={appTheme}
          refresh={() => forceRefresh((prev) => !prev)}
          user={user}
          onOpenLoadModal={() => setIsLoadModalOpen(true)}
          onQuickCloudSave={() => {
            if (activeTargetRef.current.drawingId) {
              void handleManualSave().catch((err: any) =>
                setErrorMessage(err?.message || "Failed to save to Cloud"),
              );
            } else {
              setSaveModalTarget("cloud");
            }
          }}
          onOpenShareModal={() => setIsShareModalOpen(true)}
          onOpenGroupManager={() => setIsGroupModalOpen(true)}
          onOpenMcp={() => setIsMcpModalOpen(true)}
          onLogout={onLogout}
        />
        <AppWelcomeScreen
          onCollabDialogOpen={onCollabDialogOpen}
          isCollabEnabled={isCollabAvailable}
        />
        <OverwriteConfirmDialog>
          <OverwriteConfirmDialog.Actions.ExportToImage />
          <OverwriteConfirmDialog.Actions.SaveToDisk />
          <OverwriteConfirmDialog.Action
            title="Save to Cloud (S3)"
            actionLabel="Save to Cloud"
            onClick={() => {
              void handleManualSave().catch((err: any) =>
                setErrorMessage(err?.message || "Failed to save to Cloud (S3)"),
              );
            }}
          >
            Save the current drawing manually to your Cloud (S3) group.
          </OverwriteConfirmDialog.Action>
          <OverwriteConfirmDialog.Action
            title="Save to Google Drive"
            actionLabel="Save to Drive"
            onClick={handleSaveCurrentToDrive}
          >
            Back up the current drawing to your Google Drive Excalidraw folder.
          </OverwriteConfirmDialog.Action>
        </OverwriteConfirmDialog>
        <AppFooter onChange={() => excalidrawAPI?.refresh()} />
        {excalidrawAPI && <AIComponents excalidrawAPI={excalidrawAPI} />}

        <TTDDialogTrigger />
        {isCollaborating && isOffline && (
          <div className="alert alert--warning">
            {t("alerts.collabOfflineWarning")}
          </div>
        )}
        {localStorageQuotaExceeded && (
          <div className="alert alert--danger">
            {t("alerts.localStorageQuotaExceeded")}
          </div>
        )}
        {excalidrawAPI && !isCollabDisabled && (
          <Collab excalidrawAPI={excalidrawAPI} />
        )}

        <ShareDialog
          collabAPI={collabAPI}
          onExportToBackend={() => {
            setIsShareModalOpen(true);
          }}
        />

        {errorMessage && (
          <ErrorDialog onClose={() => setErrorMessage("")}>
            {errorMessage}
          </ErrorDialog>
        )}

        <CommandPalette
          customCommandPaletteItems={[
            {
              label: t("labels.liveCollaboration"),
              category: DEFAULT_CATEGORIES.app,
              predicate: isCollabAvailable,
              keywords: [
                "team",
                "multiplayer",
                "share",
                "public",
                "session",
                "invite",
              ],
              icon: usersIcon,
              perform: () => {
                setShareDialogState({
                  isOpen: true,
                  type: "collaborationOnly",
                });
              },
            },
            {
              label: t("roomDialog.button_stopSession"),
              category: DEFAULT_CATEGORIES.app,
              predicate: () => !!collabAPI?.isCollaborating(),
              keywords: [
                "stop",
                "session",
                "end",
                "leave",
                "close",
                "exit",
                "collaboration",
              ],
              perform: () => {
                if (collabAPI) {
                  collabAPI.stopCollaboration();
                  if (!collabAPI.isCollaborating()) {
                    setShareDialogState({ isOpen: false });
                  }
                }
              },
            },
            {
              label: t("labels.share"),
              category: DEFAULT_CATEGORIES.app,
              predicate: true,
              icon: share,
              keywords: [
                "link",
                "shareable",
                "readonly",
                "export",
                "publish",
                "snapshot",
                "url",
                "collaborate",
                "invite",
              ],
              perform: () => {
                setIsShareModalOpen(true);
              },
            },
            {
              label: "Open from Cloud / Drive / Disk...",
              category: DEFAULT_CATEGORIES.app,
              predicate: true,
              keywords: ["open", "load", "drive", "s3", "cloud", "disk"],
              perform: () => {
                setIsLoadModalOpen(true);
              },
            },
            {
              label: "Save to Cloud (S3)",
              category: DEFAULT_CATEGORIES.export,
              predicate: true,
              keywords: ["save", "cloud", "s3"],
              perform: () => {
                setSaveModalTarget("cloud");
              },
            },
            {
              label: "Save to Google Drive",
              category: DEFAULT_CATEGORIES.export,
              predicate: true,
              keywords: ["save", "drive", "google", "backup", "cloud"],
              perform: () => {
                setSaveModalTarget("drive");
              },
            },
            {
              label: "Manage Groups...",
              category: DEFAULT_CATEGORIES.app,
              predicate: true,
              keywords: ["group", "workspace", "folder", "page", "move"],
              perform: () => {
                setIsGroupModalOpen(true);
              },
            },
            {
              label: "Create / Manage Personal MCP",
              category: DEFAULT_CATEGORIES.app,
              predicate: true,
              keywords: ["mcp", "ai", "token", "key", "claude", "agent"],
              perform: () => {
                setIsMcpModalOpen(true);
              },
            },
            {
              label: t("labels.installPWA"),
              category: DEFAULT_CATEGORIES.app,
              predicate: () => !!pwaEvent,
              perform: () => {
                if (pwaEvent) {
                  pwaEvent.prompt();
                  pwaEvent.userChoice.then(() => {
                    // event cannot be reused, but we'll hopefully
                    // grab new one as the event should be fired again
                    pwaEvent = null;
                  });
                }
              },
            },
          ]}
        />
        {isVisualDebuggerEnabled() && excalidrawAPI && (
          <DebugCanvas
            appState={excalidrawAPI.getAppState()}
            scale={window.devicePixelRatio}
            ref={debugCanvasRef}
          />
        )}
      </Excalidraw>
      <input
        ref={fileInputRef}
        type="file"
        accept=".excalidraw,.json,.png,.svg,application/json,image/png,image/svg+xml"
        style={{ display: "none" }}
        onChange={handleDiskFileChange}
      />
      <LoadDrawingModal
        isOpen={isLoadModalOpen}
        userId={user.id}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        onClose={() => setIsLoadModalOpen(false)}
        onLoadFromDisk={() => fileInputRef.current?.click()}
        onSelectCloudDrawing={handleSelectAnyCloudDrawing}
        onDeletePageInWorkspace={handleDeletePageInWorkspace}
        onImportSceneContent={handleImportSceneContent}
      />
      <GroupManageModal
        isOpen={isGroupModalOpen}
        userId={user.id}
        groups={workspaces}
        activeGroupId={activeWorkspaceId}
        onClose={() => setIsGroupModalOpen(false)}
        onSelectCloudDrawing={handleSelectAnyCloudDrawing}
        onCreateGroup={handleCreateWorkspace}
        onRenameGroup={handleRenameWorkspace}
        onDeleteGroup={handleDeleteWorkspace}
        onSwitchGroup={handleSelectWorkspace}
        onCreatePageInGroup={handleCreatePageInWorkspace}
        onRenamePageInGroup={handleRenamePageInWorkspace}
        onDeletePageInGroup={handleDeletePageInWorkspace}
        onMovePageBetweenGroups={handleMovePageBetweenWorkspaces}
        onDuplicatePageInGroup={handleDuplicatePageInWorkspace}
      />
      <McpModal
        isOpen={isMcpModalOpen}
        workspaces={workspaces}
        onClose={() => setIsMcpModalOpen(false)}
      />
      <ShareCloudModal
        isOpen={isShareModalOpen}
        workspace={workspaces.find((w) => w.id === activeWorkspaceId)}
        drawings={drawings}
        activeDrawingId={activeDrawingId}
        isCollabEnabled={isCollabAvailable}
        onStartLiveCollab={onCollabDialogOpen}
        onClose={() => setIsShareModalOpen(false)}
      />
      <SaveNameModal
        target={saveModalTarget}
        initialName={
          drawings.find((d) => d.id === activeDrawingId)?.title ||
          excalidrawAPI?.getName() ||
          "Untitled"
        }
        onClose={() => setSaveModalTarget(null)}
        onConfirm={handleConfirmSaveName}
      />
    </div>
  );
};

const ExcalidrawApp = () => {
  useHandleAppTheme();
  const shareParam = useMemo(
    () => new URLSearchParams(window.location.search).get("share")?.trim() || "",
    [],
  );

  const [authStatus, setAuthStatus] = useState<
    "loading" | "unauthenticated" | "authenticated"
  >(shareParam ? "authenticated" : "loading");
  const [user, setUser] = useState<CloudUser | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    if (shareParam) {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const err = params.get("auth_error");
    if (err) {
      setAuthError(err);
      params.delete("auth_error");
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${
        nextSearch ? `?${nextSearch}` : ""
      }${window.location.hash}`;
      window.history.replaceState({}, "", nextUrl);
    }

    fetchMe()
      .then((me) => {
        if (me) {
          try {
            const pendingShare = localStorage.getItem(
              PENDING_SHARE_STORAGE_KEY,
            );
            if (pendingShare) {
              localStorage.removeItem(PENDING_SHARE_STORAGE_KEY);
              window.location.replace(
                `/?share=${encodeURIComponent(pendingShare)}`,
              );
              return;
            }
          } catch {
            // ignore
          }
          setUser(me);
          setAuthStatus("authenticated");
        } else {
          setAuthStatus("unauthenticated");
        }
      })
      .catch(() => {
        setAuthStatus("unauthenticated");
      });
  }, [shareParam]);

  const handleLogout = useCallback(async () => {
    const uid = user?.id;
    try {
      await logout();
    } finally {
      clearMemoryCache();
      if (uid) {
        clearUserLocalCache(uid);
      }
      try {
        localStorage.removeItem(STORAGE_KEYS.LOCAL_STORAGE_ELEMENTS);
        localStorage.removeItem(STORAGE_KEYS.LOCAL_STORAGE_APP_STATE);
      } catch {
        // ignore
      }
      setUser(null);
      setAuthStatus("unauthenticated");
    }
  }, [user?.id]);

  if (shareParam) {
    return (
      <TopErrorBoundary>
        <Provider store={appJotaiStore}>
          <SharedViewer shareId={shareParam} />
        </Provider>
      </TopErrorBoundary>
    );
  }

  if (authStatus === "loading") {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontFamily: "Assistant, system-ui, sans-serif",
          opacity: 0.75,
        }}
      >
        Loading Excalidraw Cloud...
      </div>
    );
  }

  if (authStatus !== "authenticated" || !user) {
    return <CloudLoginScreen authError={authError} />;
  }

  return (
    <TopErrorBoundary>
      <Provider store={appJotaiStore}>
        <ExcalidrawAPIProvider>
          <ExcalidrawWrapper user={user} onLogout={handleLogout} />
        </ExcalidrawAPIProvider>
      </Provider>
    </TopErrorBoundary>
  );
};

export default ExcalidrawApp;
