"use client";
import { useState } from "react";
import { theme } from "../lib/theme";
import LoginAsButton from "./LoginAsButton";
import { useT } from "../lib/i18n";

// Shared "generate login / reset password" UI for patient, doctor, and employee
// cards. Each caller supplies its own onGenerate() that calls the right
// create_*_credentials RPC - the same RPC handles both first-time generation
// and password resets (calling it again on an existing account just issues a
// fresh temp password), so this component only needs one action, labeled
// differently depending on whether an account already exists.
// The new password is kept here, outside the card, until "Done" is pressed.
// Pages refresh themselves when their record changes (the doctor page listens
// to the doctors table, and generating a password changes that row), which
// redrew the card about a second after a reset and threw the password and the
// WhatsApp button away before anyone could send it (Mohamed Said, 15 Dec
// 2026). It lives in memory only: leaving or reloading the page still clears
// it, as the card says.
const pendingResults = new Map();

export default function PortalAccessCard({ hasAccount, username, defaultUsername, onGenerate, buildWhatsAppLink, loginAs }) {
  const { t } = useT();
  const resultKey = loginAs ? `${loginAs.type}:${loginAs.id}` : `user:${username || defaultUsername || ""}`;
  const [usernameDraft, setUsernameDraft] = useState(username || defaultUsername || "");
  const [busy, setBusy] = useState(false);
  // Kept for 15 minutes at most, so it does not reappear much later.
  const [result, setResultState] = useState(() => {
    const kept = pendingResults.get(resultKey);
    return kept && Date.now() - kept.at < 15 * 60 * 1000 ? kept : null;
  });
  const setResult = (r) => {
    if (r) { r = { ...r, at: Date.now() }; pendingResults.set(resultKey, r); }
    else pendingResults.delete(resultKey);
    setResultState(r);
  };
  const [error, setError] = useState("");
  const [confirmingReset, setConfirmingReset] = useState(false);

  async function handleGenerate() {
    if (!usernameDraft) {
      setError("Enter a username.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const pwd = await onGenerate(usernameDraft);
      if (!pwd) throw new Error("Could not generate credentials.");
      setResult({ username: usernameDraft, password: pwd });
      setConfirmingReset(false);
    } catch (e) {
      setError(e.message || "Failed to generate credentials.");
    }
    setBusy(false);
  }

  return (
    <div style={{ background: "#fff", borderRadius: 16, padding: 24, marginBottom: 20, boxShadow: "0 4px 20px rgba(39,33,77,0.06)" }}>
      <h3 style={{ color: theme.navy, marginTop: 0, marginBottom: 4 }}>{t("Portal Access")}</h3>
      <p style={{ fontSize: 12, color: theme.gray, marginTop: 0, marginBottom: 16 }}>
        {t("The username and password used to log in to their own portal.")}
      </p>

      {result ? (
        <div style={{ background: "#e8f5e9", borderRadius: 8, padding: 16 }}>
          <p style={{ fontSize: 12, color: "#2e7d32", fontWeight: 700, margin: "0 0 10px" }}>
            {t("Share these now - the password won't be shown again after you leave this page.")}
          </p>
          <div style={{ fontSize: 14, marginBottom: 6 }}>
            <strong>{t("Username:")}</strong> {result.username}
          </div>
          <div style={{ fontSize: 14, display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
            <strong>{t("Password:")}</strong>
            <code style={{ background: "#fff", padding: "3px 10px", borderRadius: 4, fontSize: 14 }}>{result.password}</code>
            <button
              onClick={() => navigator.clipboard?.writeText(result.password)}
              style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #cde5cf", background: "#fff", cursor: "pointer", color: theme.navy, fontWeight: 600 }}
            >
              {t("Copy")}
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            {buildWhatsAppLink && (
              <a
                href={buildWhatsAppLink(result.username, result.password)}
                target="_blank"
                rel="noreferrer"
                style={{ padding: "8px 16px", borderRadius: 8, background: "#25D366", color: "#fff", fontWeight: 700, textDecoration: "none", fontSize: 13 }}
              >
                {t("Send via WhatsApp")}
              </a>
            )}
            <button
              onClick={() => setResult(null)}
              style={{ fontSize: 12, color: theme.gray, background: "none", border: "none", cursor: "pointer", textDecoration: "underline" }}
            >
              {t("Done")}
            </button>
          </div>
        </div>
      ) : hasAccount && confirmingReset ? (
        <div style={{ background: "#fff8e1", borderRadius: 8, padding: 16 }}>
          <p style={{ fontSize: 13, color: "#a97c00", fontWeight: 700, margin: "0 0 4px" }}>
            {t("Reset this password now?")}
          </p>
          <p style={{ fontSize: 12, color: theme.gray, margin: "0 0 14px" }}>
            {t("Any password shared with {username} earlier - including one from an old screenshot or message - will stop working immediately.", { username })}
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => setConfirmingReset(false)}
              style={{ padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: theme.navy, fontWeight: 600, cursor: "pointer", fontSize: 13 }}
            >
              {t("Cancel")}
            </button>
            <button onClick={handleGenerate} disabled={busy} style={btnStyle}>
              {busy ? t("Resetting...") : t("Yes, Reset Now")}
            </button>
          </div>
        </div>
      ) : hasAccount ? (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontSize: 12, color: theme.gray }}>{t("Username")}</div>
            <div style={{ fontSize: 15, color: theme.navy, fontWeight: 700 }}>{username}</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {/* Sits next to Reset Password because that's where an admin already
                is when they want to check what this person actually sees. */}
            {loginAs && <LoginAsButton type={loginAs.type} id={loginAs.id} name={loginAs.name} size="small" />}
            <button onClick={() => setConfirmingReset(true)} disabled={busy} style={btnStyle}>
              {t("Reset Password")}
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8 }}>
          <input
            value={usernameDraft}
            onChange={(e) => setUsernameDraft(e.target.value)}
            placeholder={t("Username")}
            style={{ flex: 1, padding: "10px 12px", borderRadius: 8, border: "1px solid #ddd", fontSize: 14, boxSizing: "border-box" }}
          />
          <button onClick={handleGenerate} disabled={busy} style={btnStyle}>
            {busy ? t("Generating...") : t("Generate Login")}
          </button>
        </div>
      )}
      {error && <p style={{ color: "#ba1a1a", fontSize: 13, marginTop: 8, marginBottom: 0 }}>{t(error)}</p>}
    </div>
  );
}

const btnStyle = { padding: "10px 20px", borderRadius: 8, border: "none", background: theme.navy, color: "#fff", fontWeight: 700, cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" };
