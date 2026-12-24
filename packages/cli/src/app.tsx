import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Box, measureElement, Text, useApp, useInput, useStdin, type DOMElement, type Key } from 'ink'
import { homedir } from 'node:os'
import { sep } from 'node:path'
import {
  createJsonCronStore,
  DEFAULT_SYNTAX_THEME,
  SYNTAX_THEMES,
  cyclePermissionMode,
  fireDueJobs,
  createSecondAbortGate,
  formatKilledBackgroundNotice,
  parseLoopArg,
  startLoop,
  takeLoopTurn,
  formatLoopStatus,
  shouldAdvanceLoop,
  type LoopState,
  type Message,
  maybePruneSkillsOnIdle,
  runFollowupAfterSubmit,
  type RoundEnd,
  type Funding,
  type PendingAskAnswer,
  type PermissionMode,
  type SessionRecord,
  type StreamEvent,
  type SyntaxTheme,
  type TaskSnapshot,
  type TokenUsage,
  type TodoItem,
  loadTodos,
  nearCompact,
  promptTokens,
} from '@ravenclaw/core'
import { AdDock } from './ad-dock'
import { handleSlashCommand } from './commands'
import { collectUserImages, readClipboardImage } from './image-paste'
import { Composer } from './composer'
import { formatCostNotice } from './cost-format'
import { verificationNotice } from './verification-notice'
import { fireCronJob } from './cron-fire'
import { createLiveEventBatch } from './live-event-batch'
import {
  compactPolicyFromConfig,
  PERMISSION_MODES,
  resumeRuntime,
  type CliRuntime,
} from './engine'
import { formatSkillPruneResult } from './skills-list'
import { dispatchSharedSlash } from './slash/dispatch'
import { agentActivityTitle, type AgentActivity } from './agent-activity'
import { formatTodoLine, TodoPanel } from './todo-panel'
import { parseBangLine, runBangCommand } from './bash-line'
import { appendPrompt, loadPrompts } from './prompt-history'
import { editPrompt, movePromptLine, promptDraft, slashSuggestions } from './prompt-editor'
import { expandMentions } from './mentions'
import {
  beginQueueEdit,
  clearQueue,
  createMessageQueue,
  dequeue,
  enqueue,
  finishQueueEdit,
  formatQueue,
  parseQueueArg,
  removeAt,
} from './message-queue'
import { formatAskUserDialog, parseAskUserAnswer } from './ask-host'
import { formatDiffPanel, loadSessionDiff, parseDiffArg, type GitDiffView } from './diff-cmd'
import { DiffPanel } from './diff-panel'
import type { AskUserInput } from '@ravenclaw/core'
import {
  keyToPermission,
  permissionAskDetails,
  PermissionDialog,
  PERMISSION_KEYS,
  PERMISSION_KEYS_ONCE,
  type PermissionAsk,
} from './permission-dialog'
import { panelPage, PanelViewport, type SessionPanel } from './session-panel'
import { readShellLog, shellLogs } from './shell-logs'
import { openInteractiveTerminal, type OpenTerminal } from './interactive-terminal'
import { TerminalPane, useTerminalPane } from './terminal-pane'
import { StatusLine, shortSessionId } from './status-line'
import { SYNTAX_THEME_LABELS } from './syntax-highlight'
import { useTerminalSize, wrapDisplayText } from './terminal-layout'
import {
  applyStreamEvent,
  rowsFromMessages,
  selectedToolId,
  shouldToggleExpand,
  singleLineLabel,
  toggleExpanded,
  Transcript,
  type TranscriptRow,
} from './transcript'
import { findTranscriptMatches, transcriptPage, TranscriptViewport, type TranscriptPosition } from './transcript-viewport'

export interface AppProps {
  runtime: CliRuntime
  initialMessages?: Message[]
  onRuntimeChanged?: (runtime: CliRuntime) => boolean
  openTerminal?: OpenTerminal
}

type PendingAsk = {
  event: PermissionAsk
  resolve: (value: PendingAskAnswer) => void
  reject: (error: unknown) => void
}

type Picker = { kind: 'resume'; sessions: SessionRecord[] } | { kind: 'mode' | 'theme' }

const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  default: 'Ask when approval is required',
  acceptEdits: 'Auto-approve edits in allowed directories',
  plan: 'Plan with workspace edits blocked',
  dontAsk: 'Run supported file operations without questions',
}

const NO_AGENTS: AgentActivity[] = []
const AGENT_STATUS = { running: 'Running', completed: 'Completed', stopped: 'Stopped', failed: 'Failed' } as const

export function App(props: AppProps) {
  const { exit } = useApp()
  const { stdin, internal_eventEmitter } = useStdin()
  const size = useTerminalSize()
  const screenHeight = size.rows === undefined ? undefined : Math.max(1, size.rows - 1)
  const bounded = screenHeight !== undefined
  const sideWidth = bounded && size.columns >= 96 ? Math.floor(size.columns * 0.42) : 0
  const panelColumns = sideWidth ? sideWidth - 2 : size.columns
  const viewportNode = useRef<DOMElement>(null)
  const [viewportHeight, setViewportHeight] = useState(0)
  const runtimeRef = useRef(props.runtime)
  const activeRef = useRef(true)
  const queueRef = useRef(createMessageQueue())
  const busyRef = useRef(false)
  const lastActivityAtRef = useRef(Date.now())
  const askRef = useRef<PendingAsk | null>(null)
  const [initialHistory] = useState(() => loadPrompts(props.runtime.config.home))
  const historyRef = useRef(initialHistory)
  const historyIndexRef = useRef<number | null>(null)
  const draftBeforeHistory = useRef(promptDraft())
  const loopRef = useRef<LoopState | null>(null)
  const askUserRef = useRef<{
    input: AskUserInput
    resolve: (value: string) => void
    reject: (error: unknown) => void
  } | null>(null)

  const [rows, setRows] = useState<TranscriptRow[]>(() => rowsFromMessages(props.initialMessages ?? []))
  const rowsRef = useRef(rows)
  const [draft, setDraft] = useState(promptDraft)
  const [queueDraft, setQueueDraft] = useState<ReturnType<typeof promptDraft>>()
  const [historySearch, setHistorySearch] = useState<{ query: string; index: number }>()
  const [find, setFind] = useState<{ draft: ReturnType<typeof promptDraft>; index: number }>()
  const [commandIndex, setCommandIndex] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [queuedCount, setQueuedCount] = useState(0)
  const [notice, setNotice] = useState<string | undefined>(props.runtime.status)
  const [mode, setMode] = useState<PermissionMode>(props.runtime.engine.session.permissionMode)
  const [syntaxTheme, setSyntaxTheme] = useState<SyntaxTheme>(props.runtime.config.syntaxTheme ?? DEFAULT_SYNTAX_THEME)
  const [diffOpen, setDiffOpen] = useState(false)
  const [logsOpen, setLogsOpen] = useState(false)
  const [logId, setLogId] = useState<string>()
  const [logTail, setLogTail] = useState<{ id: string; text: string }>()
  const [diffView, setDiffView] = useState<GitDiffView | undefined>()
  const [diffLines, setDiffLines] = useState<string[] | undefined>()
  const [diffSelected, setDiffSelected] = useState(0)
  const diffOpenRef = useRef(false)
  const abortGateRef = useRef(createSecondAbortGate())
  const [usage, setUsage] = useState<TokenUsage>(props.runtime.engine.session.usage)
  const [sessionId, setSessionId] = useState(props.runtime.engine.session.id)
  const [model, setModel] = useState(props.runtime.engine.session.model)
  const [funding, setFunding] = useState<Funding>(props.runtime.engine.session.funding)
  const [ask, setAsk] = useState<PermissionAsk | undefined>(undefined)
  const [permissionOffset, setPermissionOffset] = useState(0)
  const [pendingPicker, setPicker] = useState<Picker>()
  const [pickerIndex, setPickerIndex] = useState(0)
  const [todos, setTodos] = useState<TodoItem[]>(
    () => props.runtime.engine.session.todos ?? loadTodos(props.runtime.cwd),
  )
  const [tasks, setTasks] = useState<TaskSnapshot[]>(() => props.runtime.engine.tasks.list())
  const [agents, setAgents] = useState(() => props.runtime.agentActivity?.list() ?? NO_AGENTS)
  const [agentsOpen, setAgentsOpen] = useState(false)
  const [agentIndex, setAgentIndex] = useState(0)
  const [agentId, setAgentId] = useState<string>()
  const [agentAnchor, setAgentAnchor] = useState<TranscriptPosition>()
  const [agentExpanded, setAgentExpanded] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState<number | undefined>(undefined)
  const [transcriptAnchor, setTranscriptAnchor] = useState<TranscriptPosition>()
  const [panelOffset, setPanelOffset] = useState<{ key: string; line: number }>()
  const [sideFocused, setSideFocused] = useState(false)
  const {
    terminal, visible: terminalVisible, screen: terminalScreen,
    show: showTerminal, close: closeTerminal, hide: hideTerminal,
  } = useTerminalPane(props.openTerminal ?? openInteractiveTerminal)
  const [expandedIds, setExpandedIds] = useState(() => new Set<string>())
  const [lastPromptTokens, setLastPromptTokens] = useState(0)

  useLayoutEffect(() => {
    const node = viewportNode.current
    if (!node) return
    const height = measureElement(node).height
    if (height !== viewportHeight) setViewportHeight(height)
  })

  const followTranscript = useCallback(() => {
    setSelectedIndex(undefined)
    setTranscriptAnchor(undefined)
  }, [])

  const replaceDraft = useCallback((next: ReturnType<typeof promptDraft>) => {
    historyIndexRef.current = null
    setDraft(next)
    setCommandIndex(0)
    setMenuDismissed(false)
  }, [])

  const syncSession = useCallback(() => {
    const session = runtimeRef.current.engine.session
    setMode(session.permissionMode)
    setSyntaxTheme(runtimeRef.current.config.syntaxTheme ?? DEFAULT_SYNTAX_THEME)
    setUsage(session.usage)
    setSessionId(session.id)
    setModel(session.model)
    setFunding(session.funding)
  }, [])

  const syncTasks = useCallback(() => {
    const runtime = runtimeRef.current
    const next = runtime.engine.tasks.list()
    setTasks((current) => sameDisplayedTasks(current, next) ? current : next)
    setAgents(runtime.agentActivity?.list() ?? NO_AGENTS)
  }, [])

  const resetAgentView = useCallback(() => {
    setAgentsOpen(false)
    setAgentIndex(0)
    setAgentId(undefined)
    setAgentAnchor(undefined)
    setAgentExpanded(false)
  }, [])

  const commitRows = useCallback((update: (current: TranscriptRow[]) => TranscriptRow[]) => {
    const current = rowsRef.current
    const next = update(current)
    if (next !== current) {
      rowsRef.current = next
      setRows(next)
    }
    return next
  }, [])

  const [liveEvents] = useState(() => createLiveEventBatch((events) => {
    const boundary = events.at(-1)
    if (boundary?.type === 'usage') {
      const { usage } = boundary
      setLastPromptTokens(promptTokens(usage))
      setUsage((prev) => ({
        input: prev.input + usage.input,
        output: prev.output + usage.output,
        cacheRead: prev.cacheRead + usage.cacheRead,
        cacheWrite: prev.cacheWrite + usage.cacheWrite,
      }))
    }
    const next = commitRows((current) => events.reduce(applyStreamEvent, current))
    if (boundary?.type === 'tool_result') {
      const tool = next.find((row) => row.kind === 'tool' && row.id === boundary.id)
      if (tool?.kind === 'tool' && tool.name === 'TodoWrite') {
        const runtime = runtimeRef.current
        setTodos(runtime.engine.session.todos ?? loadTodos(runtime.cwd))
      }
      syncTasks()
    }
  }))

  useLayoutEffect(() => {
    activeRef.current = true
    return () => {
      activeRef.current = false
      liveEvents.discard()
    }
  }, [liveEvents])

  const applyDiffView = useCallback((select?: number) => {
    const runtime = runtimeRef.current
    const apply = () => {
      if (!activeRef.current || runtimeRef.current !== runtime) return
      const panel = loadSessionDiff(runtime.engine.session, runtime.cwd, runtime.projectTrust)
      setLogsOpen(false)
      hideTerminal()
      diffOpenRef.current = true
      setDiffOpen(true)
      if (panel.kind === 'job') {
        setDiffLines(panel.lines)
        setDiffView(undefined)
        setDiffSelected(0)
        return
      }
      setDiffLines(undefined)
      setDiffView(panel.view)
      if (panel.view.kind === 'files') {
        const max = panel.view.files.length - 1
        setDiffSelected(select === undefined ? 0 : Math.min(max, Math.max(0, select)))
      } else {
        setDiffSelected(0)
      }
    }
    if (runtime.engine.maybeFinishRewindReset) {
      void runtime.engine.maybeFinishRewindReset().then(apply)
      return
    }
    apply()
  }, [hideTerminal])

  const closeDiff = useCallback(() => {
    setSideFocused(false)
    diffOpenRef.current = false
    setDiffOpen(false)
  }, [])

  const refreshDiff = useCallback(() => {
    if (!diffOpenRef.current) return
    const runtime = runtimeRef.current
    const apply = () => {
      if (!activeRef.current || runtimeRef.current !== runtime || !diffOpenRef.current) return
      const panel = loadSessionDiff(runtime.engine.session, runtime.cwd, runtime.projectTrust)
      if (panel.kind === 'job') {
        setDiffLines(panel.lines)
        setDiffView(undefined)
        return
      }
      setDiffLines(undefined)
      setDiffView(panel.view)
      if (panel.view.kind === 'files') {
        const { files } = panel.view
        setDiffSelected((index) => Math.min(index, files.length - 1))
      }
    }
    if (runtime.engine.maybeFinishRewindReset) {
      void runtime.engine.maybeFinishRewindReset().then(apply)
      return
    }
    apply()
  }, [])

  const bindAskQuestions = useCallback(() => {
    runtimeRef.current.askQuestions?.bind(async (input, signal) => {
      return await new Promise<string>((resolve, reject) => {
        const pending = {
          input,
          resolve: (value: string) => {
            cleanup()
            resolve(value)
          },
          reject: (error: unknown) => {
            cleanup()
            reject(error)
          },
        }
        const onAbort = () => {
          pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        const cleanup = () => {
          signal.removeEventListener('abort', onAbort)
          askUserRef.current = null
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        liveEvents.flush()
        askUserRef.current = pending
        setNotice(formatAskUserDialog(input))
      })
    })
  }, [liveEvents])

  const bindAsk = useCallback(() => {
    runtimeRef.current.ask.bind(async (event, signal) => {
      return await new Promise<PendingAskAnswer>((resolve, reject) => {
        const pending: PendingAsk = {
          event,
          resolve: (value) => {
            cleanup()
            resolve(value)
          },
          reject: (error) => {
            cleanup()
            reject(error)
          },
        }
        const onAbort = () => {
          pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        const cleanup = () => {
          signal.removeEventListener('abort', onAbort)
          askRef.current = null
          setAsk(undefined)
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        liveEvents.flush()
        askRef.current = pending
        setPermissionOffset(0)
        setAsk(event)
      })
    })
    bindAskQuestions()
  }, [bindAskQuestions, liveEvents])

  const replayPending = useCallback(async () => {
    const runtime = runtimeRef.current
    const message = await replayPendingAsksTo(
      () => runtime.engine.replayPendingAsks(),
      (event) => {
        if (activeRef.current && runtime === runtimeRef.current) liveEvents.push(event)
      },
    )
    if (activeRef.current && runtime === runtimeRef.current) {
      liveEvents.flush()
      if (message !== undefined) setNotice(message)
    }
  }, [liveEvents])

  // Cancels (Esc, /stop, a /clear that was not refused) and an in-flight resume stop a pending follow-up.
  const cancelsRef = useRef(0)
  const clearingRef = useRef<Promise<void>>(undefined)
  const resumingRef = useRef(false)

  const takeQueued = useCallback(() => {
    const next = dequeue(queueRef.current)
    setQueuedCount(queueRef.current.items.length)
    return next
  }, [])

  useEffect(() => {
    bindAsk()
    void replayPending()
  }, [bindAsk, replayPending])

  const runTurn = useCallback(
    async (text: string) => {
      if (!activeRef.current) return
      if (busyRef.current) {
        setQueuedCount(enqueue(queueRef.current, text))
        return
      }
      const runtime = runtimeRef.current
      const { engine } = runtime
      const ownsView = () => activeRef.current && runtimeRef.current === runtime
      engine.bindDrainQueued(() => ownsView() ? takeQueued() : undefined)
      busyRef.current = true
      setBusy(true)
      setNotice(undefined)
      let advanceLoop = false
      let refused = false
      try {
        const prompt = expandMentions(text, runtime.cwd).text
        appendPrompt(text, runtime.config.home)
        historyRef.current = loadPrompts(runtime.config.home)
        liveEvents.flush()
        commitRows((prev) => [...prev, { kind: 'user', text }])
        const payload = collectUserImages(
          prompt,
          runtime.cwd,
          readClipboardImage,
        )
        const queued =
          typeof payload === 'string'
            ? { text: payload, turnPolicy: 'queue' as const }
            : { ...payload, turnPolicy: 'queue' as const }
        const beforeLastEnd = engine.session.lastEnd
        const cancels = cancelsRef.current
        const gen = engine.submitMessage(queued)
        const showEnd = (end: RoundEnd) => {
          if (ownsView()) {
            liveEvents.flush()
            const message = verificationNotice(end.reason)
            if (message) commitRows((prev) => [...prev, { kind: 'error', message }])
          }
          advanceLoop = shouldAdvanceLoop(end.reason)
          refused = end.reason === 'rewind_pending'
        }
        while (true) {
          const next = await gen.next()
          if (next.done) {
            showEnd(next.value)
            if (
              typeof engine.getFollowup === 'function' &&
              typeof engine.clearFollowup === 'function' &&
              typeof engine.liveTurnId === 'function'
            ) {
              await runFollowupAfterSubmit({
                engine,
                store: runtime.store,
                sessionId: engine.session.id,
                beforeLastEnd,
                shouldRun: async () => {
                  await clearingRef.current
                  if (!ownsView() || resumingRef.current) return 'detached'
                  return cancelsRef.current === cancels ? 'run' : 'cancelled'
                },
                onStart: (followup) => {
                  if (!ownsView()) return
                  liveEvents.flush()
                  commitRows((prev) => [...prev, { kind: 'user', text: followup }])
                },
                onEvent: (event) => {
                  if (ownsView()) liveEvents.push(event)
                },
                onEnd: showEnd,
              })
            }
            break
          }
          if (ownsView()) liveEvents.push(next.value)
        }
      } catch (error) {
        if (ownsView()) {
          liveEvents.flush()
          const message = error instanceof Error ? error.message : String(error)
          commitRows((prev) => [...prev, { kind: 'error', message }])
          loopRef.current = null
        }
      } finally {
        busyRef.current = false
        if (activeRef.current) setBusy(false)
        if (ownsView()) {
          liveEvents.flush()
          syncSession()
          refreshDiff()
          const leftover = refused ? [] : engine.drainSteering()
          if (refused) {
            // Anything started now would be refused too, so the queue and mail wait.
            loopRef.current = null
            if (text !== '[mailbox]') setDraft((draft) => (draft.text === '' ? promptDraft(text) : draft))
          } else if (leftover.length > 0) void runTurn(leftover.join('\n'))
          else {
            const queued = takeQueued()
            if (queued !== undefined) void runTurn(queued)
            else if (queueRef.current.items.length === 0 && advanceLoop) {
              const looped = takeLoopTurn(loopRef.current)
              loopRef.current = looped.next
              if (looped.prompt !== undefined) void runTurn(looped.prompt)
            } else if (queueRef.current.items.length === 0) {
              loopRef.current = null
              void runtime.store.peekAgentMail(engine.session.id).then((mail) => {
                if (ownsView() && mail.length > 0) void runTurn('[mailbox]')
              })
            }
          }
        }
      }
    },
    [commitRows, liveEvents, refreshDiff, syncSession, takeQueued],
  )

  const applyResume = useCallback(
    async (id: string) => {
      resumingRef.current = true
      try {
        const next = await resumeRuntime(runtimeRef.current, id)
        if (!activeRef.current || props.onRuntimeChanged?.(next) === false) {
          await next.engine.close()
          return
        }
        liveEvents.discard()
        closeTerminal()
        closeDiff()
        runtimeRef.current = next
        resumingRef.current = false
        bindAsk()
        const { messages } = await next.store.loadSession(id)
        if (!activeRef.current || runtimeRef.current !== next) return
        setFind(undefined)
        setLogId(undefined)
        setLogTail(undefined)
        commitRows(() => rowsFromMessages(messages))
        setTodos(next.engine.session.todos ?? loadTodos(next.cwd))
        syncTasks()
        resetAgentView()
        followTranscript()
        setExpandedIds(new Set())
        setLastPromptTokens(0)
        syncSession()
        setNotice([`resumed ${shortSessionId(id)}`, next.status].filter(Boolean).join('\n'))
        await replayPending()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setNotice(message)
      } finally {
        resumingRef.current = false
      }
    },
    [bindAsk, closeDiff, closeTerminal, commitRows, followTranscript, liveEvents, replayPending, resetAgentView, syncSession, syncTasks, props.onRuntimeChanged],
  )

  const submitLine = useCallback(
    (line: string) => {
      const parsed = handleSlashCommand(line)
      if (askUserRef.current && !(parsed.type !== 'prompt' && parsed.name === 'mode')) {
        const pending = askUserRef.current
        const answer = parseAskUserAnswer(pending.input, line)
        pending.resolve(answer)
        setNotice(answer)
        return
      }
      if (parsed.type === 'prompt') {
        if (parsed.text === '') {
          if (!readClipboardImage()) return
          followTranscript()
          void runTurn('')
          return
        }
        followTranscript()
        const bang = parseBangLine(parsed.text)
        if (bang.kind === 'bash') {
          const result = runBangCommand(bang.command, runtimeRef.current.cwd)
          liveEvents.flush()
          commitRows((prev) => [
            ...prev,
            { kind: 'user', text: parsed.text },
            { kind: 'status', message: result.text || `exit ${result.code}` },
          ])
          return
        }
        void runTurn(parsed.text)
        return
      }
      if (parsed.name === 'mode' && parsed.arg === undefined) {
        setPickerIndex(PERMISSION_MODES.indexOf(runtimeRef.current.engine.session.permissionMode))
        setPicker({ kind: 'mode' })
        return
      }
      if (parsed.name === 'theme' && parsed.arg === undefined) {
        const theme = runtimeRef.current.config.syntaxTheme ?? DEFAULT_SYNTAX_THEME
        setPickerIndex(SYNTAX_THEMES.indexOf(theme))
        setPicker({ kind: 'theme' })
        return
      }
      if (parsed.name === 'subagents') {
        if (parsed.arg !== undefined) setNotice('usage: /subagents')
        else {
          syncTasks()
          setAgentsOpen(true)
        }
        return
      }
      void dispatchSharedSlash(parsed, {
        runtime: () => runtimeRef.current,
        notice: setNotice,
        onBranched(messages) {
          liveEvents.discard()
          commitRows(() => rowsFromMessages(messages))
          followTranscript()
          setExpandedIds(new Set())
        },
        runTurn: (prompt) => {
          void runTurn(prompt)
        },
        onModelChanged: setModel,
        onModeChanged: (mode) => {
          setMode(mode as PermissionMode)
        },
        onThemeChanged: setSyntaxTheme,
        writeOsc52: (text) => {
          process.stdout.write(text)
        },
      }).then((shared) => {
        if (shared === 'handled') return
        switch (parsed.name) {
          case 'quit':
            exit()
            return
          case 'stop':
            void (async () => {
              const wasLive = runtimeRef.current.engine.liveTurnId() !== null
              cancelsRef.current++
              runtimeRef.current.engine.abort('cancel')
              const tree = await runtimeRef.current.engine.whenTreeStop()
              setNotice(
                wasLive || tree.descendantWork || tree.thisSessionWork
                  ? 'stopped'
                  : 'nothing to stop',
              )
            })()
            return
          case 'clear':
            void (async () => {
              const clear = runtimeRef.current.engine.clearKeepId()
              clearingRef.current = clear.then((done) => { if (done.ok) cancelsRef.current++ }, () => undefined)
              const result = await clear
              if (!result.ok) {
                setNotice(result.notice)
                return
              }
              const current = runtimeRef.current
              liveEvents.discard()
              commitRows(() => [])
              setTodos(current.engine.session.todos ?? loadTodos(current.cwd))
              current.agentActivity?.clear()
              syncTasks()
              resetAgentView()
              followTranscript()
              setExpandedIds(new Set())
              setLastPromptTokens(0)
              syncSession()
              setNotice(result.notice === 'session cleared'
                ? `cleared session ${shortSessionId(current.engine.session.id)}`
                : result.notice)
            })()
            return
          case 'loop': {
            const action = parseLoopArg(parsed.arg)
            if (action.action === 'error') {
              setNotice(action.message)
              return
            }
            if (action.action === 'stop') {
              loopRef.current = null
              setNotice('loop stopped')
              return
            }
            if (action.action === 'status') {
              setNotice(formatLoopStatus(loopRef.current))
              return
            }
            loopRef.current = startLoop(action.times, action.prompt)
            const first = takeLoopTurn(loopRef.current)
            loopRef.current = first.next
            if (first.prompt !== undefined) void runTurn(first.prompt)
            return
          }
          case 'diff': {
            const action = parseDiffArg(parsed.arg)
            if (action.action === 'error') {
              setNotice(action.message)
              return
            }
            if (action.action === 'close' || (action.action === 'toggle' && diffOpenRef.current)) {
              closeDiff()
              return
            }
            applyDiffView(action.action === 'select' ? action.index : undefined)
            return
          }
          case 'logs':
            if (parsed.arg || !bounded) {
              setNotice(parsed.arg ? 'usage: /logs' : 'The logs pane requires an interactive terminal.')
              return
            }
            closeDiff()
            hideTerminal()
            syncTasks()
            setLogsOpen((open) => !open)
            setNotice(undefined)
            return
          case 'terminal': {
            if (parsed.arg === 'close') {
              closeTerminal()
              setSideFocused(false)
              return
            }
            if (parsed.arg || !bounded) {
              setNotice(parsed.arg ? 'usage: /terminal [close]' : 'The terminal pane requires an interactive terminal.')
              return
            }
            if (terminalVisible) {
              hideTerminal()
              setSideFocused(false)
              return
            }
            const runtime = runtimeRef.current
            try {
              showTerminal(runtime.engine.session.job?.worktreePath ?? runtime.engine.session.cwd,
                panelColumns, Math.max(1, viewportHeight - 1))
              closeDiff()
              setLogsOpen(false)
              setSideFocused(true)
              setNotice(undefined)
            } catch (error) {
              setNotice(error instanceof Error ? error.message : String(error))
            }
            return
          }
          case 'retry': {
            void (async () => {
              const rewound = await runtimeRef.current.engine.rewindLast()
              setNotice(rewound.notice)
              if (rewound.droppedText !== undefined) replaceDraft(promptDraft(rewound.droppedText))
              if (!rewound.ok) return
              if (parsed.arg !== undefined && parsed.arg.trim() !== '') {
                void runTurn(parsed.arg)
                // Starting a turn clears the notice, which may name saved work.
                setNotice(rewound.notice)
              }
            })()
            return
          }
          case 'queue': {
            const action = parseQueueArg(parsed.arg)
            const queue = queueRef.current
            if (action.action === 'error') {
              setNotice(action.message)
              return
            }
            if (action.action === 'clear') {
              clearQueue(queue)
              setQueuedCount(0)
              setNotice('queue empty')
              return
            }
            if (action.action === 'drop') {
              const removed = removeAt(queue, action.index - 1)
              setQueuedCount(queue.items.length)
              setNotice(removed === undefined ? `unknown queue item ${action.index}` : formatQueue(queue))
              return
            }
            if (action.action === 'edit') {
              const text = beginQueueEdit(queue, action.index - 1)
              if (text === undefined) {
                setNotice(`unknown queue item ${action.index}`)
              } else if (action.text !== undefined) {
                finishQueueEdit(queue, action.text)
                setNotice(formatQueue(queue))
              } else {
                setQueueDraft(promptDraft(text))
                setNotice(undefined)
              }
              return
            }
            const list = formatQueue(queue)
            setNotice(queue.items.length > 0 ? `${list}\nEdit with /queue edit <n>` : list)
            return
          }
          case 'bash': {
            if (parsed.arg === undefined || parsed.arg.trim() === '') {
              setNotice('usage: /bash <cmd>')
              return
            }
            const result = runBangCommand(parsed.arg, runtimeRef.current.cwd)
            liveEvents.flush()
            commitRows((prev) => [
              ...prev,
              { kind: 'user', text: `!${parsed.arg}` },
              { kind: 'status', message: result.text || `exit ${result.code}` },
            ])
            return
          }
          case 'resume': {
            if (parsed.arg) {
              void applyResume(parsed.arg)
              return
            }
            void runtimeRef.current.store
              .listSessions({ cwd: runtimeRef.current.cwd, limit: 20 })
              .then((sessions) => {
                if (sessions.length === 0) {
                  setNotice('no sessions to resume')
                  return
                }
                setPicker({ kind: 'resume', sessions })
                setPickerIndex(0)
              })
            return
          }
          default:
            setNotice(`unknown command: /${parsed.name}`)
        }
      })
    },
    [applyResume, applyDiffView, bounded, closeDiff, closeTerminal, commitRows, exit, followTranscript, hideTerminal,
      liveEvents, panelColumns, replaceDraft, resetAgentView, runTurn, showTerminal, syncTasks, terminalVisible, viewportHeight],
  )

  useEffect(() => {
    const id = setInterval(syncTasks, 500)
    return () => clearInterval(id)
  }, [syncTasks])

  useEffect(() => {
    let cancelled = false
    let inflight = false
    const id = setInterval(() => {
      if (inflight) return
      inflight = true
      void (async () => {
        try {
          const home = runtimeRef.current.config.home
          if (!busyRef.current) {
            const { session } = runtimeRef.current.engine
            const mail =
              session.job?.pendingResetSha === undefined
                ? await runtimeRef.current.store.peekAgentMail(session.id)
                : []
            if (mail.length > 0) void runTurn('[mailbox]')
            try {
              await runtimeRef.current.store.renewSessionLock(
                runtimeRef.current.engine.session.id,
                runtimeRef.current.lockHolderId,
              )
            } catch {
              // idle renew is best-effort
            }
            try {
              const idle = maybePruneSkillsOnIdle({
                cwd: runtimeRef.current.cwd,
                ...(home !== undefined ? { home } : {}),
                lastActivityAt: lastActivityAtRef.current,
              })
              if (
                !cancelled &&
                idle.ran &&
                (idle.result.stale.length > 0 || idle.result.archived.length > 0)
              ) {
                setNotice(formatSkillPruneResult(idle.result))
              }
            } catch {
              // prune is best-effort
            }
          }
          const warnings = new Set<string>()
          const fired = await fireDueJobs({
            store: createJsonCronStore(home !== undefined ? { home } : undefined),
            run: (job) => fireCronJob(runtimeRef.current, job, { warn: (message) => warnings.add(message) }),
          })
          if (!cancelled && fired.length > 0) {
            const last = fired[fired.length - 1]
            if (last) setNotice([`cron ${last.job.id} ${verificationNotice(last.job.lastError) ?? last.status}`, ...warnings].join('\n'))
          }
        } catch {
          // ticker must not take down the live session
        } finally {
          inflight = false
        }
      })()
    }, 15_000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [])

  const picker = askUserRef.current ? undefined : pendingPicker
  const pickerPanel: SessionPanel | undefined = picker?.kind === 'mode' ? {
    key: 'mode',
    title: 'Permission mode',
    lines: PERMISSION_MODES.map((option) =>
      `${option}${option === mode ? ' (current)' : ''} · ${MODE_DESCRIPTIONS[option]}`),
    selected: pickerIndex,
  } : picker?.kind === 'resume' ? {
    key: 'resume', title: 'Resume session', lines: picker.sessions.map(resumePickerLabel), selected: pickerIndex,
  } : picker?.kind === 'theme' ? {
    key: 'theme', title: 'Syntax highlighting theme', selected: pickerIndex,
    lines: SYNTAX_THEMES.map((theme) => `${theme}${theme === syntaxTheme ? ' (current)' : ''} · ${SYNTAX_THEME_LABELS[theme]}`),
  } : undefined
  const inspectingAgents = agentsOpen && !ask && !picker && !askUserRef.current
  const activeAgent = inspectingAgents ? agents.find((agent) => agent.id === agentId) : undefined
  const activeAgentIndex = Math.min(agentIndex, Math.max(0, agents.length - 1))
  const agentPanel: SessionPanel | undefined = inspectingAgents && !activeAgent ? {
    key: 'subagents', title: 'Subagents',
    lines: agents.length ? agents.map((agent) => {
      const nested = agent.parentId === sessionId ? '' : '↳ '
      return `${nested}${AGENT_STATUS[agent.status]} · ${singleLineLabel(agentActivityTitle(agent))}`
    })
      : ['No subagents have started in this session.'],
    ...(agents.length ? { selected: activeAgentIndex } : {}),
  } : undefined
  const agentExpandedIds = useMemo(() => new Set(agentExpanded && activeAgent
    ? activeAgent.rows.flatMap((row) => row.kind === 'tool' ? [row.id] : []) : []), [activeAgent, agentExpanded])
  const agentOptions = activeAgent && {
    rows: activeAgent.rows, columns: size.columns, height: Math.max(0, viewportHeight - 1),
    expandedIds: agentExpandedIds, syntaxTheme,
  }
  const agentPage = agentOptions && bounded ? transcriptPage({ ...agentOptions, anchor: agentAnchor }) : undefined
  const promptActive = !ask && !picker && !inspectingAgents
  const activeQueueDraft = !ask && !askUserRef.current ? queueDraft : undefined
  const suggestions = promptActive && !askUserRef.current && !queueDraft && !historySearch && !find && !menuDismissed
    ? slashSuggestions(draft.text)
    : []
  const selectedCommand = suggestions[commandIndex]
  const searchQuery = historySearch?.query.toLowerCase()
  const searchMatches = searchQuery !== undefined
    ? historyRef.current.filter((text) => text.toLowerCase().includes(searchQuery)).reverse()
    : []
  const searchIndex = Math.min(historySearch?.index ?? 0, Math.max(0, searchMatches.length - 1))
  const searchMatch = searchMatches[searchIndex]
  const noticeLines = screenHeight !== undefined && notice && !ask ? wrapDisplayText(notice, size.columns) : []
  const permissionLines = useMemo(
    () => bounded && ask ? wrapDisplayText(permissionAskDetails(ask), size.columns) : [],
    [ask, bounded, size.columns],
  )
  // Reserve room for the transcript and approval keys even for multi-line commands.
  const permissionHeight = screenHeight === undefined || screenHeight < 2 ? 0
    : screenHeight === 2 ? 1 : 1 + Math.max(1, Math.min(5, Math.floor(screenHeight / 4)))
  const permissionPanel = ask && permissionHeight > 0 ? {
    key: `permission:${ask.id}`,
    title: `Allow ${ask.tool}?`,
    lines: permissionLines,
  } : undefined
  const permissionPage = permissionPanel && panelPage(permissionPanel, permissionHeight, permissionOffset)
  const scrollPermission = permissionPage && permissionPage.length > 0 && permissionPage.lastOffset > 0
  const permissionScrollHint = scrollPermission ? '  ↑↓ details  / mode' : '  / mode'
  const fullPermissionKeys = ask?.allowOnce ? PERMISSION_KEYS_ONCE : PERMISSION_KEYS
  const permissionKeys = Bun.stringWidth(fullPermissionKeys + permissionScrollHint) <= size.columns
    ? fullPermissionKeys : ask?.allowOnce ? 'y/n/i · Esc' : 'y/n/a/i · Esc'
  let panel: SessionPanel | undefined
  let sidePanel: 'diff' | 'logs' | 'terminal' | undefined
  const logs = useMemo(() => logsOpen ? shellLogs(rows, tasks, busy) : [], [logsOpen, rows, tasks, busy])
  const logIndex = logs.findIndex((entry) => entry.id === logId)
  const log = logIndex === -1 ? logs.at(-1) : logs[logIndex]
  const logPath = log?.path
  const selectedLogId = log?.id
  useEffect(() => {
    if (!logsOpen) return
    const refresh = () => {
      syncTasks()
      if (logPath && selectedLogId) {
        const text = readShellLog(logPath)
        setLogTail((prior) => prior?.id === selectedLogId && prior.text === text ? prior : { id: selectedLogId, text })
      }
    }
    refresh()
    const timer = setInterval(refresh, 250)
    return () => clearInterval(timer)
  }, [logsOpen, logPath, selectedLogId, syncTasks])
  if (screenHeight !== undefined && (!ask || pickerPanel)) {
    if (pickerPanel) {
      panel = pickerPanel
    } else if (askUserRef.current) {
      const question = formatAskUserDialog(askUserRef.current.input)
      panel = { key: question, title: 'Question', lines: wrapDisplayText(question, size.columns) }
    } else if (diffOpen && (diffLines || diffView)) {
      sidePanel = 'diff'
      const lines = diffLines ?? (diffView ? formatDiffPanel(diffView, diffSelected) : [])
      panel = { key: `diff:${diffSelected}`, title: 'Changes', lines: wrapDisplayText(lines.join('\n'), panelColumns) }
    } else if (logsOpen) {
      sidePanel = 'logs'
      const output = log?.path && logTail?.id === log.id ? logTail.text : log?.output
      panel = {
        key: `logs:${log?.id ?? ''}`,
        title: log ? `Bash & tasks · ${log.label}` : 'Bash & tasks',
        lines: wrapDisplayText(output || (log ? 'Waiting for output' : 'No Bash commands or tasks yet'), panelColumns),
      }
    } else if (terminalVisible) {
      sidePanel = 'terminal'
    } else if (notice && noticeLines.length > 1) {
      panel = { key: notice, title: 'Command output', lines: noticeLines }
    }
  }
  const split = sideWidth > 0 && sidePanel !== undefined
  const transcriptColumns = split ? size.columns - sideWidth : size.columns
  const currentPanel = panel && panelPage(panel, viewportHeight,
    panelOffset?.key === panel.key ? panelOffset.line : sidePanel === 'logs' ? Infinity : 0)
  const showTranscript = bounded && !inspectingAgents && ((!panel && !sidePanel) || split)
  const findDraft = showTranscript && !ask ? find?.draft : undefined
  const findQuery = findDraft?.text.trim() ?? ''
  const matches = useMemo(() => findTranscriptMatches(rows, transcriptColumns, findQuery, syntaxTheme), [rows, transcriptColumns, findQuery, syntaxTheme])
  const matchIndex = Math.min(find?.index ?? 0, Math.max(0, matches.length - 1))
  const match = matches[matchIndex]
  const matchRow = match && rows[match.row]
  const visibleExpandedIds = matchRow?.kind === 'tool' ? new Set([...expandedIds, matchRow.id]) : expandedIds
  const transcriptOptions = { rows, columns: transcriptColumns, height: viewportHeight, expandedIds: visibleExpandedIds, syntaxTheme }
  const currentTranscript = showTranscript ? transcriptPage({ ...transcriptOptions, anchor: match ?? transcriptAnchor }) : undefined
  const showTerminalPane = !inspectingAgents && sidePanel === 'terminal'
  const terminalFocused = showTerminalPane && sideFocused && !findDraft && terminalScreen?.exitCode === undefined
  useLayoutEffect(() => {
    if (showTerminalPane && viewportHeight > 1) terminal.current?.resize(panelColumns, viewportHeight - 1)
  }, [panelColumns, showTerminalPane, terminal, viewportHeight])

  const scrollTranscript = (column: number, row: number, distance: number) => {
    const viewport = viewportNode.current?.yogaNode
    if (!viewport || findDraft || column < 1) return
    const top = viewport.getComputedTop()
    if (row <= top || row > top + viewport.getComputedHeight()) return
    if (agentPage && agentOptions && column <= size.columns) {
      setAgentAnchor((anchor) => transcriptPage({ ...agentOptions, anchor }).scroll(distance))
      return
    }
    if (!currentTranscript || column > transcriptColumns) return
    setSelectedIndex(undefined)
    setTranscriptAnchor((anchor) => transcriptPage({ ...transcriptOptions, anchor }).scroll(distance))
  }

  // Read mouse reports and forward shell input before Ink interprets key sequences.
  const rawInputConsumed = useRef(false)
  const terminalFocusRef = useRef(terminalFocused)
  const scrollTranscriptRef = useRef(scrollTranscript)
  useLayoutEffect(() => {
    terminalFocusRef.current = terminalFocused
    scrollTranscriptRef.current = scrollTranscript
  })
  useEffect(() => {
    let pendingMouse = ''
    const routeInput = (chunk: string | Buffer) => {
      rawInputConsumed.current = false
      const raw = String(chunk)
      const input = (pendingMouse + raw).replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, button, column, row, action) => {
        const wheel = Number(button) & ~28 // Shift, Alt and Ctrl modifier bits.
        if (action === 'M' && (wheel === 64 || wheel === 65)) {
          scrollTranscriptRef.current(Number(column), Number(row), wheel === 64 ? -3 : 3)
        }
        return ''
      })
      const partial = input.match(/\x1b\[(?:<[\d;]*)?$/)?.[0] ?? ''
      pendingMouse = ''
      if (input !== raw || partial) {
        const keyboard = input.slice(0, input.length - partial.length)
        if (keyboard) internal_eventEmitter.emit('input', keyboard)
        pendingMouse = partial
        rawInputConsumed.current = true
        return
      }
      const shell = terminal.current
      if (!shell || !terminalFocusRef.current || askRef.current || askUserRef.current) return
      rawInputConsumed.current = true
      if (input === '\x07') setSideFocused(false)
      else if (input === '\x1b[5;2~' || input === '\x1b[6;2~') shell.scroll(input === '\x1b[5;2~' ? -1 : 1)
      else shell.write(input)
    }
    internal_eventEmitter.prependListener('input', routeInput)
    return () => { internal_eventEmitter.removeListener('input', routeInput) }
  }, [internal_eventEmitter, terminal])

  const handleInput = (input: string, key: Key) => {
    lastActivityAtRef.current = Date.now()
    if (rawInputConsumed.current) return
    if (key.ctrl && input === 'c') {
      exit()
      return
    }

    if (key.ctrl && input === 'y' && !askRef.current && !askUserRef.current && !picker && !queueDraft && !findDraft && !historySearch) {
      syncTasks()
      setAgentsOpen((open) => !open)
      return
    }
    if (inspectingAgents) {
      if (key.escape) {
        if (activeAgent) setAgentId(undefined)
        else setAgentsOpen(false)
      } else if (activeAgent) {
        if (key.ctrl && input === 'l') setAgentAnchor(undefined)
        else if (shouldToggleExpand(input, key)) setAgentExpanded((expanded) => !expanded)
        else if (agentPage && (key.pageUp || key.pageDown)) {
          if (key.pageDown || agentPage.hasEarlier) setAgentAnchor(key.pageUp ? agentPage.previous : agentPage.next)
        }
      } else if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
        const step = key.pageUp || key.pageDown ? Math.max(1, viewportHeight - 1) : 1
        const direction = key.upArrow || key.pageUp ? -1 : 1
        setAgentIndex(Math.max(0, Math.min(agents.length - 1, activeAgentIndex + direction * step)))
      } else if (key.return && agents[activeAgentIndex]) {
        setAgentId(agents[activeAgentIndex].id)
        setAgentAnchor(undefined)
        setAgentExpanded(false)
      }
      return
    }

    if (key.ctrl && input === 'g' && (split || showTerminalPane) && !queueDraft && !findDraft && !askRef.current) {
      setSideFocused((focused) => !focused)
      return
    }

    if (key.ctrl && input === 'f' && showTranscript && !queueDraft && !askRef.current && !askUserRef.current) {
      setHistorySearch(undefined)
      setFind((current) => current ?? { draft: promptDraft(), index: 0 })
      return
    }

    if (find && findDraft && !askRef.current) {
      if (key.escape || (key.ctrl && input === 'l')) {
        setFind(undefined)
        if (!key.escape) followTranscript()
        else if (match) {
          setSelectedIndex(undefined)
          setTranscriptAnchor(match)
          setExpandedIds(visibleExpandedIds)
        }
      } else if (key.upArrow || key.downArrow || key.return) {
        if (matches.length > 0) {
          const step = key.upArrow || key.shift ? -1 : 1
          setFind({ ...find, index: (matchIndex + step + matches.length) % matches.length })
        }
      } else {
        const edited = editPrompt(findDraft, input, key)
        const text = edited.text.replace(/\n/g, ' ')
        setFind({ draft: { ...edited, text }, index: text === findDraft.text ? matchIndex : 0 })
      }
      return
    }

    if ((key.pageUp || key.pageDown) && (currentPanel || currentTranscript)) {
      const direction = key.pageUp ? -1 : 1
      if (panel && currentPanel && (!split || sideFocused)) {
        const step = Math.max(1, currentPanel.length - 1)
        if (panel === pickerPanel) {
          setPickerIndex((i) => Math.max(0, Math.min(panel.lines.length - 1, i + direction * step)))
        } else {
          const line = Math.max(0, Math.min(currentPanel.lastOffset, currentPanel.start + direction * step))
          setPanelOffset({ key: panel.key, line: sidePanel === 'logs' && line === currentPanel.lastOffset ? Infinity : line })
        }
      } else if (currentTranscript) {
        setSelectedIndex(undefined)
        if (key.pageDown || currentTranscript.hasEarlier) {
          setTranscriptAnchor(key.pageUp ? currentTranscript.previous : currentTranscript.next)
        }
      }
      return
    }

    if (key.ctrl && input === 'l' && currentTranscript) {
      followTranscript()
      return
    }

    if (queueDraft && !askRef.current && !askUserRef.current) {
      if (key.escape || key.return) {
        const text = key.escape ? undefined : queueDraft.text.trim()
        if (text === '') return
        finishQueueEdit(queueRef.current, text)
        setQueueDraft(undefined)
        if (busyRef.current) {
          setNotice(key.escape ? 'Queue edit canceled' : 'Queued message updated')
        } else {
          const queued = takeQueued()
          if (queued !== undefined) void runTurn(queued)
        }
      } else if (key.upArrow || key.downArrow) {
        const moved = movePromptLine(queueDraft, key.upArrow ? -1 : 1)
        if (moved) setQueueDraft(moved)
      } else {
        setQueueDraft(editPrompt(queueDraft, input, key))
      }
      return
    }

    if (historySearch && !askRef.current && !askUserRef.current && !picker) {
      if (key.escape) {
        setHistorySearch(undefined)
      } else if (key.return || (key.tab && !key.shift)) {
        if (searchMatch !== undefined) {
          replaceDraft(promptDraft(searchMatch))
          setHistorySearch(undefined)
        }
      } else if (key.upArrow || (key.ctrl && input === 'r')) {
        setHistorySearch({ ...historySearch, index: Math.min(searchIndex + 1, Math.max(0, searchMatches.length - 1)) })
      } else if (key.downArrow) {
        setHistorySearch({ ...historySearch, index: Math.max(0, searchIndex - 1) })
      } else {
        const edited = editPrompt(promptDraft(historySearch.query), input, key)
        setHistorySearch({ query: edited.text.replace(/\s+/g, ' '), index: 0 })
      }
      return
    }

    if (key.escape && selectedCommand && !askRef.current && !askUserRef.current) {
      setMenuDismissed(true)
      return
    }

    if (shouldToggleExpand(input, key) && (currentTranscript || !bounded)) {
      const id = selectedToolId(rows, selectedIndex) ?? lastToolId(rows)
      if (id !== undefined) setExpandedIds((prev) => toggleExpanded(prev, id))
      return
    }
    if (key.shift && (key.upArrow || key.downArrow) && (currentTranscript || !bounded)) {
      if (rows.length === 0) return
      const index = selectedIndex === undefined
        ? (key.upArrow ? rows.length - 1 : 0)
        : Math.max(0, Math.min(rows.length - 1, selectedIndex + (key.upArrow ? -1 : 1)))
      setSelectedIndex(index)
      if (currentTranscript && !currentTranscript.lines.some((line) => line.row === index)) {
        const selected = { row: index, line: 0 }
        setTranscriptAnchor(transcriptPage({
          rows, columns: transcriptColumns, height: viewportHeight, anchor: selected, expandedIds, syntaxTheme,
        }).top)
      }
      return
    }

    if (key.escape) {
      if (picker && (picker.kind === 'mode' || (!askRef.current && !askUserRef.current))) {
        setPicker(undefined)
        return
      }
      if (diffOpenRef.current && !askRef.current && !askUserRef.current) {
        closeDiff()
        return
      }
      if (logsOpen && !askRef.current && !askUserRef.current) {
        setLogsOpen(false)
        setSideFocused(false)
        return
      }
      if (showTerminalPane && !askRef.current && !askUserRef.current) {
        hideTerminal()
        setSideFocused(false)
        return
      }
      if (panel && panel.key === notice && !askUserRef.current) {
        setNotice(undefined)
        setPanelOffset(undefined)
        return
      }
      const pending = askRef.current
      if (pending) pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      cancelsRef.current++
      runtimeRef.current.engine.abort('cancel')
      if (abortGateRef.current.press() === 'kill_all') {
        const killed = runtimeRef.current.engine.tasks.killAll()
        setNotice(formatKilledBackgroundNotice(killed.length))
      }
      if (!busy && !pending) replaceDraft(promptDraft())
      return
    }

    if (diffOpen && diffView?.kind === 'files' && !draft.text && !askRef.current && !picker) {
      if (key.leftArrow) {
        setDiffSelected((index) => Math.max(0, index - 1))
        return
      }
      if (key.rightArrow) {
        setDiffSelected((index) => Math.min(diffView.files.length - 1, index + 1))
        return
      }
    }

    if (sidePanel === 'logs' && !askRef.current && (!split || sideFocused) && !draft.text && (key.leftArrow || key.rightArrow)) {
      const index = logIndex === -1 ? logs.length - 1 : logIndex
      const next = index + (key.leftArrow ? -1 : 1)
      if (logs[next]) setLogId(logs[next].id)
      return
    }

    if (key.tab && key.shift && !askRef.current && !askUserRef.current && !picker) {
      const next = cyclePermissionMode(runtimeRef.current.engine.session.permissionMode)
      if (next === runtimeRef.current.engine.session.permissionMode) return
      void runtimeRef.current.engine.setPermissionMode(next).then(() => {
        setMode(next)
        setNotice(`mode ${next}`)
      })
      return
    }

    if (askRef.current && !picker) {
      if (input === '/') {
        submitLine('/mode')
        return
      }
      if (scrollPermission && (key.upArrow || key.downArrow)) {
        const direction = key.upArrow ? -1 : 1
        const lastOffset = permissionPage.lastOffset
        setPermissionOffset((offset) => Math.max(0, Math.min(lastOffset, Math.min(offset, lastOffset) + direction)))
        return
      }
      const answer = !key.ctrl && !key.meta ? keyToPermission(input) : undefined
      if (answer && !(answer === 'allow_always' && askRef.current.event.allowOnce)) askRef.current.resolve(answer)
      return
    }

    if (picker && pickerPanel) {
      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1
        setPickerIndex((i) => Math.max(0, Math.min(pickerPanel.lines.length - 1, i + direction)))
      } else if (key.return) {
        setPicker(undefined)
        if (picker.kind === 'mode') {
          const chosen = PERMISSION_MODES[pickerIndex]
          if (chosen) submitLine(`/mode ${chosen}`)
        } else if (picker.kind === 'theme') {
          const chosen = SYNTAX_THEMES[pickerIndex]
          if (chosen) submitLine(`/theme ${chosen}`)
        } else if (picker.kind === 'resume') {
          const chosen = picker.sessions[pickerIndex]
          if (chosen) void applyResume(chosen.id)
        }
      }
      return
    }

    if (key.ctrl && input === 'r' && !askUserRef.current) {
      setHistorySearch({ query: '', index: 0 })
      return
    }

    if (selectedCommand) {
      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1
        setCommandIndex((current) => (current + direction + suggestions.length) % suggestions.length)
        return
      }
      const command = `/${selectedCommand.name}`
      if (key.tab || (key.return && draft.text.toLowerCase() !== command)) {
        replaceDraft(promptDraft(`${command} `))
        return
      }
    }

    if (key.upArrow || key.downArrow) {
      const direction = key.upArrow ? -1 : 1
      const moved = movePromptLine(draft, direction)
      if (moved) {
        setDraft(moved)
        return
      }
      if (askUserRef.current) return
      const history = historyRef.current
      if (history.length === 0) return
      const idx = historyIndexRef.current
      if (idx === null) {
        // On the first line, Up recalls history; Down leaves the draft in place.
        if (direction > 0) return
        draftBeforeHistory.current = draft
      }
      const next = idx === null ? history.length - 1 : Math.max(0, idx + direction)
      setCommandIndex(0)
      setMenuDismissed(true)
      if (next >= history.length) {
        historyIndexRef.current = null
        setDraft(draftBeforeHistory.current)
        return
      }
      historyIndexRef.current = next
      const entry = promptDraft(history[next] ?? '')
      const firstLineEnd = entry.text.indexOf('\n')
      setDraft(direction < 0 && firstLineEnd !== -1 ? { ...entry, cursor: firstLineEnd } : entry)
      return
    }

    if (key.return) {
      replaceDraft(promptDraft())
      submitLine(draft.text)
      return
    }
    const edited = editPrompt(draft, input, key)
    if (edited.text !== draft.text) {
      replaceDraft(edited)
    } else if (edited.cursor !== draft.cursor) {
      setDraft(edited)
    }
  }

  const inputRef = useRef(handleInput)
  useLayoutEffect(() => { inputRef.current = handleInput })
  useInput(useCallback((input, key) => inputRef.current(input, key), []))

  useEffect(() => {
    // Bun 1.1.29 can leave the TTY idle after useInput attaches its readable listener.
    if (stdin.isTTY) stdin.resume()
  }, [stdin])

  const runtime = runtimeRef.current
  const profile = runtime.modelResolver?.profile(model) ?? runtime.config.profile
  const compactSoon = nearCompact({
    estimatedTokens: lastPromptTokens,
    model: profile,
    compact: compactPolicyFromConfig(runtime.config.compact),
    usage: { input: lastPromptTokens },
  })
  const cwd = runtime.engine.session.job?.worktreePath ?? runtime.cwd
  const home = homedir()
  const displayPath = cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd
  const searching = historySearch !== undefined && promptActive && !askUserRef.current
  const height = screenHeight ?? Infinity
  const composerViewport = bounded ? {
    columns: size.columns,
    bordered: height >= 11 && size.columns >= 8,
    maxRows: height >= 24 ? 5 : height >= 14 ? 3 : 1,
  } : undefined
  const menuRows = height >= 24 ? 5 : height >= 14 ? 2 : height >= 8 ? 1 : 0
  const menuStart = Math.max(0, commandIndex - menuRows + 1)
  const showAds = funding === 'included' && height >= 24 && !ask
  const runningAgents = agents.filter((agent) => agent.status === 'running').length
  const agentSummary = agents.length > 0
    ? `Subagents · ${runningAgents} running · ${agents.length} total · Ctrl+Y view` : undefined
  const activeTodo = height >= 20 ? (todos.find((todo) => todo.status === 'in_progress') ?? todos.at(-1)) : undefined
  const hint = inspectingAgents ? activeAgent
    ? 'Ctrl+Y main · Esc list · PgUp/PgDn scroll · Ctrl+L latest · Ctrl+O tool output'
    : 'Ctrl+Y main · ↑↓ choose · Enter view · Esc close'
    : findDraft ? '↑↓/Enter next or previous · Esc close'
    : searching ? '↑↓ select · Enter recall · Esc close'
    : activeQueueDraft ? 'Enter save · Esc cancel · Ctrl+J newline'
    : picker?.kind === 'mode' || picker?.kind === 'theme' ? '↑↓ select · Enter apply · Esc cancel'
    : picker?.kind === 'resume' ? '↑↓ select · Enter resume · Esc cancel'
    : selectedCommand ? '↑↓ select · Tab complete · Esc close'
    : showTerminalPane ? (terminalFocused ? 'Ctrl+G composer · Shift+PgUp/PgDn scrollback' : 'Ctrl+G terminal · Esc hide')
    : split ? `Ctrl+G switch pane · PgUp/PgDn ${sideFocused ? (sidePanel === 'logs' ? 'logs · ←→ select' : 'changes') : 'conversation'}`
    : sidePanel === 'logs' ? '←→ select task · PgUp/PgDn scroll · Esc close'
    : currentPanel && currentPanel.lastOffset > 0 ? 'PgUp/PgDn page'
    : askUserRef.current ? 'Enter answer · Esc cancel'
    : transcriptAnchor ? 'Wheel or PgUp/PgDn · Ctrl+L latest · Shift+↑↓ select'
    : currentTranscript?.hasEarlier ? 'Wheel or PgUp/PgDn · Ctrl+F find · Ctrl+R history'
    : `Ctrl+J newline · Ctrl+R history${busy ? ' · Esc stop' : ' · Shift+Tab permissions'}`

  return (
    <Box flexDirection="column" height={screenHeight} overflowY={bounded ? 'hidden' : 'visible'}>
      {height >= 8 ? (
        <Box marginBottom={bounded ? 0 : 1} flexShrink={0}>
          <Box flexShrink={0}><Text color="cyan" bold>Raven</Text></Box>
          <Box flexShrink={1}><Text dimColor wrap="truncate-middle">{`  ${displayPath}`}</Text></Box>
        </Box>
      ) : null}
      {inspectingAgents ? (
        <Box ref={viewportNode} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} overflowY={bounded ? 'hidden' : 'visible'}>
          {agentPanel ? <PanelViewport panel={agentPanel} page={panelPage(agentPanel, bounded ? viewportHeight : agentPanel.lines.length + 1, 0)} /> : null}
          {activeAgent ? (
            <>
              <Text bold color="cyan" wrap="truncate-end">
                {`${AGENT_STATUS[activeAgent.status]} · ${singleLineLabel(agentActivityTitle(activeAgent))} · ${singleLineLabel(activeAgent.agent)}${activeAgent.taskId ? ' · Background' : ''}`}
              </Text>
              {agentPage ? <TranscriptViewport page={agentPage} selectedIndex={undefined} />
                : <Transcript rows={activeAgent.rows} expandedIds={agentExpandedIds} syntaxTheme={syntaxTheme} />}
            </>
          ) : null}
        </Box>
      ) : bounded ? (
        <Box ref={viewportNode} flexDirection={split ? 'row' : 'column'} flexGrow={1} flexBasis={0} minHeight={0} overflowY="hidden">
          {currentTranscript ? (
            <Box width={transcriptColumns} flexDirection="column" overflowY="hidden">
              <TranscriptViewport page={currentTranscript} selectedIndex={selectedIndex} match={match} />
            </Box>
          ) : null}
          {(showTerminalPane || (panel && currentPanel)) && viewportHeight > 0 ? (
            <Box width={split ? sideWidth : size.columns} flexDirection="column" {...(split ? { borderStyle: 'single' as const } : {})}
              borderLeft={split} borderRight={false} borderTop={false} borderBottom={false} paddingLeft={split ? 1 : 0} overflowY="hidden">
              {showTerminalPane ? <TerminalPane screen={terminalScreen} focused={terminalFocused} height={viewportHeight} />
                : panel && currentPanel ? <PanelViewport panel={panel} page={currentPanel} /> : null}
            </Box>
          ) : null}
        </Box>
      ) : (
        <>
          <Transcript rows={rows} expandedIds={expandedIds} syntaxTheme={syntaxTheme}
            {...(selectedIndex === undefined ? {} : { selectedIndex })} />
          {diffOpen && diffLines ? <DiffPanel lines={diffLines} />
            : diffOpen && diffView ? <DiffPanel view={diffView} selected={diffSelected} /> : null}
          <TodoPanel items={todos} />
          {picker?.kind === 'resume' ? <ResumePicker sessions={picker.sessions} index={pickerIndex} />
            : pickerPanel ? <PanelViewport panel={pickerPanel} page={panelPage(pickerPanel, pickerPanel.lines.length + 1, 0)} /> : null}
        </>
      )}
      <Box flexDirection="column" flexShrink={0}>
        {showAds && !inspectingAgents ? (
          <Box height={bounded ? 5 : undefined}>
            <AdDock
              enabled
              feedUrl={runtime.config.ads.feedUrl}
              sessionId={sessionId}
              hasPaidCapacityPlan={runtime.hasPaidCapacityPlan === true}
              {...(size.rows === undefined ? {} : { composerReservedRows: size.rows - 5 })}
            />
          </Box>
        ) : null}
        {activeTodo && !panel && !ask && !inspectingAgents ? <Text dimColor wrap="truncate-end">{`Todo ${todos.length} · ${formatTodoLine(activeTodo)}`}</Text> : null}
        {agentSummary && !ask && !inspectingAgents && height >= 8 ? <Text dimColor wrap="truncate-end">{agentSummary}</Text> : null}
        {notice && !inspectingAgents && (!bounded || ((!panel || split) && !ask && height >= 8)) ? (
          <Text dimColor wrap={bounded ? 'truncate-end' : 'wrap'}>{bounded ? noticeLines[0] : notice}</Text>
        ) : null}
        {(busy || queuedCount > 0) && height >= 8 && !ask ? (
          <Text color="cyan" wrap="truncate-end">
            {busy ? (askUserRef.current ? 'Waiting for an answer' : 'Working…') : 'Queue'}
            {queuedCount > 0 ? `  ·  ${queuedCount} queued` : ''}
          </Text>
        ) : null}
        {ask && !picker ? (
          bounded ? (
            <>
              {permissionPanel && permissionPage ? <PanelViewport panel={permissionPanel} page={permissionPage} /> : null}
              <Text color="yellow" wrap="truncate-end">
                {permissionKeys}{permissionScrollHint}
              </Text>
            </>
          ) : <PermissionDialog event={ask} />
        ) : inspectingAgents || picker?.kind === 'mode' || picker?.kind === 'theme' ? null : (
          <Composer
            draft={activeQueueDraft ?? findDraft ?? (searching ? promptDraft(historySearch.query) : draft)}
            focused={promptActive && !terminalFocused}
            placeholder={activeQueueDraft ? 'Enter a message to save' : findDraft ? 'Find in conversation' : searching ? 'Search previous prompts' : askUserRef.current ? 'Type an answer' : 'Ask Raven, or type / for commands'}
            {...(activeQueueDraft ? { label: 'Editing queued message' } : {})}
            {...(searching && height >= 10 ? { label: 'Prompt history' } : {})}
            {...(composerViewport ? { viewport: composerViewport } : {})}
          >
            {findDraft && findQuery && height >= 5 ? (
              <Text dimColor wrap="truncate-end">{match ? `${matchIndex + 1}/${matches.length} matches` : 'No matches'}</Text>
            ) : searching && height >= 5 ? (
              <Text dimColor wrap="truncate-end">
                {searchMatch !== undefined
                  ? `${searchIndex + 1}/${searchMatches.length}  ${searchMatch.replace(/\s+/g, ' ')}`
                  : 'No matching prompts'}
              </Text>
            ) : suggestions.slice(menuStart, menuStart + menuRows).map(({ name, summary }, i) => (
              <Text key={name} inverse={menuStart + i === commandIndex} wrap="truncate-end">
                {`/${name}  ${summary}`}
              </Text>
            ))}
          </Composer>
        )}
        {height >= (ask ? 8 : 3) ? (
          <StatusLine
            model={model}
            mode={mode}
            usage={usage}
            sessionId={sessionId}
            funding={funding}
            compactSoon={compactSoon}
            singleLine={bounded}
            usd={formatCostNotice({
              usage,
              profile,
              funding,
              ...(runtime.remainingSessions === undefined ? {} : { remaining: runtime.remainingSessions }),
            })}
          />
        ) : null}
        {ask && currentTranscript && (currentTranscript.hasEarlier || currentTranscript.hasLater) && height >= 7 ? (
          <Text dimColor wrap="truncate-end">PgUp/PgDn conversation · Ctrl+L latest</Text>
        ) : null}
        {height >= 7 && (promptActive || currentPanel || picker || inspectingAgents) ? (
          <Text dimColor wrap={bounded ? 'truncate-end' : 'wrap'}>{hint}</Text>
        ) : null}
      </Box>
    </Box>
  )
}

export async function replayPendingAsksTo(
  replay: () => AsyncGenerator<StreamEvent, void>,
  apply: (event: StreamEvent) => void,
): Promise<string | undefined> {
  try {
    for await (const ev of replay()) apply(ev)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function lastToolId(rows: TranscriptRow[]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row?.kind === 'tool') return row.id
  }
  return undefined
}

function sameDisplayedTasks(current: TaskSnapshot[], next: TaskSnapshot[]): boolean {
  return current.length === next.length && current.every((task, index) => {
    const update = next[index]
    return update !== undefined && task.id === update.id &&
      task.status === update.status && task.description === update.description
  })
}

function ResumePicker(props: { sessions: SessionRecord[]; index: number }) {
  return (
    <Box flexDirection="column" borderStyle="single" paddingX={1}>
      <Text bold>Resume session</Text>
      {props.sessions.map((session, i) => (
        <Text key={session.id} inverse={i === props.index}>{resumePickerLabel(session)}</Text>
      ))}
    </Box>
  )
}

function resumePickerLabel(session: SessionRecord): string {
  const title = session.title ?? new Date(session.updatedAt).toISOString().slice(0, 16)
  return `${shortSessionId(session.id)}  ${session.model}  ${title}`
}
