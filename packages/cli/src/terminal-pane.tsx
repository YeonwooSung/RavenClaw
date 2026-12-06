import { useCallback, useEffect, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import type { InteractiveTerminal, OpenTerminal, TerminalScreen } from './interactive-terminal'

export function useTerminalPane(open: OpenTerminal) {
  const terminal = useRef<InteractiveTerminal | undefined>(undefined)
  const lease = useRef<object | undefined>(undefined)
  const [visible, setVisible] = useState(false)
  const [screen, setScreen] = useState<TerminalScreen>()
  const dispose = useCallback(() => {
    lease.current = undefined
    const current = terminal.current
    terminal.current = undefined
    current?.close()
  }, [])
  useEffect(() => dispose, [dispose])

  const close = useCallback(() => {
    dispose()
    setScreen(undefined)
    setVisible(false)
  }, [dispose])

  const show = useCallback((cwd: string, columns: number, rows: number) => {
    if (!terminal.current) {
      const owner = {}
      lease.current = owner
      try {
        terminal.current = open({
          cwd, columns, rows,
          onScreen(frame) {
            if (lease.current === owner) setScreen(frame)
          },
        })
      } catch (error) {
        lease.current = undefined
        throw error
      }
    }
    setVisible(true)
  }, [open])
  const hide = useCallback(() => setVisible(false), [])

  return { terminal, visible, screen, show, close, hide }
}

export function TerminalPane(props: { screen: TerminalScreen | undefined; focused: boolean; height: number }) {
  const { screen, focused, height } = props
  const title = screen?.exitCode !== undefined ? `Terminal · exit ${screen.exitCode}`
    : focused ? 'Terminal · focused' : 'Terminal'
  return (
    <Box flexDirection="column">
      <Text bold color="cyan" wrap="truncate-end">{title}</Text>
      {screen?.lines.slice(0, Math.max(0, height - 1)).map((line, index) => {
        const cursor = focused && screen.cursor?.row === index ? screen.cursor : undefined
        return (
          <Text key={index} wrap="truncate-end">
            {cursor ? (
              <>{line.slice(0, cursor.start)}<Text inverse>{line.slice(cursor.start, cursor.end) || ' '}</Text>{line.slice(cursor.end)}</>
            ) : line || ' '}
          </Text>
        )
      })}
    </Box>
  )
}
