import React from "react";

import { Card } from "@excalidraw/excalidraw/components/Card";
import { IconButton } from "@excalidraw/excalidraw/components/IconButton";
import { ExportImageIcon } from "@excalidraw/excalidraw/components/icons";

export const ExportToImageCard: React.FC<{
  onRequestExportImage: () => void;
}> = ({ onRequestExportImage }) => {
  return (
    <Card color="lime">
      <div className="Card-icon">{ExportImageIcon}</div>
      <h2>Export image</h2>
      <div className="Card-details">
        Export as PNG, SVG, or copy the diagram image to clipboard.
      </div>
      <IconButton
        className="Card-button"
        type="button"
        title="Export image"
        aria-label="Export image"
        showAriaLabel={true}
        onClick={onRequestExportImage}
      />
    </Card>
  );
};
