import React, { useState } from "react";

import { Card } from "@excalidraw/excalidraw/components/Card";
import { IconButton } from "@excalidraw/excalidraw/components/IconButton";

const CloudS3Icon = (
  <svg viewBox="0 0 24 24" width="38" height="38" fill="none" aria-hidden="true">
    <path
      d="M6.5 18.5h11a4 4 0 0 0 .55-7.96A5.5 5.5 0 0 0 7.36 9.1 3.75 3.75 0 0 0 6.5 18.5Z"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinejoin="round"
    />
    <path
      d="M12 10.5v5m0-5-2 2m2-2 2 2"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const ExportToCloudS3: React.FC<{
  workspaceName?: string;
  drawingTitle?: string;
  onSaveToCloud: () => Promise<void>;
  onSuccess: () => void;
  onError: (error: Error) => void;
}> = ({ workspaceName, drawingTitle, onSaveToCloud, onSuccess, onError }) => {
  const [saving, setSaving] = useState(false);

  const label = saving ? "Saving..." : "Save to Cloud";

  return (
    <Card color="primary">
      <div className="Card-icon">{CloudS3Icon}</div>
      <h2>Save to Cloud (S3)</h2>
      <div className="Card-details">
        Save <strong>{drawingTitle || "current drawing"}</strong>
        {workspaceName ? ` in "${workspaceName}"` : ""} to your private S3 workspace.
      </div>
      <IconButton
        className="Card-button"
        type="button"
        title={label}
        aria-label={label}
        showAriaLabel={true}
        onClick={async () => {
          if (saving) {
            return;
          }
          setSaving(true);
          try {
            await onSaveToCloud();
            onSuccess();
          } catch (error: any) {
            console.error(error);
            onError(
              error instanceof Error
                ? error
                : new Error("Could not save to Cloud (S3)."),
            );
          } finally {
            setSaving(false);
          }
        }}
      />
    </Card>
  );
};
