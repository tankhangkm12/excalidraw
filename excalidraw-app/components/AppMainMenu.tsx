import { isDarwin } from "@excalidraw/common";
import {
  eyeIcon,
  LoadIcon,
  loginIcon,
  save,
  share,
  stackPushIcon,
} from "@excalidraw/excalidraw/components/icons";
import { MainMenu, useEditorInterface } from "@excalidraw/excalidraw/index";
import React from "react";

import { isDevEnv } from "@excalidraw/common";

import type { Theme } from "@excalidraw/element/types";

import { LanguageList } from "../app-language/LanguageList";
import type { CloudUser } from "../cloud/cloudApi";

import { saveDebugState } from "./DebugCanvas";

const GroupSettingsIcon = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">
    <path
      d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.38a1.5 1.5 0 0 1 1.15.54l1.14 1.37a1.5 1.5 0 0 0 1.15.54H19.5A1.5 1.5 0 0 1 21 8.95v8.55a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11Z"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    />
  </svg>
);

export const AppMainMenu: React.FC<{
  onCollabDialogOpen: () => any;
  isCollaborating: boolean;
  isCollabEnabled: boolean;
  theme: Theme | "system";
  refresh: () => void;
  user?: CloudUser;
  onOpenLoadModal?: () => void;
  onQuickCloudSave?: () => void;
  onOpenShareModal?: () => void;
  onOpenGroupManager?: () => void;
  onOpenMcp?: () => void;
  onLogout?: () => void;
}> = React.memo((props) => {
  const editorInterface = useEditorInterface();
  const isMobile = editorInterface.formFactor === "phone";

  return (
    <MainMenu>
      {props.onOpenLoadModal ? (
        <MainMenu.Item
          icon={LoadIcon}
          shortcut={isDarwin ? "⌘O" : "Ctrl+O"}
          onSelect={() => props.onOpenLoadModal!()}
        >
          Open
        </MainMenu.Item>
      ) : (
        <MainMenu.DefaultItems.LoadScene />
      )}
      {props.onQuickCloudSave && (
        <MainMenu.Item
          icon={save}
          shortcut={isDarwin ? "⌘S" : "Ctrl+S"}
          onSelect={() => props.onQuickCloudSave!()}
        >
          Save to Cloud
        </MainMenu.Item>
      )}
      <MainMenu.DefaultItems.Export />
      {isMobile && props.onOpenShareModal && (
        <MainMenu.Item icon={share} onSelect={() => props.onOpenShareModal!()}>
          Share Link / Access
        </MainMenu.Item>
      )}
      {props.isCollabEnabled && (
        <MainMenu.DefaultItems.LiveCollaborationTrigger
          isCollaborating={props.isCollaborating}
          onSelect={() => props.onCollabDialogOpen()}
        />
      )}
      <MainMenu.DefaultItems.CommandPalette className="highlighted" />
      <MainMenu.DefaultItems.SearchMenu />
      <MainMenu.DefaultItems.Help />
      <MainMenu.DefaultItems.ClearCanvas />
      <MainMenu.Separator />
      {props.onOpenGroupManager && (
        <MainMenu.Item
          icon={GroupSettingsIcon}
          onSelect={() => props.onOpenGroupManager!()}
        >
          Manage Groups
        </MainMenu.Item>
      )}
      {props.onOpenMcp && (
        <MainMenu.Item icon={stackPushIcon} onSelect={() => props.onOpenMcp!()}>
          Create / Manage MCP
        </MainMenu.Item>
      )}
      {props.user && props.onLogout && (
        <MainMenu.Item icon={loginIcon} onSelect={() => props.onLogout!()}>
          Sign out
        </MainMenu.Item>
      )}
      {isDevEnv() && (
        <MainMenu.Item
          icon={eyeIcon}
          onSelect={() => {
            if (window.visualDebug) {
              delete window.visualDebug;
              saveDebugState({ enabled: false });
            } else {
              window.visualDebug = { data: [] };
              saveDebugState({ enabled: true });
            }
            props?.refresh();
          }}
        >
          Visual Debug
        </MainMenu.Item>
      )}
      <MainMenu.Separator />
      <MainMenu.DefaultItems.Preferences />
      <MainMenu.DefaultItems.ToggleTheme allowSystemTheme theme={props.theme} />
      <MainMenu.ItemCustom>
        <LanguageList style={{ width: "100%" }} />
      </MainMenu.ItemCustom>
      <MainMenu.DefaultItems.ChangeCanvasBackground />
    </MainMenu>
  );
});
