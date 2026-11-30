import { useEffect, useState } from "react"
import { HARNESSES, type GatewayHarnessStatus, type GatewayKeyView, type GatewayView } from "../shared/types"
import { Icon } from "./icons"
import { Toggle } from "./Toggle"

/** AI Gateway's API keys page, with the "create key" dialog open, on whichever team you pick. */
export const CREATE_KEY_URL = "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys%3FshowCreateKeyModal"

const open = (url: string) => void window.ctrl.openExternal(url)

const DOTS: Record<GatewayHarnessStatus["state"], string> = { off: "disabled", on: "connected", pending: "pending", error: "failed" }

/** Shown only when a harness isn't using the key yet: green is enough when it is. */
function harnessProblem(status: GatewayHarnessStatus): string | null {
  if (status.state === "pending") return status.detail ? `Waiting: ${status.detail}` : "Setting up…"
  if (status.state === "error") return status.detail ?? "Couldn't set it up"
  return null
}

/** Name and key of a new key. The key is checked with AI Gateway before it's saved. */
function KeyEditor({ count, onDone }: { count: number; onDone(): void }) {
  const [label, setLabel] = useState("")
  const [key, setKey] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const save = () => {
    if (!key.trim() || busy) return
    setBusy(true)
    setError(null)
    void window.ctrl
      .addGatewayKey(label, key)
      .then((err) => (err ? setError(err) : onDone()))
      .finally(() => setBusy(false))
  }
  return (
    <div
      className="setting setting-stack tool-editor"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") save()
        if (e.key === "Escape") (e.stopPropagation(), onDone())
      }}
    >
      <label>
        <span>Name</span>
        <input className="setting-input" value={label} autoFocus placeholder={count ? "Personal" : "Work"} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label>
        <span>Key</span>
        <input
          className="setting-input mono"
          type="password"
          value={key}
          spellCheck={false}
          autoComplete="off"
          placeholder="vck_…"
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      <div className="setting-desc wide">
        An AI Gateway API key.{" "}
        <a href={CREATE_KEY_URL} onClick={(e) => (e.preventDefault(), open(CREATE_KEY_URL))}>
          Create one on vercel.com
        </a>
        , on the team that pays for your sessions. ctrl keeps it encrypted with the macOS Keychain.
      </div>
      {error && <div className="setting-desc wide mcp-error">{error}</div>}
      <div className="setting-actions tool-editor-actions">
        <button className="btn" onClick={onDone}>
          Cancel
        </button>
        <button className="btn primary" disabled={!key.trim() || busy} onClick={save}>
          {busy ? "Checking…" : "Save"}
        </button>
      </div>
    </div>
  )
}

function KeyRow({ k, active }: { k: GatewayKeyView; active: boolean }) {
  const [renaming, setRenaming] = useState(false)
  const [label, setLabel] = useState(k.label)
  const [confirm, setConfirm] = useState(false)
  const failed = !!k.credits && "error" in k.credits
  const rename = () => {
    if (label.trim() && label.trim() !== k.label) void window.ctrl.renameGatewayKey(k.id, label)
    setRenaming(false)
  }
  return (
    <div className="setting">
      <div className="mcp-name">
        <span className={`mcp-dot ${active ? (failed ? "failed" : "connected") : "disabled"}`} />
        <div style={{ minWidth: 0 }}>
          {renaming ? (
            <input
              className="setting-input"
              value={label}
              autoFocus
              onChange={(e) => setLabel(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => {
                if (e.key === "Enter") rename()
                if (e.key === "Escape") (e.stopPropagation(), setLabel(k.label), setRenaming(false))
              }}
            />
          ) : (
            <div className="setting-title">
              {k.label} {active && <span className="pill">Active</span>}
            </div>
          )}
          <div className="setting-desc">
            <code>…{k.last4}</code>
          </div>
          {failed && <div className="setting-desc mcp-error">{(k.credits as { error: string }).error}</div>}
        </div>
      </div>
      <div className="mcp-actions">
        {!active && (
          <button className="btn" onClick={() => void window.ctrl.activateGatewayKey(k.id)}>
            Use
          </button>
        )}
        {confirm ? (
          <button className="btn danger" onClick={() => void window.ctrl.removeGatewayKey(k.id)} onBlur={() => setConfirm(false)} autoFocus>
            Remove
          </button>
        ) : (
          <>
            <button className="icon-btn" title="Rename" onClick={() => setRenaming(true)}>
              <Icon name="compose" />
            </button>
            <button className="icon-btn" title="Remove key" onClick={() => setConfirm(true)}>
              <Icon name="trash" />
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** Settings → AI Gateway: the keys ctrl keeps, the active one, and whether every harness uses it. */
export function GatewaySettings({ gateway }: { gateway: GatewayView }) {
  const [adding, setAdding] = useState(false)
  useEffect(() => void window.ctrl.refreshGateway(), [])
  const none = gateway.keys.length === 0
  return (
    <>
      <div className="settings-card">
        <div className="setting">
          <div>
            <div className="setting-title">Use AI Gateway for every session</div>
            <div className="setting-desc">
              Sessions send their model requests through{" "}
              <a href="https://vercel.com/ai-gateway" onClick={(e) => (e.preventDefault(), open(e.currentTarget.href))}>
                Vercel AI Gateway
              </a>{" "}
              with the active key, whichever harness runs them. Off: each harness uses its own login.
            </div>
          </div>
          <Toggle on={gateway.enabled && !none} disabled={none} onChange={(on) => void window.ctrl.setGatewayEnabled(on)} />
        </div>
        {gateway.enabled && !none && (
          <div className="setting setting-indent">
            <div style={{ minWidth: 0 }}>
              <div className="tool-harnesses">
                {HARNESSES.map((h) => (
                  <span key={h.id} className="tool-harness" title={harnessProblem(gateway.harnesses[h.id]) ?? undefined}>
                    <span className={`mcp-dot ${DOTS[gateway.harnesses[h.id].state]}`} />
                    <span>{h.name}</span>
                  </span>
                ))}
              </div>
              {HARNESSES.map((h) => {
                const problem = harnessProblem(gateway.harnesses[h.id])
                return (
                  problem && (
                    <div key={h.id} className={`setting-desc adapter-status ${DOTS[gateway.harnesses[h.id].state]}`}>
                      {h.name}: {problem}
                    </div>
                  )
                )
              })}
            </div>
          </div>
        )}
      </div>

      <h3 className="settings-subhead">Keys</h3>
      <div className="settings-card">
        {gateway.storage && (
          <div className="setting">
            <div className="setting-desc mcp-error">{gateway.storage}</div>
          </div>
        )}
        {gateway.keys.map((k) => (
          <KeyRow key={k.id} k={k} active={k.id === gateway.active} />
        ))}
        {adding ? (
          <KeyEditor count={gateway.keys.length} onDone={() => setAdding(false)} />
        ) : (
          <div className="setting">
            <div>
              <div className="setting-title">{none ? "No keys yet" : "Another key"}</div>
              <div className="setting-desc">
                {none
                  ? "Paste an AI Gateway API key. Keep a few (work, personal) and switch between them here."
                  : "Switching keys applies to every session's next request."}
              </div>
            </div>
            <button className="btn" onClick={() => setAdding(true)}>
              <Icon name="plus" />
              Add key
            </button>
          </div>
        )}
      </div>
    </>
  )
}
