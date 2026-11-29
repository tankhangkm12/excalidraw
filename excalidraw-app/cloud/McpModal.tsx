import React, { useEffect, useRef, useState } from "react";
import { CloudConfirmModal, CloudDialog } from "./CloudDialog";
import {
  createMcpKey,
  listMcpKeys,
  revokeMcpKey,
  type CreateMcpKeyResponse,
  type McpKeyMeta,
  type WorkspaceMeta,
} from "./cloudApi";
import "./McpModal.scss";

export const McpModal: React.FC<{
  isOpen: boolean;
  workspaces: WorkspaceMeta[];
  onClose: () => void;
}> = ({ isOpen, workspaces, onClose }) => {
  const [keys, setKeys] = useState<McpKeyMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [pendingRevokeId, setPendingRevokeId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [workspaceId, setWorkspaceId] = useState<string>("");
  const [created, setCreated] = useState<CreateMcpKeyResponse | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setCreated(null);
      setError(null);
      setPendingRevokeId(null);
      return;
    }
    if (workspaceId && !workspaces.some((w) => w.id === workspaceId)) {
      setWorkspaceId("");
    }
    setLoading(true);
    setError(null);
    listMcpKeys()
      .then((list) => setKeys(list))
      .catch((err) => setError(err?.message || "Failed to load MCP keys"))
      .finally(() => setLoading(false));
  }, [isOpen, workspaces, workspaceId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    setError(null);
    try {
      const res = await createMcpKey(
        name.trim() || "My AI Client",
        workspaceId || null,
      );
      setCreated(res);
      setKeys((prev) => [res.meta, ...prev]);
      setName("");
    } catch (err: any) {
      setError(err?.message || "Failed to create MCP key");
    } finally {
      setCreating(false);
    }
  };

  const confirmRevoke = async () => {
    if (!pendingRevokeId) return;
    const keyId = pendingRevokeId;
    setPendingRevokeId(null);
    setRevokingId(keyId);
    setError(null);
    try {
      const next = await revokeMcpKey(keyId);
      setKeys(next);
      if (created?.meta.id === keyId) {
        setCreated(null);
      }
    } catch (err: any) {
      setError(err?.message || "Failed to revoke key");
    } finally {
      setRevokingId(null);
    }
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedField((cur) => (cur === label ? null : cur));
      }, 2000);
    } catch {
      setError("Clipboard copy failed. Please copy the value manually.");
    }
  };

  const bearerEndpoint = created
    ? `${new URL(created.mcpUrl).origin}/api/mcp`
    : "";

  const jsonSnippet = created
    ? JSON.stringify(
        {
          mcpServers: {
            "excalidraw-cloud": {
              url: bearerEndpoint,
              headers: {
                Authorization: `Bearer ${created.rawToken}`,
              },
            },
          },
        },
        null,
        2,
      )
    : "";

  const cliSnippet = created
    ? `claude mcp add --transport http excalidraw-cloud "${bearerEndpoint}" --header "Authorization: Bearer ${created.rawToken}"`
    : "";

  return (
    <>
      <CloudDialog
        isOpen={isOpen}
        onClose={onClose}
        backdropClassName="mcp-modal-backdrop"
        cardClassName="mcp-modal-card"
        ariaLabel="Personal Excalidraw MCP"
      >
        <div className="mcp-modal-header">
          <div>
            <h2>Personal Excalidraw MCP</h2>
            <p>
              Create an isolated Streamable HTTP MCP endpoint for your AI
              clients to draw and save directly into your cloud groups.
            </p>
          </div>
          <button
            type="button"
            className="mcp-modal-close"
            onClick={onClose}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {error && <div className="mcp-modal-error">{error}</div>}

        <form className="mcp-modal-form" onSubmit={handleCreate}>
          <input
            type="text"
            placeholder="MCP label (e.g. Antigravity / Claude)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={creating}
          />
          <select
            value={workspaceId}
            onChange={(e) => setWorkspaceId(e.target.value)}
            title="Group scope"
            disabled={creating}
          >
            <option value="">All my groups</option>
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                Only: {ws.name}
              </option>
            ))}
          </select>
          <button type="submit" disabled={creating}>
            {creating ? "Creating..." : "Create MCP"}
          </button>
        </form>

        {created && (
          <div className="mcp-modal-created">
            <div className="mcp-modal-created-title">
              Created "{created.meta.name}" — copy your private credentials now
              (shown once):
            </div>
            <div className="mcp-modal-code-row">
              <code>{created.mcpUrl}</code>
              <button
                type="button"
                onClick={() => copyText("url", created.mcpUrl)}
              >
                {copiedField === "url" ? "Copied" : "Copy URL"}
              </button>
            </div>
            <div className="mcp-modal-snippets">
              <div className="mcp-modal-snippet-head">
                <span>JSON Config (mcpServers with Bearer auth)</span>
                <button
                  type="button"
                  onClick={() => copyText("json", jsonSnippet)}
                >
                  {copiedField === "json" ? "Copied" : "Copy JSON"}
                </button>
              </div>
              <pre>{jsonSnippet}</pre>

              <div className="mcp-modal-snippet-head">
                <span>Claude Code CLI</span>
                <button
                  type="button"
                  onClick={() => copyText("cli", cliSnippet)}
                >
                  {copiedField === "cli" ? "Copied" : "Copy CLI"}
                </button>
              </div>
              <pre>{cliSnippet}</pre>
            </div>
          </div>
        )}

        <div className="mcp-modal-list-head">Active MCP Keys ({keys.length})</div>
        <div className="mcp-modal-list">
          {loading ? (
            <div className="mcp-modal-empty">Loading...</div>
          ) : keys.length === 0 ? (
            <div className="mcp-modal-empty">
              No personal MCP keys yet. Create one above.
            </div>
          ) : (
            keys.map((k) => {
              const scopeName = k.workspaceId
                ? workspaces.find((w) => w.id === k.workspaceId)?.name ||
                  k.workspaceId
                : "All groups";
              return (
                <div key={k.id} className="mcp-modal-key-row">
                  <div className="mcp-modal-key-info">
                    <strong>{k.name}</strong>
                    <span>
                      {k.prefix} · {scopeName}
                      {k.lastUsedAt
                        ? ` · Used ${new Date(k.lastUsedAt).toLocaleDateString()}`
                        : ""}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="mcp-modal-revoke"
                    disabled={revokingId === k.id}
                    onClick={() => setPendingRevokeId(k.id)}
                  >
                    {revokingId === k.id ? "Revoking..." : "Revoke"}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </CloudDialog>

      <CloudConfirmModal
        isOpen={Boolean(pendingRevokeId)}
        title="Revoke MCP key?"
        message="Revoke this MCP key? Connected AI clients using it will immediately lose access."
        confirmLabel="Revoke"
        danger
        onCancel={() => setPendingRevokeId(null)}
        onConfirm={() => void confirmRevoke()}
      />
    </>
  );
};
