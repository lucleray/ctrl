import { useCallback, useEffect, useRef, useState } from "react"
import { shortcutLabel } from "../shared/shortcuts"
import { DEFAULT_SOUND_CHOICES, FONT_SIZE, HARNESSES, harnessOf, type AppState } from "../shared/types"
import { ArchivedBanner } from "./ArchivedBanner"
import { ChatHome, ChatView, type ChatHandle } from "./ChatView"
import { forgetDraft, localDrafts } from "./drafts"
import { EMPTY_HISTORY, samePage, step, visit, type History, type Page } from "./history"
import { jumpTargets, useJumpHints } from "./jump"
import { Onboarding } from "./Onboarding"
import { Palette } from "./Palette"
import { ReferenceDrop } from "./ReferenceDrop"
import { ResourcesPanel } from "./ResourcesPanel"
import { FIRST_SETTINGS_SECTION, Settings, settingsSection } from "./Settings"
import { Sidebar } from "./Sidebar"
import { SpaceSettings } from "./SpaceSettings"
import { Toasts } from "./Toast"
import { useTypeToFocus } from "./type-to-focus"

const EMPTY: AppState = {
  version: "",
  checks: { opencode: { state: "checking" }, fx: { state: "checking" } },
  services: {},
  cli: { state: "missing", link: "", target: "" },
  cliSkill: { state: "missing" },
  update: { state: "idle" },
  ui: {
    recentsCollapsed: false,
    archivedCollapsed: true,
    sidebarWidth: 280,
    resourcesOpen: true,
    resourcesWidth: 300,
  },
  settings: { appearance: "system", sounds: true, soundsWhenFocused: false, soundChoices: DEFAULT_SOUND_CHOICES, fontSize: FONT_SIZE.default, defaultHarness: "opencode", defaultDirectory: null, defaultSpace: null, defaultModels: {}, defaultModelEnabled: false, favoriteModels: [], ctrlInstructions: true, shortcuts: {}, adapterModes: {}, companion: false, remoteControl: false, keepAwake: false, worktreeRoot: null, worktreePoolAuto: true, worktreeCleanup: true, worktreeUpdateRepos: false },
  dark: false,
  spaces: [],
  assignments: {},
  createdByAgent: {},
  parents: {},
  muted: {},
  drafts: {},
  archived: {},
  archivedResources: {},
  sessions: [],
  currentSessionID: null,
  home: false,
  tools: [],
  skills: null,
  toolsSetUp: true,
  worktrees: { root: "", repos: [], jobs: { pool: { at: null, summary: null }, cleanup: { at: null, summary: null }, update: { at: null, summary: null } } },
  adapters: [],
  gateway: { enabled: false, active: null, keys: [], keysInOpencode: [], models: { refreshedAt: null, refreshing: false, error: null, counts: {} }, storage: null, harnesses: { opencode: { state: "off" }, fx: { state: "off" } } },
  remote: { state: "off" },
}

export function App() {
  const [state, setState] = useState<AppState>(EMPTY)
  const [palette, setPalette] = useState(false)
  const [paletteQuery, setPaletteQuery] = useState("")
  const [settings, setSettings] = useState(false)
  const [spaceSettingsID, setSpaceSettingsID] = useState<string | null>(null)
  const [section, setSection] = useState<string>(FIRST_SETTINGS_SECTION)
  // A prompt for ChatHome's composer (a fix-it prompt); `n` gives each one a fresh composer.
  const [draft, setDraft] = useState<{ text: string; n: number; home?: boolean; target?: string } | null>(null)
  const editingSpace = state.spaces.find((s) => s.id === spaceSettingsID)
  // Hints stay up while ⌘ is held, so you can hop ⌘1 → ⌘3 → ⌘2 in one go.
  const { hints, cancel: cancelHints } = useJumpHints((n) => {
    const id = jumpTargets()[n - 1]
    if (id) open(id)
  })
  const chat = useRef<ChatHandle>(null)
  const focusMain = useCallback((key?: KeyboardEvent) => chat.current?.focus(key), [])
  // Any harness is enough: without opencode, ctrl runs fx sessions only (and the other way round).
  const ready = HARNESSES.some((h) => state.checks[h.id].state === "ok")
  const chatID = state.currentSessionID
  const chatSession = chatID ? state.sessions.find((s) => s.id === chatID) : undefined
  // Read-only (ChatView) until it's unarchived.
  const archivedOnScreen = chatID && state.archived[chatID] ? chatID : null
  // No session on screen (e.g. after archiving): a centered composer that starts an opencode one.
  const chatHome = state.home && state.checks.opencode.state === "ok"
  const checked = HARNESSES.every((h) => state.checks[h.id].state !== "checking")
  // First launch, or nothing usable installed. Drawn over the panes, which keep running underneath.
  const onboarding = checked && (!state.ui.onboarded || !ready)
  const stateRef = useRef(state)
  stateRef.current = state

  // Back/forward over the last pages on screen: sessions, settings, a space's settings.
  const page: Page | null = settings
    ? { kind: "settings", id: section }
    : editingSpace
      ? { kind: "space", id: editingSpace.id }
      : chatID
        ? { kind: "session", id: chatID }
        : null
  const pageKey = page ? `${page.kind}:${page.id}` : ""
  const history = useRef<History>(EMPTY_HISTORY)
  // Where back/forward is headed: what shows up on the way there (opening a session is async) isn't a visit.
  const going = useRef<{ page: Page; until: number } | null>(null)
  const [nav, setNav] = useState({ back: false, forward: false })
  const usable = useCallback((p: Page) => p.kind !== "space" || stateRef.current.spaces.some((s) => s.id === p.id), [])
  const syncNav = useCallback(() => {
    setNav({ back: !!step(history.current, -1, usable), forward: !!step(history.current, 1, usable) })
  }, [usable])
  useEffect(() => {
    if (!page) return
    const target = going.current
    if (target && Date.now() < target.until && !samePage(page, target.page)) return
    going.current = null
    history.current = visit(history.current, page)
    syncNav()
  }, [pageKey])
  // A space deleted from under its page: the buttons stop counting it.
  useEffect(syncNav, [state.spaces, syncNav])

  const go = useCallback(
    (dir: -1 | 1) => {
      const next = step(history.current, dir, usable)
      if (!next) return
      history.current = next
      const target = next.pages[next.index]
      going.current = { page: target, until: Date.now() + 2000 }
      setPalette(false)
      setSettings(target.kind === "settings")
      if (target.kind === "settings") setSection(target.id)
      setSpaceSettingsID(target.kind === "space" ? target.id : null)
      if (target.kind === "session") {
        void window.ctrl.openSession(target.id)
        focusMain()
      }
      syncNav()
    },
    [usable, syncNav],
  )
  const goRef = useRef(go)
  goRef.current = go

  // The mouse's back and forward buttons.
  useEffect(() => {
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      goRef.current(e.button === 3 ? -1 : 1)
    }
    window.addEventListener("mouseup", onMouse)
    return () => window.removeEventListener("mouseup", onMouse)
  }, [])

  useEffect(() => {
    void window.ctrl.getState().then(setState)
    return window.ctrl.onState(setState)
  }, [])

  // Text size reaches the chat views as a scale.
  useEffect(
    () => document.documentElement.style.setProperty("--text-zoom", String(state.settings.fontSize / FONT_SIZE.default)),
    [state.settings.fontSize],
  )

  const open = useCallback((id: string) => {
    setSettings(false)
    setSpaceSettingsID(null)
    void window.ctrl.openSession(id)
    focusMain()
  }, [])

  const create = useCallback(async (spaceID: string | null) => {
    setSettings(false)
    setSpaceSettingsID(null)
    await window.ctrl.newSession(spaceID)
    focusMain()
  }, [])

  const fixTool = useCallback((id: string) => {
    // Commands, pages and adding servers run in the background: only a fix-it prompt needs the new-session screen.
    void window.ctrl.fixTool(id).then((prefilled) => {
      if (!prefilled) return
      setPalette(false)
      setSettings(false)
      setSpaceSettingsID(null)
      focusMain()
    })
  }, [])

  const revealSpace = useCallback(async (spaceID: string) => {
    if (stateRef.current.spaces.find((s) => s.id === spaceID)?.collapsed) await window.ctrl.toggleSpace(spaceID)
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-space-id="${spaceID}"]`)
      if (!el) return
      el.scrollIntoView({ block: "nearest", behavior: "smooth" })
      el.classList.remove("flash")
      void el.offsetWidth
      el.classList.add("flash")
    })
  }, [])

  const closeSettings = useCallback(() => {
    setSettings(false)
    focusMain()
  }, [])

  const closeSpaceSettings = useCallback(() => {
    setSpaceSettingsID(null)
    focusMain()
  }, [])

  useEffect(
    () =>
      window.ctrl.onSpaceSettings((id) => {
        setSettings(false)
        setSpaceSettingsID(id)
      }),
    [],
  )

  // The CLI (`ctrl ui settings`, `ctrl ui palette`) drives these too.
  useEffect(
    () =>
      window.ctrl.onUiSettings((open) => {
        setPalette(false)
        setSpaceSettingsID(null)
        const id = typeof open === "string" && settingsSection(open)
        if (id) setSection(id)
        setSettings(!!open)
      }),
    [],
  )
  // Archiving drops a session's draft in main: this run's copy goes too (undo brings main's back).
  useEffect(() => {
    for (const id of localDrafts()) if (state.archived[id]) forgetDraft(id)
  }, [state.archived])
  useEffect(
    () => window.ctrl.onChatDraft((text, target) => setDraft((d) => ({ text, n: (d?.n ?? 0) + 1, home: target === "home", target }))),
    [],
  )
  // A draft for a session's chat (an fx chat session just created with text, `ctrl session send --no-submit`): into
  // its composer once it's up. A home draft waits for ChatHome instead: the session it replaces is still on screen for a moment.
  useEffect(() => {
    if (!draft?.text || draft.home || draft.target !== chatID || !chat.current) return
    chat.current.paste(draft.text)
    setDraft((d) => (d ? { ...d, text: "" } : d))
  }, [draft, chatID])
  useEffect(
    () =>
      window.ctrl.onUiPalette((query) => {
        setSettings(false)
        setSpaceSettingsID(null)
        setPaletteQuery(query)
        setPalette(true)
      }),
    [],
  )

  const closePalette = useCallback(() => {
    setPaletteQuery("")
    setPalette(false)
    focusMain()
  }, [])

  useEffect(
    () =>
      window.ctrl.onShortcut((name) => {
        cancelHints()
        if (name === "palette") setPalette((p) => !p)
        if (name === "back") goRef.current(-1)
        if (name === "forward") goRef.current(1)
        if (name === "settings") {
          setPalette(false)
          setSpaceSettingsID(null)
          setSettings((v) => !v)
        }
        if (name === "new-chat") {
          setPalette(false)
          void create(null)
        }
        // Main creates the session; just get out of the way.
        if (name === "new-session-here" || name === "companion-new-session") {
          setPalette(false)
          setSettings(false)
          setSpaceSettingsID(null)
          focusMain()
        }
      }),
    [create, cancelHints],
  )

  // Typing anywhere goes to the chat composer, as long as nothing is drawn over it.
  useTypeToFocus((!!chatID || chatHome) && !palette && !settings && !editingSpace && ready && !onboarding, focusMain)

  const showResources = state.ui.resourcesOpen && !settings && !editingSpace && ready && !onboarding

  return (
    <div className="app">
      <Sidebar
        state={state}
        hints={hints}
        onOpen={open}
        onNew={create}
        onSearch={() => setPalette(true)}
        nav={nav}
        onBack={() => go(-1)}
        onForward={() => go(1)}
        onSettings={() => {
          setSpaceSettingsID(null)
          setSettings((v) => !v)
        }}
        onToggleResources={() => void window.ctrl.setUi({ resourcesOpen: !state.ui.resourcesOpen })}
        footer={
          <Toasts
            onView={open}
            onAction={() => focusMain()}
            undoLabel={shortcutLabel("undo", state.settings.shortcuts)}
          />
        }
      />
      <main className="main">
        <div className="main-drag" />
        {ready && (
          <>
            {!chatID && !chatHome && <EmptyState />}
            {chatID && (
              <ChatView
                ref={chat}
                sessionID={chatID}
                session={chatSession}
                archived={!!state.archived[chatID]}
                draft={state.drafts[chatID]}
                mentions={{ state }}
              />
            )}
            {chatHome && (
              <ChatHome
                key={draft?.n ?? 0}
                ref={chat}
                draft={draft?.home ? draft.text : undefined}
                onDraftUsed={() => setDraft((d) => (d ? { ...d, text: "" } : d))}
                mentions={{ state }}
              />
            )}
            {archivedOnScreen && !onboarding && (
              <ArchivedBanner
                onUnarchive={() => {
                  void window.ctrl.setArchived(archivedOnScreen, false)
                  focusMain()
                }}
              />
            )}
            {(chatHome || (chatID && !chatSession?.readOnly)) && !archivedOnScreen && (
              <ReferenceDrop
                sessions={state.sessions}
                currentSessionID={state.currentSessionID}
                target={chatID ? harnessOf(chatID) : HARNESSES[0].id}
                onReference={(text, kind) => {
                  chat.current?.paste(`${text} `)
                  if (kind === "session") void window.ctrl.sessionReferenced()
                }}
              />
            )}
          </>
        )}
        {onboarding && (
          <Onboarding
            checks={state.checks}
            defaultHarness={state.settings.defaultHarness}
            onDone={(defaultHarness) => {
              void window.ctrl.setSettings({ defaultHarness })
              void window.ctrl.setUi({ onboarded: true })
              focusMain()
            }}
          />
        )}
        {settings && <Settings state={state} section={section} onSection={setSection} onClose={closeSettings} onFixTool={fixTool} />}
        {editingSpace && (
          <SpaceSettings
            key={editingSpace.id}
            space={editingSpace}
            settings={state.settings}
            checks={state.checks}
            onClose={closeSpaceSettings}
          />
        )}
      </main>
      {/* A column next to main, like the sidebar on the other side: the session narrows. */}
      {showResources && (
        <ResourcesPanel
          state={state}
          onClose={() => {
            void window.ctrl.setUi({ resourcesOpen: false })
            focusMain()
          }}
        />
      )}
      {palette && (
        <Palette
          key={paletteQuery}
          state={state}
          initialQuery={paletteQuery}
          onClose={closePalette}
          onOpen={open}
          onNew={create}
          onRevealSpace={revealSpace}
        />
      )}
    </div>
  )
}

function EmptyState() {
  return (
    <div className="main-empty">
      <div className="main-empty-logo">ctrl</div>
      <div>Pick a session, or start a new one with ⌘N</div>
    </div>
  )
}
