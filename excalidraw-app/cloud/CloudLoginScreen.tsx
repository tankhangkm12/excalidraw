import React from "react";
import "./CloudLoginScreen.scss";

const AUTH_ERROR_LABELS: Record<string, string> = {
  invalid_state: "Your sign-in session expired. Please try again.",
  token_exchange_failed: "Google authorization failed. Please try again.",
  missing_access_token: "Could not complete Google sign-in.",
  userinfo_failed: "Failed to load your Google profile.",
  unverified_email: "A verified Google email address is required.",
  callback_error: "Unexpected error during Google sign-in.",
  access_denied: "Google sign-in was cancelled.",
};

export const CloudLoginScreen: React.FC<{
  authError?: string | null;
  notice?: string | null;
}> = ({ authError, notice }) => {
  const errorText = authError
    ? AUTH_ERROR_LABELS[authError] || `Sign-in error: ${authError}`
    : null;

  return (
    <div className="cloud-login-backdrop">
      <div className="cloud-login-card">
        <div className="cloud-login-logo" aria-hidden="true">
          <svg viewBox="0 0 40 40" width="44" height="44" fill="none">
            <rect width="40" height="40" rx="10" fill="#6965db" />
            <path
              d="M12 28L20 11L28 28H12Z"
              stroke="#ffffff"
              strokeWidth="2.6"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <h1 className="cloud-login-title">Excalidraw Cloud</h1>
        <p className="cloud-login-subtitle">
          Sign in or sign up with Google to access your private workspaces and
          sync drawings to S3 cloud storage.
        </p>

        {notice && !errorText && (
          <div className="cloud-login-notice">{notice}</div>
        )}
        {errorText && <div className="cloud-login-error">{errorText}</div>}

        <a className="cloud-login-google-btn" href="/api/auth/google">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              fill="#4285F4"
              d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
            />
            <path
              fill="#34A853"
              d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.09.73-2.49 1.16-4.22 1.16-3.24 0-5.99-2.19-6.97-5.13H1.03v3.14C3.05 21.17 7.21 24 12 24Z"
            />
            <path
              fill="#FBBC05"
              d="M5.03 14.02A7.18 7.18 0 0 1 4.65 12c0-.7.13-1.38.38-2.02V6.84H1.03A11.99 11.99 0 0 0 0 12c0 1.94.46 3.77 1.03 5.16l4-3.14Z"
            />
            <path
              fill="#EA4335"
              d="M12 4.75c1.8 0 3.41.62 4.68 1.84l3.51-3.51C18.07 1.19 15.3 0 12 0 7.21 0 3.05 2.83 1.03 6.84l4 3.14C6.01 6.94 8.76 4.75 12 4.75Z"
            />
          </svg>
          <span>Continue with Google</span>
        </a>

        <p className="cloud-login-note">
          Each user gets isolated workspaces &amp; cloud-backed diagrams.
        </p>
      </div>
    </div>
  );
};
