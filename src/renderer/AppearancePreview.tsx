import type { SessionView } from "../shared/types"
import { ChatSample } from "./ChatView"

/** A tiny sketch of each Chat UI option, for its button in Settings → Appearance. */
export function ViewThumb({ view }: { view: SessionView }) {
  if (view === "terminal")
    return (
      <div className="view-thumb terminal" aria-hidden>
        <i className="prompt" />
        <i className="ok" />
        <i className="ok short" />
        <i />
        <i className="short" />
        <b />
      </div>
    )
  return (
    <div className="view-thumb chat" aria-hidden>
      <i className="bubble" />
      <i />
      <i className="short" />
      <b />
    </div>
  )
}

/**
 * Settings → Appearance's live preview: a made-up session drawn with the current settings (dark mode, chat UI,
 * text size), the chat one with the real chat components.
 */
export function AppearancePreview({ view, dark, fontSize }: { view: SessionView; dark: boolean; fontSize: number }) {
  return (
    <div className={`appearance-preview ${view}${dark ? " dark" : ""}`}>
      {view === "chat" ? (
        <ChatSample />
      ) : (
        <div className="term-sample" style={{ fontSize }} aria-hidden>
          <div className="term-log">
            <div className="term-user">
              <span className="term-accent">&gt;</span> Why do the tests fail on CI but pass on my machine?
            </div>
            <div>
              <span className="term-ok">✓</span> bash <span className="term-dim">npm test</span>
            </div>
            <div>
              <span className="term-ok">✓</span> read <span className="term-dim">.github/workflows/ci.yml</span>
            </div>
            <div className="term-reply">
              CI runs Node 20, your machine runs Node 22. I pinned it in .nvmrc and the tests pass on both.
            </div>
          </div>
          <div className="term-input">
            <span className="term-accent">&gt;</span> <span className="term-cursor" />
          </div>
        </div>
      )}
    </div>
  )
}
