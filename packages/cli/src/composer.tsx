import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { graphemeAt, type PromptDraft } from './prompt-editor'
import { composerWindow } from './terminal-layout'

export function Composer(props: {
  draft: PromptDraft
  label?: string
  placeholder: string
  focused: boolean
  viewport?: { columns: number; maxRows: number; bordered: boolean }
  children?: ReactNode
}) {
  const { text, cursor } = props.draft
  const viewport = props.viewport
  if (viewport) {
    const promptWidth = viewport.columns - (viewport.bordered ? 4 : 0)
    const marker = promptWidth >= 3 ? '› ' : ''
    const lines = composerWindow(text, cursor, promptWidth - marker.length, viewport.maxRows)
    return (
      <Box flexDirection="column" borderStyle={viewport.bordered ? 'single' : undefined}
        borderColor={props.focused ? 'cyan' : 'gray'} paddingX={viewport.bordered ? 1 : 0}>
        {props.label ? <Text color="cyan" wrap="truncate-end">{props.label}</Text> : null}
        {lines.map((line, index) => {
          const character = line.cursor === undefined ? '' : graphemeAt(line.text, line.cursor)
          return (
            <Text key={index} wrap="truncate-end">
              <Text color="cyan">{index === 0 ? marker : ' '.repeat(marker.length)}</Text>
              {line.cursor !== undefined && props.focused ? (
                <>
                  {line.text.slice(0, line.cursor)}
                  <Text inverse>{character || ' '}</Text>
                  {line.text.slice(line.cursor + character.length)}
                </>
              ) : line.text || ' '}
              {!text && props.focused && viewport.maxRows > 0 ? <Text dimColor>{props.placeholder}</Text> : null}
            </Text>
          )
        })}
        {props.children}
      </Box>
    )
  }
  const character = graphemeAt(text, cursor)
  const cursorText = character && character !== '\n' ? character : ' '
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={props.focused ? 'cyan' : 'gray'} paddingX={1}>
      {props.label ? <Text color="cyan">{props.label}</Text> : null}
      <Box flexDirection="row">
        <Text color="cyan">{'› '}</Text>
        <Box flexGrow={1} flexShrink={1}>
          {!props.focused ? <Text>{text}</Text> : (
            <Text>
              {text.slice(0, cursor)}
              <Text inverse>{cursorText}</Text>
              {text.slice(cursor + (cursorText === character ? character.length : 0))}
              {!text ? <Text dimColor>{props.placeholder}</Text> : null}
            </Text>
          )}
        </Box>
      </Box>
      {props.children}
    </Box>
  )
}
