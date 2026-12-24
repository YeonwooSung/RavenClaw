import { createInterface } from 'node:readline'
import {
  composerLine,
  createOpenTuiView,
  permissionPromptLines,
} from '@ravenclaw/tui-opentui'
import {
  createJsonCronStore,
  DEFAULT_SYNTAX_THEME,
  fireDueJobs,
  parseLoopArg,
  startLoop,
  takeLoopTurn,
  formatLoopStatus,
  shouldAdvanceLoop,
  maybePruneSkillsOnIdle,
  runFollowupAfterSubmit,
  type RoundEnd,
  createSecondAbortGate,
  formatKilledBackgroundNotice,
  type ConfigFlags,
  type PendingAskAnswer,
  type ProjectTrust,
  type StreamEvent,
  type SyntaxTheme,
} from '@ravenclaw/core'
import { formatBranchList } from './branch-cmd'
import { handleSlashCommand } from './commands'
import { verificationNotice } from './verification-notice'
import { fireCronJob } from './cron-fire'
import { formatSkillPruneResult } from './skills-list'
import { resumeRuntime, type CliRuntime } from './engine'
import { dispatchSharedSlash } from './slash/dispatch'
import { collectUserImages, readClipboardImage } from './image-paste'
import { parseBangLine, runBangCommand } from './bash-line'
import { appendPrompt } from './prompt-history'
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
import {
  formatDiffPanel,
  loadGitDiff,
  loadSessionDiff,
  parseDiffArg,
  type GitDiffView,
} from './diff-cmd'
import { formatAskUserDialog, parseAskUserAnswer } from './ask-host'
import { loadIncludedDockLines } from './included-ads'
import { formatResumeHint, formatResumeSessionLine } from './resume'
import { formatStatusLine, shortSessionId } from './status-line'
import { colorTerminalCode } from './syntax-highlight'

const CODE_RENDERERS: Record<SyntaxTheme, (text: string) => string> = {
  dark: (text) => colorTerminalCode(text, 'dark'),
  light: (text) => colorTerminalCode(text, 'light'),
  off: (text) => colorTerminalCode(text, 'off'),
}

export interface OpenTuiAppIo {
  input?: AsyncIterable<string>
  write?: (chunk: string) => void
  color?: boolean
  resumeRuntime?: (runtime: CliRuntime, sessionId: string) => Promise<CliRuntime>
  openNewSession?: (runtime: CliRuntime) => Promise<CliRuntime>
  loadGitDiff?: (cwd: string, trust?: ProjectTrust) => GitDiffView
  resumeFlags?: Pick<ConfigFlags, 'provider' | 'bare'>
}

export async function runOpenTuiApp(
  runtime: CliRuntime,
  io: OpenTuiAppIo = {},
): Promise<number> {
  const write = io.write ?? ((chunk: string) => {
    process.stdout.write(chunk)
  })
  const resume = io.resumeRuntime ?? resumeRuntime
  const readDiff = io.loadGitDiff ?? loadGitDiff
  let diffOpen = false
  let diffSelected = 0
  const { input, close } = openInput(io.input)
  const readLine = lineReader(input)
  const view = createOpenTuiView()
  const color = io.color ?? (io.write === undefined && process.stdout.isTTY &&
    process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb')
  let current = runtime
  let interrupted = false
  const abortGate = createSecondAbortGate()
  const interrupt = () => {
    interrupted = true
    current.engine.abort('interrupt')
    close()
  }

  const writeDiffPanel = () => {
    const writePanel = () => {
      if (current.engine.session.job) {
        const panel = loadSessionDiff(current.engine.session, current.cwd, current.projectTrust)
        if (panel.kind === 'job') {
          write(`${panel.lines.join('\n')}\n`)
          return
        }
      }
      const next = readDiff(current.cwd, current.projectTrust)
      if (next.kind === 'files') {
        diffSelected = Math.min(diffSelected, Math.max(0, next.files.length - 1))
      }
      write(`${formatDiffPanel(next, diffSelected).join('\n')}\n`)
    }
    if (current.engine.maybeFinishRewindReset) {
      void current.engine.maybeFinishRewindReset().then(writePanel)
      return
    }
    writePanel()
  }

  const flush = () => {
    const theme = current.config.syntaxTheme ?? DEFAULT_SYNTAX_THEME
    const lines = view.lines(color ? CODE_RENDERERS[theme] : undefined)
    if (lines.length === 0) return
    write(`${lines.join('\n')}\n`)
  }

  const renderEvent = (event: StreamEvent) => {
    view.apply(event)
    flush()
  }

  const switchToDontAsk = async (line: string): Promise<boolean> => {
    const parsed = handleSlashCommand(line)
    if (parsed.type === 'prompt' || parsed.name !== 'mode' || parsed.arg?.trim().toLowerCase() !== 'dontask') return false
    await current.engine.setPermissionMode('dontAsk')
    write('mode dontAsk\n')
    return true
  }

  const bindHosts = () => {
    current.ask.bind(async (event, signal) => {
      for (const line of permissionPromptLines(event)) write(`${line}\n`)
      write('/mode dontAsk to dismiss the prompt\n')
      while (true) {
        if (signal.aborted) throw abortError()
        const answer = await readLine(signal)
        if (answer === undefined || signal.aborted) throw abortError()
        if (await switchToDontAsk(answer)) return 'ignored'
        const parsed = parsePermissionAnswer(answer)
        if (parsed !== undefined && !(parsed === 'allow_always' && event.allowOnce)) return parsed
      }
    })
    current.askQuestions?.bind(async (input, signal) => {
      write(`${formatAskUserDialog(input)}\n`)
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const line = await readLine(signal)
      if (line === undefined || signal.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      }
      if (await switchToDontAsk(line)) throw abortError()
      return parseAskUserAnswer(input, line)
    })
  }

  const replayPending = async () => {
    try {
      for await (const ev of current.engine.replayPendingAsks()) {
        renderEvent(ev)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      write(`${message}\n`)
    }
  }

  bindHosts()
  if (runtime.status !== undefined && runtime.status !== '') {
    write(`${runtime.status}\n`)
  }

  const queue = createMessageQueue()
  let turnBusy = false
  // Cancels (/stop, a /clear that was not refused) and an in-flight resume stop a pending follow-up.
  let cancels = 0
  let clearing: Promise<void> | undefined
  let resuming = false
  let draft = ''
  let loopState: import('@ravenclaw/core').LoopState | null = null

  const runTurn = async (text: string) => {
    if (interrupted) return
    if (turnBusy) {
      const n = enqueue(queue, text)
      write(`queued (${n})\n`)
      return
    }
    current.engine.bindDrainQueued(() => dequeue(queue))
    turnBusy = true
    const expanded = expandMentions(text, current.cwd)
    appendPrompt(text, current.config.home)
    view.append(`you  ${text}`)
    flush()
    let advanceLoop = false
    let refused = false
    // A resume can replace `current` while this turn is running.
    const { engine, store } = current
    const showEnd = (end: RoundEnd) => {
      view.apply({ type: 'round_end', end })
      flush()
      advanceLoop = shouldAdvanceLoop(end.reason)
      refused = end.reason === 'rewind_pending'
    }
    try {
      const payload = collectUserImages(expanded.text, current.cwd, readClipboardImage)
      const queued =
        typeof payload === 'string'
          ? { text: payload, turnPolicy: 'queue' as const }
          : { ...payload, turnPolicy: 'queue' as const }
      const beforeLastEnd = engine.session.lastEnd
      const cancelsAtStart = cancels
      const gen = engine.submitMessage(queued)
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
              store,
              sessionId: engine.session.id,
              beforeLastEnd,
              shouldRun: async () => {
                await clearing
                if (interrupted || resuming || current.engine !== engine) return 'detached'
                return cancels === cancelsAtStart ? 'run' : 'cancelled'
              },
              onStart: (followup) => {
                view.append(`you  ${followup}`)
                flush()
              },
              onEvent: renderEvent,
              onEnd: showEnd,
            })
          }
          break
        }
        renderEvent(next.value)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      view.append(`error  ${message}`)
      flush()
      loopState = null
    } finally {
      turnBusy = false
      const stuck = refused && current.engine === engine
      const leftover = stuck ? [] : current.engine.drainSteering()
      if (stuck) {
        // Anything started now would be refused too, so the queue and mail wait.
        loopState = null
        if (draft === '' && text !== '[mailbox]') draft = text
      } else if (leftover.length > 0) void runTurn(leftover.join('\n'))
      else {
        const queued = dequeue(queue)
        if (queued !== undefined) void runTurn(queued)
        else if (advanceLoop) {
          const looped = takeLoopTurn(loopState)
          loopState = looped.next
          if (looped.prompt !== undefined) void runTurn(looped.prompt)
        } else {
          loopState = null
          void current.store.peekAgentMail(current.engine.session.id).then((mail) => {
            if (mail.length > 0) void runTurn('[mailbox]')
          })
        }
      }
    }
    write(`${statusLine(current)}\n`)
  }

  const writeIncludedAds = async (runtime: CliRuntime) => {
    if (runtime.engine.session.funding !== 'included') return
    const lines = await loadIncludedDockLines({
      enabled: true,
      feedUrl: runtime.config.ads.feedUrl,
      sessionId: runtime.engine.session.id,
      hasPaidCapacityPlan: runtime.hasPaidCapacityPlan === true,
      width: process.stdout.columns || 80,
      height: process.stdout.rows || 24,
    })
    if (lines.length > 0) write(`${lines.join('\n')}\n`)
  }

  let lastActivityAt = Date.now()
  let cronInflight = false
  const cronTimer = setInterval(() => {
    if (cronInflight) return
    cronInflight = true
    void (async () => {
      try {
        const home = current.config.home
        if (!turnBusy) {
          const { session } = current.engine
          const mail = session.job?.pendingResetSha === undefined ? await current.store.peekAgentMail(session.id) : []
          if (mail.length > 0) void runTurn('[mailbox]')
          try {
            await current.store.renewSessionLock(current.engine.session.id, current.lockHolderId)
          } catch {
            // idle renew is best-effort
          }
          try {
            const idle = maybePruneSkillsOnIdle({
              cwd: current.cwd,
              ...(home !== undefined ? { home } : {}),
              lastActivityAt,
            })
            if (idle.ran && (idle.result.stale.length > 0 || idle.result.archived.length > 0)) {
              write(`${formatSkillPruneResult(idle.result)}\n`)
            }
          } catch {
            // prune is best-effort
          }
        }
        const warnings = new Set<string>()
        const fired = await fireDueJobs({
          store: createJsonCronStore(home !== undefined ? { home } : undefined),
          run: (job) => fireCronJob(current, job, { warn: (message) => warnings.add(message) }),
        })
        if (fired.length > 0) {
          const last = fired[fired.length - 1]
          if (last) write(`${[`cron ${last.job.id} ${verificationNotice(last.job.lastError) ?? last.status}`, ...warnings].join('\n')}\n`)
        }
      } catch {
        // ticker must not take down the live session
      } finally {
        cronInflight = false
      }
    })()
  }, 15_000)

  if (!io.input) process.once('SIGINT', interrupt)
  try {
    await writeIncludedAds(current)
    await replayPending()
    while (!interrupted) {
      if (diffOpen) writeDiffPanel()
      write(`${composerLine(draft)}\n`)
      const line = await readLine()
      if (line === undefined) break
      const restored = draft
      draft = ''
      lastActivityAt = Date.now()

      const parsed = handleSlashCommand(line)
      if (parsed.type === 'prompt') {
        if (parsed.text === '') {
          if (restored !== '') {
            await runTurn(restored)
            continue
          }
          if (!readClipboardImage()) continue
          await runTurn('')
          continue
        }
        const bang = parseBangLine(parsed.text)
        if (bang.kind === 'bash') {
          const result = runBangCommand(bang.command, current.cwd)
          write(`${result.text || `exit ${result.code}`}\n`)
          continue
        }
        await runTurn(parsed.text)
        continue
      }

      if (parsed.name === 'quit') break
      const shared = await dispatchSharedSlash(parsed, {
        runtime: () => current,
        notice: (text) => {
          write(`${text}\n`)
        },
        onBranched(messages) {
          write(`${formatBranchList(messages)}\n`)
        },
        runTurn,
        writeOsc52: (text) => {
          write(text)
        },
      })
      if (shared === 'handled') continue
      switch (parsed.name) {
        case 'stop': {
          const wasLive = current.engine.liveTurnId() !== null
          cancels++
          current.engine.abort('cancel')
          if (abortGate.press() === 'kill_all') {
            const killed = current.engine.tasks.killAll()
            write(`${formatKilledBackgroundNotice(killed.length)}\n`)
          } else {
            const tree = await current.engine.whenTreeStop()
            write(
              wasLive || tree.descendantWork || tree.thisSessionWork
                ? 'stopped\n'
                : 'nothing to stop\n',
            )
          }
          continue
        }
        case 'clear': {
          try {
            const clear = current.engine.clearKeepId()
            clearing = clear.then((done) => { if (done.ok) cancels++ }, () => undefined)
            const result = await clear
            if (!result.ok) {
              write(`${result.notice}\n`)
              continue
            }
            view.reset()
            write(`cleared session ${shortSessionId(current.engine.session.id)}\n`)
            await writeIncludedAds(current)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            write(`${message}\n`)
          }
          continue
        }
        case 'loop': {
          const action = parseLoopArg(parsed.arg)
          if (action.action === 'error') {
            write(`${action.message}\n`)
            continue
          }
          if (action.action === 'stop') {
            loopState = null
            write('loop stopped\n')
            continue
          }
          if (action.action === 'status') {
            write(`${formatLoopStatus(loopState)}\n`)
            continue
          }
          loopState = startLoop(action.times, action.prompt)
          const first = takeLoopTurn(loopState)
          loopState = first.next
          if (first.prompt !== undefined) void runTurn(first.prompt)
          continue
        }
        case 'diff': {
          const action = parseDiffArg(parsed.arg)
          if (action.action === 'error') {
            write(`${action.message}\n`)
            continue
          }
          if (action.action === 'close' || (action.action === 'toggle' && diffOpen)) {
            diffOpen = false
            write('diff closed\n')
            continue
          }
          if (action.action === 'select') diffSelected = action.index
          diffOpen = true
          writeDiffPanel()
          continue
        }
        case 'retry': {
          const rewound = await current.engine.rewindLast()
          write(`${rewound.notice}\n`)
          if (rewound.droppedText !== undefined) draft = rewound.droppedText
          if (!rewound.ok) continue
          if (parsed.arg !== undefined && parsed.arg.trim() !== '') {
            await runTurn(parsed.arg)
            continue
          }
          continue
        }
        case 'queue': {
          const action = parseQueueArg(parsed.arg)
          if (action.action === 'error') {
            write(`${action.message}\n`)
            continue
          }
          if (action.action === 'clear') {
            clearQueue(queue)
            write('queue empty\n')
            continue
          }
          if (action.action === 'drop') {
            const removed = removeAt(queue, action.index - 1)
            write(`${removed === undefined ? `unknown queue item ${action.index}` : formatQueue(queue)}\n`)
            continue
          }
          if (action.action === 'edit') {
            if (action.text === undefined) {
              write('usage: /queue edit <n> <text>\n')
            } else if (beginQueueEdit(queue, action.index - 1) === undefined) {
              write(`unknown queue item ${action.index}\n`)
            } else {
              finishQueueEdit(queue, action.text)
              write(`${formatQueue(queue)}\n`)
            }
            continue
          }
          write(`${formatQueue(queue)}\n`)
          continue
        }
        case 'bash': {
          if (parsed.arg === undefined || parsed.arg.trim() === '') {
            write('usage: /bash <cmd>\n')
            continue
          }
          const result = runBangCommand(parsed.arg, current.cwd)
          write(`${result.text || `exit ${result.code}`}\n`)
          continue
        }
        case 'resume': {
          if (parsed.arg !== undefined) {
            try {
              resuming = true
              current = await resume(current, parsed.arg).finally(() => {
                resuming = false
              })
              bindHosts()
              write(`${[`resumed ${shortSessionId(parsed.arg)}`, current.status].filter(Boolean).join('\n')}\n`)
              await writeIncludedAds(current)
              await replayPending()
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              write(`${message}\n`)
            }
            continue
          }
          const sessions = await current.store.listSessions({
            cwd: current.cwd,
            limit: 20,
          })
          if (sessions.length === 0) {
            write('no sessions to resume\n')
            continue
          }
          write(`${sessions.map(formatResumeSessionLine).join('\n')}\n`)
          continue
        }
        case 'logs':
        case 'terminal':
        case 'subagents':
          write(`The /${parsed.name} pane is available in the default Ink TUI.\n`)
          continue
        default:
          write(`unknown command: /${parsed.name}\n`)
      }
    }
  } finally {
    if (!io.input) process.off('SIGINT', interrupt)
    clearInterval(cronTimer)
    close()
    await current.engine.close()
  }
  write(formatResumeHint(current.engine.session.id, 'opentui', io.resumeFlags))
  return 0
}

function openInput(source?: AsyncIterable<string>): {
  input: AsyncIterable<string>
  close: () => void
} {
  if (source) return { input: source, close() {} }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  return { input: rl, close: () => rl.close() }
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}

function parsePermissionAnswer(line: string): PendingAskAnswer | undefined {
  const key = line.trim().toLowerCase()
  if (key === 'y' || key === 'yes' || key === 'allow') return 'allow'
  if (key === 'n' || key === 'no' || key === 'deny') return 'deny'
  if (key === 'a' || key === 'always' || key === 'allow_always') return 'allow_always'
  if (key === 'i' || key === 'skip' || key === 'ignored') return 'ignored'
  return undefined
}

function lineReader(source: AsyncIterable<string>): (signal?: AbortSignal) => Promise<string | undefined> {
  const iterator = source[Symbol.asyncIterator]()
  let pending: Promise<IteratorResult<string>> | undefined
  return async (signal) => {
    if (signal?.aborted) return undefined
    const read = pending ??= iterator.next()
    let onAbort: (() => void) | undefined
    const cancelled = signal && new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    const next = await (cancelled ? Promise.race([read, cancelled]) : read).finally(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    })
    if (!next) return undefined
    if (pending === read) pending = undefined
    return next.done ? undefined : next.value
  }
}

function statusLine(runtime: CliRuntime): string {
  return formatStatusLine({
    model: runtime.engine.session.model,
    mode: runtime.engine.session.permissionMode,
    usage: runtime.engine.session.usage,
    sessionId: runtime.engine.session.id,
  })
}
