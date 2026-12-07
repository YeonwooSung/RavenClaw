export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = 'name' in error ? String((error as { name: unknown }).name) : ''
  return name === 'AbortError' || name === 'DOMException'
}

export function abortTurn(controller: AbortController): void {
  if (!controller.signal.aborted) controller.abort('interrupt')
}

export class DontAskPromptDismissed extends Error {
  constructor() {
    super('Permission mode changed to dontAsk. The question was dismissed. Continue using the current permissions.')
  }
}

export async function runPrompt<T>(
  signal: AbortSignal,
  dontAsk: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!dontAsk) return run(signal)
  if (dontAsk.aborted) throw new DontAskPromptDismissed()
  const promptSignal = AbortSignal.any([signal, dontAsk])
  let dismiss!: () => void
  const dismissed = new Promise<never>((_, reject) => {
    dismiss = () => reject(new DontAskPromptDismissed())
    dontAsk.addEventListener('abort', dismiss, { once: true })
  })
  try {
    const result = Promise.resolve().then(() => {
      if (dontAsk.aborted) throw new DontAskPromptDismissed()
      return run(promptSignal)
    })
    return await Promise.race([dismissed, result])
  } finally {
    dontAsk.removeEventListener('abort', dismiss)
  }
}

export async function nextOrAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<IteratorResult<T> | 'aborted'> {
  if (signal.aborted) return 'aborted'
  return await new Promise((resolve, reject) => {
    const onAbort = () => resolve('aborted')
    signal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
