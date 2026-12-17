import { useEffect, useState } from "react"
import { HARNESSES, type Harness, type HarnessCheck } from "../shared/types"
import { Icon } from "./icons"
import { ToolScan } from "./ToolScan"
import logo from "../../build/icon.png"

type Card = {
  id: Harness
  name: string
  blurb: string
  site: { label: string; url: string }
  ok: boolean
  status: string
  /** Shell command that installs (or upgrades) it, when it isn't usable */
  command?: string
}

/** One card per harness, the featured ones first. */
function cards(checks: Record<Harness, HarnessCheck>): Card[] {
  return [...HARNESSES]
    .sort((a, b) => Number(!!b.featured) - Number(!!a.featured))
    .map((h) => {
      const check = checks[h.id]
      return {
        id: h.id,
        name: h.name,
        blurb: h.blurb,
        site: h.site,
        ok: check.state === "ok",
        status:
          check.state === "ok"
            ? `v${check.version}`
            : check.state === "outdated"
              ? `v${check.version}, needs ${check.min}`
              : "Not installed",
        command:
          check.state === "ok" ? undefined : check.state === "outdated" && h.upgrade ? h.upgrade(check.version) : h.install,
      }
    })
}

/**
 * First-launch screen over the session area: which harnesses are installed, the one new sessions
 * start with, and how to install them. Also shown whenever neither is usable. Checks again when you
 * come back to the window, so installing in a terminal is enough.
 */
export function Onboarding({
  checks,
  defaultHarness,
  onDone,
}: {
  checks: Record<Harness, HarnessCheck>
  defaultHarness: Harness
  onDone(harness: Harness): void
}) {
  const list = cards(checks)
  const installed = list.filter((c) => c.ok)
  const [picked, setPicked] = useState<Harness>(defaultHarness)
  const [busy, setBusy] = useState(false)
  /** Second step: what ctrl found to watch (MCP servers, CLI logins) */
  const [tools, setTools] = useState(false)
  const choice = installed.length === 1 ? installed[0].id : picked
  const choiceName = list.find((c) => c.id === choice)!.name

  const recheck = () => {
    setBusy(true)
    void window.ctrl.recheckHarnesses().finally(() => setBusy(false))
  }

  useEffect(() => {
    window.addEventListener("focus", recheck)
    return () => window.removeEventListener("focus", recheck)
  }, [])

  const intro =
    installed.length === 0
      ? `The workflow app for your coding agents. Install ${list.map((c) => c.name).join(", ")} or ${list.length > 2 ? "several" : "both"} to get started.`
      : installed.length === 1
        ? `The workflow app for your coding agents. ${installed[0].name} is installed, so you're all set.`
        : `The workflow app for your coding agents. ${installed.length > 2 ? "Several" : "Both"} agents are installed: pick the one new sessions start with.`
  const note =
    installed.length === 0
      ? "Run a command in a terminal. ctrl notices as soon as you come back."
      : installed.length === 1
        ? "You can add the other one any time. Both kinds of session live side by side."
        : "You can change it any time in Settings, or per space."

  if (tools)
    return (
      <div className="onboarding">
        <div className="onboarding-card">
          <img className="onboarding-logo" src={logo} alt="" draggable={false} />
          <h1>Your tools</h1>
          <p className="onboarding-intro">
            ctrl keeps one list of your MCP servers and CLI logins, tells you when one needs you, and checks each
            agent you use has them set up.
          </p>
          <div className="onboarding-tools">
            <ToolScan cta="Watch" onDone={() => onDone(choice)} />
          </div>
          <p className="onboarding-note">
            Change it any time in Settings → Tools.{" "}
            <a href="#" onClick={(e) => (e.preventDefault(), onDone(choice))}>
              Skip for now
            </a>
          </p>
        </div>
      </div>
    )

  return (
    <div className="onboarding">
      <div className="onboarding-card">
        <img className="onboarding-logo" src={logo} alt="" draggable={false} />
        <h1>Welcome to ctrl</h1>
        <p className="onboarding-intro">{intro}</p>
        <div className="harness-cards">
          {list.map((c) => {
            const selectable = installed.length > 1
            const selected = c.ok && c.id === choice
            return (
              <div
                key={c.id}
                className={`harness-card ${c.ok ? "ok" : "missing"} ${selected ? "selected" : ""} ${selectable ? "selectable" : ""}`}
                role={selectable ? "radio" : undefined}
                aria-checked={selectable ? selected : undefined}
                tabIndex={selectable ? 0 : undefined}
                onClick={() => selectable && setPicked(c.id)}
                onKeyDown={(e) => selectable && (e.key === " " || e.key === "Enter") && setPicked(c.id)}
              >
                <div className="harness-card-head">
                  <span className="harness-card-name">{c.name}</span>
                  <span className={`harness-card-status ${c.ok ? "ok" : ""}`}>{c.status}</span>
                  <a
                    className="harness-card-link"
                    href={c.site.url}
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      void window.ctrl.openExternal(c.site.url)
                    }}
                  >
                    {c.site.label} ↗
                  </a>
                  {c.ok && <span className={`harness-card-mark ${selected ? "on" : ""}`}>{selected && <Icon name="check" />}</span>}
                </div>
                <div className="harness-card-blurb">{c.blurb}</div>
                {c.command && <Command command={c.command} />}
              </div>
            )
          })}
        </div>
        {installed.length === 0 ? (
          <button className="btn primary onboarding-cta" disabled={busy} onClick={recheck}>
            {busy ? "Checking…" : "Check again"}
          </button>
        ) : (
          <button className="btn primary onboarding-cta" onClick={() => setTools(true)}>
            Start with {choiceName}
          </button>
        )}
        <p className="onboarding-note">{note}</p>
      </div>
    </div>
  )
}

function Command({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="harness-command" onClick={(e) => e.stopPropagation()}>
      <code>{command}</code>
      <button
        className="icon-btn"
        title="Copy"
        onClick={() =>
          void navigator.clipboard.writeText(command).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        <Icon name={copied ? "check" : "copy"} />
      </button>
    </div>
  )
}
