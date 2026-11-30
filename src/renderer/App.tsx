import { useCallback, useEffect, useRef, useState } from "react"
import { shortcutLabel } from "../shared/shortcuts"
import { DEFAULT_SOUND_CHOICES, FONT_SIZE, harnessOf, type AppState } from "../shared/types"
import { ArchivedBanner } from "./ArchivedBanner"
import { ChatHome, ChatView, type ChatHandle } from "./ChatView"
import { Board, loadFilter, onlySpace, saveFilter, type BoardFilter } from "./Board"
import { forgetDraft, localDrafts } from "./drafts"
import { jumpTargets, useJumpHints } from "./jump"
import { Onboarding } from "./Onboarding"
import { Palette } from "./Palette"
import { ReferenceDrop } from "./ReferenceDrop"
import { ResourcesPanel } from "./ResourcesPanel"
import { openSettingsSection, Settings } from "./Settings"
import { Sidebar } from "./Sidebar"
import { SpaceSettings } from "./SpaceSettings"
import { TerminalStack, type TerminalHandle } from "./TerminalStack"
import { Toasts } from "./Toast"
import { useTypeToFocus } from "./type-to-focus"

const EMPTY: AppState = {
  version: "",
  opencode: { state: "checking" },
  opencodeServer: { state: "checking" },
  fx: { state: "checking" },
  skill: { state: "missing" },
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
  settings: { appearance: "system", dockBadge: true, notifications: true, sounds: true, soundsWhenFocused: false, soundChoices: DEFAULT_SOUND_CHOICES, fontSize: FONT_SIZE.default, defaultHarness: "opencode", defaultDirectory: null, defaultSpace: null, defaultModel: null, defaultFxModel: null, defaultModelEnabled: false, favoriteModels: [], ctrlInstructions: true, shortcuts: {}, adapterModes: {}, companion: false, remoteControl: false, sessionView: "terminal", worktreeRoot: null, worktreePoolAuto: true, worktreeCleanup: true, worktreeUpdateRepos: false },
  dark: false,
  spaces: [],
  assignments: {},
  createdByAgent: {},
  parents: {},
  drafts: {},
  archived: {},
  archivedResources: {},
  sessions: [],
  currentSessionID: null,
  bridgeConnected: false,
  terms: [],
  activeTermID: null,
  tools: [],
  skills: null,
  toolsSetUp: true,
  worktrees: { root: "", repos: [], jobs: { pool: { at: null, summary: null }, cleanup: { at: null, summary: null }, update: { at: null, summary: null } } },
  adapters: [],
  gateway: { enabled: false, active: null, keys: [], keysInOpencode: [], storage: null, harnesses: { opencode: { state: "off" }, fx: { state: "off" } } },
  remote: { state: "off" },
}

export function App() {
  const [state, setState] = useState<AppState>(EMPTY)
  const [palette, setPalette] = useState(false)
  const [paletteQuery, setPaletteQuery] = useState("")
  const [settings, setSettings] = useState(false)
  const [spaceSettingsID, setSpaceSettingsID] = useState<string | null>(null)
  const [board, setBoard] = useState(false)
  // A prompt for ChatHome's composer (a fix-it prompt); `n` gives each one a fresh composer.
  const [draft, setDraft] = useState<{ text: string; n: number; home?: boolean } | null>(null)
  // Spaces the board shows, empty = everything. Kept while ctrl runs, so reopening keeps the filter.
  const [boardFilter, setBoardFilterState] = useState<BoardFilter>(loadFilter)
  const setBoardFilter = useCallback((f: BoardFilter) => {
    setBoardFilterState(f)
    saveFilter(f)
  }, [])
  const editingSpace = state.spaces.find((s) => s.id === spaceSettingsID)
  // Hints stay up while ⌘ is held, so you can hop ⌘1 → ⌘3 → ⌘2 in one go.
  const { hints, cancel: cancelHints } = useJumpHints((n) => {
    const id = jumpTargets()[n - 1]
    if (id) open(id)
  })
  const terminal = useRef<TerminalHandle>(null)
  const chat = useRef<ChatHandle>(null)
  // The chat view while it's on screen, else the terminal.
  const focusMain = useCallback(() => (chat.current ? chat.current.focus() : terminal.current?.focus()), [])
  // Either harness is enough: without opencode, ctrl runs fx sessions only (and the other way round).
  const ready = state.opencode.state === "ok" || state.fx.state === "ok"
  const activeTerm = state.terms.find((t) => t.id === state.activeTermID)
  // Its terminal is read-only (TerminalStack) until it's unarchived.
  const archivedOnScreen = activeTerm?.sessionID && state.archived[activeTerm.sessionID] ? activeTerm.sessionID : null
  // Sessions as chat: opencode sessions show as a chat over the TUI, which keeps running underneath. fx sessions
  // created as a chat have no TUI: their pane is the chat.
  const chatID =
    activeTerm?.view === "chat"
      ? activeTerm.sessionID
      : state.settings.sessionView === "chat" &&
          activeTerm?.harness === "opencode" &&
          state.currentSessionID &&
          harnessOf(state.currentSessionID) === "opencode"
        ? state.currentSessionID
        : null
  // No session on screen (the TUI's new-session screen, e.g. after archiving): a centered composer instead.
  const chatHome =
    state.settings.sessionView === "chat" && activeTerm?.harness === "opencode" && !state.currentSessionID && state.opencode.state === "ok"
  const checked = state.opencode.state !== "checking" && state.fx.state !== "checking"
  // First launch, or nothing usable installed. Drawn over the terminals, which keep running underneath.
  const onboarding = checked && (!state.ui.onboarded || !ready)
  const stateRef = useRef(state)
  stateRef.current = state

  useEffect(() => {
    void window.ctrl.getState().then(setState)
    return window.ctrl.onState(setState)
  }, [])

  // Text size reaches the chat views as a scale, the terminals as their font size (TerminalStack).
  useEffect(
    () => document.documentElement.style.setProperty("--text-zoom", String(state.settings.fontSize / FONT_SIZE.default)),
    [state.settings.fontSize],
  )

  const open = useCallback((id: string) => {
    setSettings(false)
    setSpaceSettingsID(null)
    setBoard(false)
    void window.ctrl.openSession(id)
    focusMain()
  }, [])

  const create = useCallback(async (spaceID: string | null) => {
    setSettings(false)
    setSpaceSettingsID(null)
    setBoard(false)
    await window.ctrl.newSession(spaceID)
    focusMain()
  }, [])

  const fixTool = useCallback((id: string) => {
    // Commands, pages and adding servers run in the background: only a fix-it prompt needs the TUI on screen.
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
        setBoard(false)
        setSpaceSettingsID(id)
      }),
    [],
  )

  useEffect(
    () =>
      window.ctrl.onBoardOpen((id) => {
        setSettings(false)
        setSpaceSettingsID(null)
        setBoardFilter(onlySpace(id))
        setBoard(true)
      }),
    [setBoardFilter],
  )

  const toggleBoard = useCallback(() => {
    setSettings(false)
    setSpaceSettingsID(null)
    setBoard((b) => !b)
  }, [])

  const closeBoard = useCallback(() => {
    setBoard(false)
    focusMain()
  }, [])

  // The CLI (`ctrl ui settings`, `ctrl ui palette`) drives these too.
  useEffect(
    () =>
      window.ctrl.onUiSettings((open) => {
        setPalette(false)
        setSpaceSettingsID(null)
        setBoard(false)
        if (typeof open === "string") openSettingsSection(open)
        setSettings(!!open)
      }),
    [],
  )
  // Archiving drops a session's draft in main: this run's copy goes too (undo brings main's back).
  useEffect(() => {
    for (const id of localDrafts()) if (state.archived[id]) forgetDraft(id)
  }, [state.archived])
  useEffect(
    () => window.ctrl.onChatDraft((text, target) => setDraft((d) => ({ text, n: (d?.n ?? 0) + 1, home: target === "home" }))),
    [],
  )
  // A draft for a session's chat (an fx chat session just created with text): into its composer once it's up.
  // A home draft waits for ChatHome instead: the session it replaces is still on screen for a moment.
  useEffect(() => {
    if (!draft?.text || draft.home || !chatID || !chat.current) return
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
        if (name === "settings") {
          setPalette(false)
          setSpaceSettingsID(null)
          setBoard(false)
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
          setBoard(false)
          focusMain()
        }
      }),
    [create, cancelHints],
  )

  // Typing anywhere goes to the chat composer, as long as nothing is drawn over it.
  useTypeToFocus((!!chatID || chatHome) && !palette && !settings && !editingSpace && !board && ready && !onboarding, focusMain)

  const showResources = state.ui.resourcesOpen && !settings && !editingSpace && !board && ready && !onboarding

  return (
    <div className="app">
      <Sidebar
        state={state}
        hints={hints}
        onOpen={open}
        onNew={create}
        onSearch={() => setPalette(true)}
        onSettings={() => {
          setSpaceSettingsID(null)
          setBoard(false)
          setSettings((v) => !v)
        }}
        boardOpen={!!board}
        onToggleBoard={toggleBoard}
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
            <TerminalStack
              ref={terminal}
              terms={state.terms}
              activeID={state.activeTermID}
              dark={state.dark}
              fontSize={state.settings.fontSize}
              opencodeOpensLinks={state.opencode.state === "ok" && state.opencode.opensLinks}
              archived={state.archived}
              concealed={!!chatID || chatHome}
            />
            {chatID && (
              <ChatView
                ref={chat}
                sessionID={chatID}
                session={state.sessions.find((s) => s.id === chatID)}
                archived={!!state.archived[chatID]}
                draft={state.drafts[chatID]}
              />
            )}
            {chatHome && (
              <ChatHome
                key={draft?.n ?? 0}
                ref={chat}
                draft={draft?.home ? draft.text : undefined}
                onDraftUsed={() => setDraft((d) => (d ? { ...d, text: "" } : d))}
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
            {activeTerm && !archivedOnScreen && (
              <ReferenceDrop
                sessions={state.sessions}
                currentSessionID={state.currentSessionID}
                target={activeTerm.harness}
                onReference={(text, kind) => {
                  if (chat.current) chat.current.paste(`${text} `)
                  else terminal.current?.paste(`${text} `)
                  if (kind === "session") void window.ctrl.sessionReferenced()
                }}
              />
            )}
          </>
        )}
        {onboarding && (
          <Onboarding
            opencode={state.opencode}
            fx={state.fx}
            defaultHarness={state.settings.defaultHarness}
            onDone={(defaultHarness) => {
              void window.ctrl.setSettings({ defaultHarness })
              void window.ctrl.setUi({ onboarded: true })
              focusMain()
            }}
          />
        )}
        {board && !settings && !editingSpace && ready && !onboarding && (
          <Board state={state} filter={boardFilter} onFilter={setBoardFilter} onClose={closeBoard} onOpenSession={open} />
        )}
        {settings && <Settings state={state} onClose={closeSettings} onFixTool={fixTool} />}
        {editingSpace && (
          <SpaceSettings
            key={editingSpace.id}
            space={editingSpace}
            settings={state.settings}
            fx={state.fx}
            onClose={closeSpaceSettings}
          />
        )}
      </main>
      {/* A column next to main, like the sidebar on the other side: the terminal narrows. */}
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
