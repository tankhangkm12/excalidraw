import React, { useEffect, useState } from "react";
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
  const [name, setName] = useState("");
  const [workspaceId, setWorkspaceId] = useState<string>("");
  const [created, setCreated] = useState<CreateMcpKeyResponse | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setLoading(true);
    setError(null);
    listMcpKeys()
      .then((list) => setKeys(list))
      .catch((err) => setError(err.message || "Failed to load MCP keys"))
      .finally(() => setLoading(false));
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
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
      setError(err.message || "Failed to create MCP key");
    }
  };

  const handleRevoke = async (keyId: string) => {
    if (!window.confirm("Revoke this MCP key? Connected AI clients will lose access.")) {
      return;
    }
    try {
      const next = await revokeMcpKey(keyId);
      setKeys(next);
      if (created?.meta.id === keyId) {
        setCreated(null);
      }
    } catch (err: any) {
      setError(err.message || "Failed to revoke key");
    }
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      // ignore
    }
  };

  const jsonSnippet = created
    ? JSON.stringify(
        {
          mcpServers: {
            "excalidraw-cloud": {
              url: created.mcpUrl,
            },
          },
        },
        null,
        2,
      )
    : "";

  const cliSnippet = created
    ? `claude mcp add --transport http excalidraw-cloud ${created.mcpUrl}`
    : "";

  return (
    <div className="mcp-modal-backdrop" onMouseDown={onClose}>
      <div
        className="mcp-modal-card"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mcp-modal-header">
          <div>
            <h2>Personal Excalidraw MCP</h2>
            <p>
              Create an isolated Streamable HTTP MCP endpoint for your AI
              clients to draw and save directly into your cloud workspaces.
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
          />
          <select
            value={workspaceId}
            onChange={(e) => setWorkspaceId(e.target.value)}
            title="Workspace scope"
          >
            <option value="">All my workspaces</option>
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                Only: {ws.name}
              </option>
            ))}
          </select>
          <button type="submit">Create MCP</button>
        </form>

        {created && (
          <div className="mcp-modal-created">
            <div className="mcp-modal-created-title">
              Created "{created.meta.name}" — copy your private URL now (shown once):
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
                <span>JSON Config (`mcpServers`)</span>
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
                : "All workspaces";
              return (
                <div key={k.id} className="mcp-modal-key-row">
                  <div className="mcp-modal-key-info">
                    <strong>{k.name}</strong>
                    <span>
                      {k.prefix} · {scopeName}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="mcp-modal-revoke"
                    onClick={() => handleRevoke(k.id)}
                  >
                    Revoke
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
