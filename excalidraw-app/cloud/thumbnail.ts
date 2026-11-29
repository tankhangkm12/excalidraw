import { exportScene } from "@excalidraw/excalidraw";
import type { NonDeletedExcalidrawElement } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

export async function generateDrawingThumbnail(
  elements: readonly { isDeleted?: boolean }[],
  appState: Partial<AppState>,
  files: BinaryFiles,
): Promise<string | undefined> {
  const visible = elements.filter(
    (el): el is NonDeletedExcalidrawElement => !el.isDeleted,
  );
  if (visible.length === 0) {
    return undefined;
  }
  try {
    const canvas = await exportScene({
      type: "canvas",
      data: {
        elements: visible,
        appState: {
          viewBackgroundColor: appState.viewBackgroundColor || "#ffffff",
        },
        files,
      },
      config: {
        theme: "light",
        padding: 20,
        maxWidthOrHeight: 420,
      },
    });
    const webp = canvas.toDataURL("image/webp", 0.8);
    if (webp.startsWith("data:image/webp")) {
      return webp;
    }
    return canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}
