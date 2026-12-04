import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Box, measureElement, Text, useApp, useInput, useStdin, type DOMElement, type Key } from 'ink'
import { homedir } from 'node:os'
import { sep } from 'node:path'
import {
  createJsonCronStore,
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
  type Funding,
  type PendingAskAnswer,
  type PermissionMode,
  type SessionRecord,
  type StreamEvent,
  type TaskSnapshot,
  type TokenUsage,
  type TodoItem,
  loadTodos,
  nearCompact,
} from '@ravenclaw/core'
import { AdDock } from './ad-dock'
import { handleSlashCommand } from './commands'
import { collectUserImages, readClipboardImage } from './image-paste'
import { Composer } from './composer'
import { formatCostNotice } from './cost-format'
import { fireCronJob } from './cron-fire'
import { createLiveEventBatch } from './live-event-batch'
import {
  compactPolicyFromConfig,
  resumeRuntime,
  type CliRuntime,
} from './engine'
import { formatSkillPruneResult } from './skills-list'
import { dispatchSharedSlash } from './slash/dispatch'
import { agentTasks, ChildAgentList, formatChildAgentLine } from './child-agents'
import { formatTodoLine, TodoPanel } from './todo-panel'
import { parseBangLine, runBangCommand } from './bash-line'
import { appendPrompt, loadPrompts } from './prompt-history'
import { editPrompt, movePromptLine, promptDraft, slashSuggestions } from './prompt-editor'
import { expandMentions } from './mentions'
import {
  createMessageQueue,
  dequeue,
  enqueue,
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
  permissionAskChildLabel,
  PermissionDialog,
  PERMISSION_KEYS,
  type PermissionAsk,
} from './permission-dialog'
import { panelPage, PanelViewport, type SessionPanel } from './session-panel'
import { StatusLine, shortSessionId } from './status-line'
import { useTerminalSize, wrapDisplayText } from './terminal-layout'
import {
  applyStreamEvent,
  rowsFromMessages,
  selectedToolId,
  shouldToggleExpand,
  toggleExpanded,
  Transcript,
  type TranscriptRow,
} from './transcript'
import { transcriptPage, TranscriptViewport, type TranscriptPosition } from './transcript-viewport'

export interface AppProps {
  runtime: CliRuntime
  initialMessages?: Message[]
  onRuntimeChanged?: (runtime: CliRuntime) => boolean
}

type PendingAsk = {
  event: PermissionAsk
  resolve: (value: PendingAskAnswer) => void
  reject: (error: unknown) => void
}

export function App(props: AppProps) {
  const { exit } = useApp()
  const { stdin } = useStdin()
  const size = useTerminalSize()
  const screenHeight = size.rows === undefined ? undefined : Math.max(1, size.rows - 1)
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
  const [historySearch, setHistorySearch] = useState<{ query: string; index: number }>()
  const [commandIndex, setCommandIndex] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [queuedCount, setQueuedCount] = useState(0)
  const [notice, setNotice] = useState<string | undefined>(props.runtime.status)
  const [mode, setMode] = useState<PermissionMode>(props.runtime.engine.session.permissionMode)
  const [diffOpen, setDiffOpen] = useState(false)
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
  const [picker, setPicker] = useState<SessionRecord[] | undefined>(undefined)
  const [pickerIndex, setPickerIndex] = useState(0)
  const [todos, setTodos] = useState<TodoItem[]>(
    () => props.runtime.engine.session.todos ?? loadTodos(props.runtime.cwd),
  )
  const [tasks, setTasks] = useState<TaskSnapshot[]>(() => agentTasks(props.runtime.engine.tasks.list()))
  const [selectedIndex, setSelectedIndex] = useState<number | undefined>(undefined)
  const [transcriptAnchor, setTranscriptAnchor] = useState<TranscriptPosition>()
  const [panelOffset, setPanelOffset] = useState<{ key: string; line: number }>()
  const [expandedIds, setExpandedIds] = useState(() => new Set<string>())
  const [lastAssembleInput, setLastAssembleInput] = useState(0)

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
    setUsage(session.usage)
    setSessionId(session.id)
    setModel(session.model)
    setFunding(session.funding)
  }, [])

  const syncTasks = useCallback(() => {
    const next = agentTasks(runtimeRef.current.engine.tasks.list())
    setTasks((current) => sameDisplayedTasks(current, next) ? current : next)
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
      setLastAssembleInput(usage.input)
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
      const panel = loadSessionDiff(runtime.engine.session, runtime.cwd)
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
  }, [])

  const closeDiff = useCallback(() => {
    diffOpenRef.current = false
    setDiffOpen(false)
  }, [])

  const refreshDiff = useCallback(() => {
    if (!diffOpenRef.current) return
    const runtime = runtimeRef.current
    const apply = () => {
      const panel = loadSessionDiff(runtime.engine.session, runtime.cwd)
      if (panel.kind === 'job') {
        setDiffLines(panel.lines)
        setDiffView(undefined)
        return
      }
      setDiffLines(undefined)
      setDiffView(panel.view)
      if (panel.view.kind === 'files') {
        setDiffSelected((index) => Math.min(index, panel.view.files.length - 1))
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
      let followupRan = false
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
        const gen = engine.submitMessage(queued)
        while (true) {
          const next = await gen.next()
          if (next.done) {
            if (ownsView()) liveEvents.flush()
            advanceLoop = shouldAdvanceLoop(next.value.reason)
            if (
              typeof engine.getFollowup === 'function' &&
              typeof engine.clearFollowup === 'function' &&
              typeof engine.liveTurnId === 'function'
            ) {
              const flag = await runFollowupAfterSubmit({
                engine,
                store: runtime.store,
                sessionId: engine.session.id,
                beforeLastEnd,
              })
              followupRan = flag === 'ran'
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
          const leftover = engine.drainSteering()
          if (leftover.length > 0) void runTurn(leftover.join('\n'))
          else if (!followupRan) {
            const queued = takeQueued()
            if (queued !== undefined) void runTurn(queued)
            else if (advanceLoop) {
              const looped = takeLoopTurn(loopRef.current)
              loopRef.current = looped.next
              if (looped.prompt !== undefined) void runTurn(looped.prompt)
            } else {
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
      try {
        const next = await resumeRuntime(runtimeRef.current, id)
        if (!activeRef.current || props.onRuntimeChanged?.(next) === false) {
          await next.engine.close()
          return
        }
        liveEvents.discard()
        runtimeRef.current = next
        bindAsk()
        const { messages } = await next.store.loadSession(id)
        if (!activeRef.current || runtimeRef.current !== next) return
        commitRows(() => rowsFromMessages(messages))
        setTodos(next.engine.session.todos ?? loadTodos(next.cwd))
        syncTasks()
        followTranscript()
        setExpandedIds(new Set())
        setLastAssembleInput(0)
        syncSession()
        setNotice(`resumed ${shortSessionId(id)}`)
        await replayPending()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setNotice(message)
      }
    },
    [bindAsk, commitRows, followTranscript, liveEvents, replayPending, syncSession, syncTasks, props.onRuntimeChanged],
  )

  const submitLine = useCallback(
    (line: string) => {
      if (askUserRef.current) {
        const pending = askUserRef.current
        const answer = parseAskUserAnswer(pending.input, line)
        pending.resolve(answer)
        setNotice(answer)
        return
      }
      const parsed = handleSlashCommand(line)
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
              const result = await runtimeRef.current.engine.clearKeepId()
              if (!result.ok) {
                setNotice(result.notice)
                return
              }
              const current = runtimeRef.current
              liveEvents.discard()
              commitRows(() => [])
              setTodos(current.engine.session.todos ?? loadTodos(current.cwd))
              syncTasks()
              followTranscript()
              setExpandedIds(new Set())
              setLastAssembleInput(0)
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
          case 'retry': {
            void (async () => {
              const rewound = await runtimeRef.current.engine.rewindLast()
              setNotice(rewound.notice)
              if (rewound.droppedText !== undefined) replaceDraft(promptDraft(rewound.droppedText))
              if (!rewound.ok) return
              if (parsed.arg !== undefined && parsed.arg.trim() !== '') {
                void runTurn(parsed.arg)
              }
            })()
            return
          }
          case 'queue': {
            const action = parseQueueArg(parsed.arg)
            if (action.action === 'error') {
              setNotice(action.message)
              return
            }
            if (action.action === 'clear') {
              queueRef.current.items.length = 0
              setQueuedCount(0)
              setNotice('queue empty')
              return
            }
            if (action.action === 'drop') {
              const removed = removeAt(queueRef.current, action.index - 1)
              setQueuedCount(queueRef.current.items.length)
              setNotice(removed === undefined ? `unknown queue item ${action.index}` : formatQueue(queueRef.current))
              return
            }
            setNotice(formatQueue(queueRef.current))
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
                setPicker(sessions)
                setPickerIndex(0)
              })
            return
          }
          default:
            setNotice(`unknown command: /${parsed.name}`)
        }
      })
    },
    [applyResume, applyDiffView, closeDiff, commitRows, exit, followTranscript, liveEvents, replaceDraft, runTurn, syncTasks],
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
            const mail = await runtimeRef.current.store.peekAgentMail(
              runtimeRef.current.engine.session.id,
            )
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
          const fired = await fireDueJobs({
            store: createJsonCronStore(home !== undefined ? { home } : undefined),
            run: (job) => fireCronJob(runtimeRef.current, job),
          })
          if (!cancelled && fired.length > 0) {
            const last = fired[fired.length - 1]
            if (last) setNotice(`cron ${last.job.id} ${last.status}`)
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

  const promptActive = !ask && !picker
  const suggestions = promptActive && !askUserRef.current && !historySearch && !menuDismissed
    ? slashSuggestions(draft.text)
    : []
  const selectedCommand = suggestions[commandIndex]
  const searchQuery = historySearch?.query.toLowerCase()
  const searchMatches = searchQuery !== undefined
    ? historyRef.current.filter((text) => text.toLowerCase().includes(searchQuery)).reverse()
    : []
  const searchIndex = Math.min(historySearch?.index ?? 0, Math.max(0, searchMatches.length - 1))
  const searchMatch = searchMatches[searchIndex]
  const noticeLines = screenHeight !== undefined && notice ? wrapDisplayText(notice, size.columns) : []
  let panel: SessionPanel | undefined
  if (screenHeight !== undefined) {
    if (ask) {
      const child = permissionAskChildLabel(ask)
      panel = {
        key: `permission:${ask.id}`,
        title: `Allow ${ask.tool}?`,
        lines: wrapDisplayText(child ? `${child}\n${ask.message}` : ask.message, size.columns),
      }
    } else if (askUserRef.current) {
      const question = formatAskUserDialog(askUserRef.current.input)
      panel = { key: question, title: 'Question', lines: wrapDisplayText(question, size.columns) }
    } else if (picker) {
      panel = { key: 'resume', title: 'Resume session', lines: picker.map(resumePickerLabel), selected: pickerIndex }
    } else if (diffOpen && (diffLines || diffView)) {
      const lines = diffLines ?? (diffView ? formatDiffPanel(diffView, diffSelected) : [])
      panel = { key: `diff:${diffSelected}`, title: 'Changes', lines: wrapDisplayText(lines.join('\n'), size.columns) }
    } else if (notice && noticeLines.length > 1) {
      panel = { key: notice, title: 'Command output', lines: noticeLines }
    }
  }
  const currentPanel = panel && panelPage(panel, viewportHeight, panelOffset?.key === panel.key ? panelOffset.line : 0)
  const currentTranscript = screenHeight !== undefined && !panel
    ? transcriptPage({ rows, columns: size.columns, height: viewportHeight, anchor: transcriptAnchor, expandedIds })
    : undefined

  const handleInput = (input: string, key: Key) => {
    lastActivityAtRef.current = Date.now()
    if (key.ctrl && input === 'c') {
      exit()
      return
    }

    if ((key.pageUp || key.pageDown) && (currentPanel || currentTranscript)) {
      const direction = key.pageUp ? -1 : 1
      if (panel && currentPanel) {
        const step = Math.max(1, currentPanel.length - 1)
        if (picker && panel.selected !== undefined) {
          setPickerIndex((i) => Math.max(0, Math.min(picker.length - 1, i + direction * step)))
        } else {
          const line = Math.max(0, Math.min(currentPanel.lastOffset, currentPanel.start + direction * step))
          setPanelOffset({ key: panel.key, line })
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

    if (shouldToggleExpand(input, key) && !panel) {
      const id = selectedToolId(rows, selectedIndex) ?? lastToolId(rows)
      if (id !== undefined) setExpandedIds((prev) => toggleExpanded(prev, id))
      return
    }
    if (key.shift && (key.upArrow || key.downArrow) && !panel) {
      if (rows.length === 0) return
      const index = selectedIndex === undefined
        ? (key.upArrow ? rows.length - 1 : 0)
        : Math.max(0, Math.min(rows.length - 1, selectedIndex + (key.upArrow ? -1 : 1)))
      setSelectedIndex(index)
      if (currentTranscript && !currentTranscript.lines.some((line) => line.row === index)) {
        const selected = { row: index, line: 0 }
        setTranscriptAnchor(transcriptPage({
          rows, columns: size.columns, height: viewportHeight, anchor: selected, expandedIds,
        }).top)
      }
      return
    }

    if (key.escape) {
      if (picker && !askRef.current && !askUserRef.current) {
        setPicker(undefined)
        return
      }
      if (diffOpenRef.current && !askRef.current && !askUserRef.current) {
        closeDiff()
        return
      }
      if (panel && panel.key === notice && !askUserRef.current) {
        setNotice(undefined)
        setPanelOffset(undefined)
        return
      }
      const pending = askRef.current
      if (pending) pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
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

    if (key.tab && key.shift && !askRef.current && !askUserRef.current && !picker) {
      const next = cyclePermissionMode(runtimeRef.current.engine.session.permissionMode)
      if (next === runtimeRef.current.engine.session.permissionMode) return
      void runtimeRef.current.engine.setPermissionMode(next).then(() => {
        setMode(next)
        setNotice(`mode ${next}`)
      })
      return
    }

    if (askRef.current) {
      const answer = !key.ctrl && !key.meta ? keyToPermission(input) : undefined
      if (answer) askRef.current.resolve(answer)
      return
    }

    if (picker) {
      if (key.upArrow) {
        setPickerIndex((i) => Math.max(0, i - 1))
        return
      }
      if (key.downArrow) {
        setPickerIndex((i) => Math.min(picker.length - 1, i + 1))
        return
      }
      if (key.return) {
        const chosen = picker[pickerIndex]
        setPicker(undefined)
        if (chosen) void applyResume(chosen.id)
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
    estimatedTokens: lastAssembleInput,
    model: profile,
    compact: compactPolicyFromConfig(runtime.config.compact),
    usage: { input: lastAssembleInput },
  })
  const cwd = runtime.engine.session.job?.worktreePath ?? runtime.cwd
  const home = homedir()
  const displayPath = cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd
  const searching = historySearch !== undefined && promptActive && !askUserRef.current
  const bounded = screenHeight !== undefined
  const height = screenHeight ?? Infinity
  const composerViewport = bounded ? {
    columns: size.columns,
    bordered: height >= 11 && size.columns >= 8,
    maxRows: height >= 24 ? 5 : height >= 14 ? 3 : 1,
  } : undefined
  const menuRows = height >= 24 ? 5 : height >= 14 ? 2 : height >= 8 ? 1 : 0
  const menuStart = Math.max(0, commandIndex - menuRows + 1)
  const showAds = funding === 'included' && height >= 24 && !ask
  const taskSummary = height >= 20 ? agentTasks(tasks) : []
  const activeTask = taskSummary.find((task) => task.status === 'running') ?? taskSummary.at(-1)
  const activeTodo = height >= 20 ? (todos.find((todo) => todo.status === 'in_progress') ?? todos.at(-1)) : undefined
  const hint = searching ? '↑↓ select · Enter recall · Esc close'
    : selectedCommand ? '↑↓ select · Tab complete · Esc close'
    : currentPanel && currentPanel.lastOffset > 0 ? 'PgUp/PgDn page'
    : askUserRef.current ? 'Enter answer · Esc cancel'
    : transcriptAnchor ? 'PgUp/PgDn scroll · Ctrl+L latest · Shift+↑↓ select'
    : currentTranscript?.hasEarlier ? 'PgUp/PgDn scroll · Ctrl+J newline · Ctrl+R history'
    : `Ctrl+J newline · Ctrl+R history${busy ? ' · Esc stop' : ' · Shift+Tab permissions'}`

  return (
    <Box flexDirection="column" height={screenHeight} overflowY={bounded ? 'hidden' : 'visible'}>
      {height >= 8 ? (
        <Box marginBottom={bounded ? 0 : 1} flexShrink={0}>
          <Box flexShrink={0}><Text color="cyan" bold>Raven</Text></Box>
          <Box flexShrink={1}><Text dimColor wrap="truncate-middle">{`  ${displayPath}`}</Text></Box>
        </Box>
      ) : null}
      {bounded ? (
        <Box ref={viewportNode} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} overflowY="hidden">
          {panel && currentPanel && viewportHeight > 0 ? <PanelViewport panel={panel} page={currentPanel} /> : null}
          {currentTranscript ? <TranscriptViewport page={currentTranscript} selectedIndex={selectedIndex} /> : null}
        </Box>
      ) : (
        <>
          <Transcript rows={rows} expandedIds={expandedIds}
            {...(selectedIndex === undefined ? {} : { selectedIndex })} />
          {diffOpen && diffLines ? <DiffPanel lines={diffLines} />
            : diffOpen && diffView ? <DiffPanel view={diffView} selected={diffSelected} /> : null}
          <TodoPanel items={todos} />
          <ChildAgentList tasks={tasks} />
          {picker ? <ResumePicker sessions={picker} index={pickerIndex} /> : null}
          {ask ? <PermissionDialog event={ask} /> : null}
        </>
      )}
      <Box flexDirection="column" flexShrink={0}>
        {showAds ? (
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
        {activeTodo && !panel ? <Text dimColor wrap="truncate-end">{`Todo ${todos.length} · ${formatTodoLine(activeTodo)}`}</Text> : null}
        {activeTask && !panel ? <Text dimColor wrap="truncate-end">{formatChildAgentLine(activeTask)}</Text> : null}
        {notice && (!bounded || (!panel && height >= 8)) ? (
          <Text dimColor wrap={bounded ? 'truncate-end' : 'wrap'}>{bounded ? noticeLines[0] : notice}</Text>
        ) : null}
        {(busy || queuedCount > 0) && height >= 8 && !ask ? (
          <Text color="cyan" wrap="truncate-end">
            {busy ? (askUserRef.current ? 'Waiting for an answer' : 'Working…') : 'Queue'}
            {queuedCount > 0 ? `  ·  ${queuedCount} queued` : ''}
          </Text>
        ) : null}
        {ask && bounded ? (
          <Text color="yellow" wrap="truncate-end">{size.columns >= 48 ? PERMISSION_KEYS : 'y/n/a/i · Esc'}</Text>
        ) : (
          <Composer
            draft={searching ? promptDraft(historySearch.query) : draft}
            focused={promptActive}
            placeholder={searching ? 'Search previous prompts' : askUserRef.current ? 'Type an answer' : 'Ask Raven, or type / for commands'}
            {...(searching && height >= 10 ? { label: 'Prompt history' } : {})}
            {...(composerViewport ? { viewport: composerViewport } : {})}
          >
            {searching && height >= 5 ? (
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
        {height >= 3 ? (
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
        {height >= 7 && (promptActive || currentPanel) ? (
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
