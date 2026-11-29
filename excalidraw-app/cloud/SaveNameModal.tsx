import React, { useEffect, useRef, useState } from "react";
import { CloudDialog } from "./CloudDialog";
import "./SaveNameModal.scss";

export type SaveTargetKind = "disk" | "image" | "cloud" | "drive";

const TARGET_TITLES: Record<SaveTargetKind, string> = {
  disk: "Save to Disk",
  image: "Export Image",
  cloud: "Save to Cloud (S3)",
  drive: "Save to Google Drive",
};

const TARGET_DESCRIPTIONS: Record<SaveTargetKind, string> = {
  disk: "Enter a file name before saving the .excalidraw file to your computer.",
  image: "Enter the image file name before choosing PNG or SVG export options.",
  cloud: "Enter or confirm the drawing name to save to your Cloud (S3) group.",
  drive: "Enter a file name to save as .excalidraw in your Google Drive.",
};

export const SaveNameModal: React.FC<{
  target: SaveTargetKind | null;
  initialName: string;
  onClose: () => void;
  onConfirm: (target: SaveTargetKind, name: string) => Promise<void>;
}> = ({ target, initialName, onClose, onConfirm }) => {
  const [name, setName] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const prevTargetRef = useRef<SaveTargetKind | null>(null);

  useEffect(() => {
    let timer: number | undefined;
    if (target && prevTargetRef.current !== target) {
      setName(initialName || "Untitled");
      setError(null);
      setSaving(false);
      timer = window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 20);
    }
    prevTargetRef.current = target;
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [target, initialName]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target || saving) return;
    const cleaned = name.trim() || "Untitled";
    setSaving(true);
    setError(null);
    try {
      await onConfirm(target, cleaned);
      onClose();
    } catch (err: any) {
      setError(err?.message || "Save failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <CloudDialog
      isOpen={Boolean(target)}
      onClose={() => {
        if (!saving) onClose();
      }}
      backdropClassName="save-name-backdrop"
      cardClassName="save-name-card"
      ariaLabel={target ? TARGET_TITLES[target] : "Save"}
    >
      {target && (
        <>
          <h2>{TARGET_TITLES[target]}</h2>
          <p>{TARGET_DESCRIPTIONS[target]}</p>
          <form onSubmit={handleSubmit}>
            <div className="save-name-field">
              <label htmlFor="exc-save-name-input">Name</label>
              <input
                id="exc-save-name-input"
                ref={inputRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={saving}
                placeholder="Untitled"
              />
            </div>
            {error && <div className="save-name-error">{error}</div>}
            <div className="save-name-actions">
              <button
                type="button"
                className="save-name-cancel"
                onClick={onClose}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="save-name-confirm"
                disabled={saving}
              >
                {saving
                  ? "Saving..."
                  : target === "image"
                    ? "Continue"
                    : "Save"}
              </button>
            </div>
          </form>
        </>
      )}
    </CloudDialog>
  );
};
