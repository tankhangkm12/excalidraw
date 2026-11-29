import { eyeIcon, LoadIcon, loginIcon, stackPushIcon } from "@excalidraw/excalidraw/components/icons";
import { MainMenu } from "@excalidraw/excalidraw/index";
import React from "react";

import { isDevEnv } from "@excalidraw/common";

import type { Theme } from "@excalidraw/element/types";

import { LanguageList } from "../app-language/LanguageList";
import type { CloudUser } from "../cloud/cloudApi";

import { saveDebugState } from "./DebugCanvas";

export const AppMainMenu: React.FC<{
  onCollabDialogOpen: () => any;
  isCollaborating: boolean;
  isCollabEnabled: boolean;
  theme: Theme | "system";
  refresh: () => void;
  user?: CloudUser;
  onOpenLoadModal?: () => void;
  onSaveToDrive?: () => void;
  onOpenMcp?: () => void;
  onLogout?: () => void;
}> = React.memo((props) => {
  return (
    <MainMenu>
      <MainMenu.DefaultItems.LoadScene />
      {props.onOpenLoadModal && (
        <MainMenu.Item icon={LoadIcon} onSelect={() => props.onOpenLoadModal!()}>
          Open from Cloud / Drive / Disk...
        </MainMenu.Item>
      )}
      <MainMenu.DefaultItems.SaveToActiveFile />
      <MainMenu.DefaultItems.Export />
      {props.onSaveToDrive && (
        <MainMenu.Item icon={stackPushIcon} onSelect={() => props.onSaveToDrive!()}>
          Save to Google Drive
        </MainMenu.Item>
      )}
      <MainMenu.DefaultItems.SaveAsImage />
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
      {props.onOpenMcp && (
        <MainMenu.Item icon={stackPushIcon} onSelect={() => props.onOpenMcp!()}>
          Create / Manage MCP
        </MainMenu.Item>
      )}
      {props.user && props.onLogout && (
        <MainMenu.Item icon={loginIcon} onSelect={() => props.onLogout!()}>
          Sign out ({props.user.email})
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
