import React from "react";

/**
 * Centered modal dialog with a header, close button, Escape-to-close, and
 * click-backdrop-to-close. Shared by the projects-page modals (`Home.tsx`) and
 * the new-project onboarding window.
 */
export const ModalShell: React.FC<{
  title: string;
  onClose: () => void;
  width?: string;
  /** When false, the modal can't be closed by Escape, backdrop click, or the
   *  header × (which is hidden) — only by an explicit action in its body.
   *  Used for the new-project onboarding window, which must persist until a
   *  deliberate choice. Defaults to true. */
  dismissable?: boolean;
  children: React.ReactNode;
}> = ({ title, onClose, width = "min(480px, 92vw)", dismissable = true, children }) => {
  React.useEffect(() => {
    if (!dismissable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, dismissable]);
  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--scrim)",
      }}
      onClick={dismissable ? onClose : undefined}
    >
      <div
        style={{
          background: "var(--ink-1)",
          // Match the editor chrome (floating windows / details card): a quiet
          // --border-muted rule + soft drop shadow, not the hard --shadow-lg
          // ring (which is --line, a bright bone colour in dark mode).
          border: "1px solid var(--border-muted)",
          borderRadius: "var(--r-card)",
          width,
          maxHeight: "85vh",
          display: "flex",
          flexDirection: "column",
          boxShadow: "var(--shadow-window)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: "var(--space-4) var(--space-5)",
            borderBottom: "1px solid var(--line-soft)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <h3 style={{ margin: 0, fontSize: "var(--fs-md)", fontWeight: "var(--fw-medium)" }}>
            {title}
          </h3>
          {dismissable && (
            <button
              className="btn-icon"
              onClick={onClose}
              style={{ fontSize: "var(--fs-xl)" }}
              aria-label="Close"
            >
              ×
            </button>
          )}
        </div>
        {children}
      </div>
    </div>
  );
};
