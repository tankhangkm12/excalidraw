import React, { useEffect, useRef, useState } from "react";
import "./CloudDialog.scss";

/**
 * Shared accessible modal wrapper that:
 * - sets ARIA dialog semantics & restores focus on unmount
 * - handles Escape cleanly with stopPropagation()
 * - stops single-key shortcuts from leaking to Excalidraw's global keyboard handler
 */
export const CloudDialog: React.FC<{
  isOpen: boolean;
  onClose: () => void;
  backdropClassName: string;
  cardClassName: string;
  ariaLabel?: string;
  children: React.ReactNode;
}> = ({
  isOpen,
  onClose,
  backdropClassName,
  cardClassName,
  ariaLabel,
  children,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const prevFocus = document.activeElement as HTMLElement | null;

    const timer = window.setTimeout(() => {
      if (cardRef.current && !cardRef.current.contains(document.activeElement)) {
        const focusable = cardRef.current.querySelector<HTMLElement>(
          'input:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        (focusable ?? cardRef.current).focus({ preventScroll: true });
      }
    }, 10);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      // Prevent Excalidraw's handleKeyboardGlobally from handling shortcuts behind the modal
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        e.stopPropagation();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
      if (prevFocus && typeof prevFocus.focus === "function") {
        prevFocus.focus({ preventScroll: true });
      }
    };
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  return (
    <div className={backdropClassName} onMouseDown={onClose}>
      <div
        ref={cardRef}
        className={cardClassName}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            e.stopPropagation();
          }
        }}
      >
        {children}
      </div>
    </div>
  );
};

export const CloudConfirmModal: React.FC<{
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({
  isOpen,
  title,
  message,
  confirmLabel = "Confirm",
  danger = false,
  onCancel,
  onConfirm,
}) => {
  return (
    <CloudDialog
      isOpen={isOpen}
      onClose={onCancel}
      backdropClassName="cloud-dialog-confirm-backdrop"
      cardClassName="cloud-dialog-confirm-card"
      ariaLabel={title}
    >
      <h3>{title}</h3>
      <p>{message}</p>
      <div className="cloud-dialog-confirm-actions">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className={danger ? "is-danger" : "is-primary"}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </CloudDialog>
  );
};

export const CloudPromptModal: React.FC<{
  isOpen: boolean;
  title: string;
  initialValue: string;
  placeholder?: string;
  submitLabel?: string;
  onCancel: () => void;
  onSubmit: (value: string) => void;
}> = ({
  isOpen,
  title,
  initialValue,
  placeholder,
  submitLabel = "Save",
  onCancel,
  onSubmit,
}) => {
  const [val, setVal] = useState(initialValue);
  const prevOpenRef = useRef(false);

  useEffect(() => {
    if (isOpen && !prevOpenRef.current) {
      setVal(initialValue);
    }
    prevOpenRef.current = isOpen;
  }, [isOpen, initialValue]);

  return (
    <CloudDialog
      isOpen={isOpen}
      onClose={onCancel}
      backdropClassName="cloud-dialog-confirm-backdrop"
      cardClassName="cloud-dialog-confirm-card"
      ariaLabel={title}
    >
      <h3>{title}</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = val.trim();
          if (trimmed) {
            onSubmit(trimmed);
          }
        }}
      >
        <input
          type="text"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          placeholder={placeholder}
          autoFocus
        />
        <div className="cloud-dialog-confirm-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="is-primary">
            {submitLabel}
          </button>
        </div>
      </form>
    </CloudDialog>
  );
};
