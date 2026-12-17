import { ChatSample } from "./ChatView"

/** Settings → Appearance's live preview: a made-up session drawn with the current settings (dark mode, text size). */
export function AppearancePreview() {
  return (
    <div className="appearance-preview">
      <ChatSample />
    </div>
  )
}
