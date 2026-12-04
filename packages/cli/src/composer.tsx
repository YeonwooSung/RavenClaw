import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { graphemeAt, type PromptDraft } from './prompt-editor'

export function Composer(props: {
  draft: PromptDraft
  label?: string
  placeholder: string
  focused: boolean
  children?: ReactNode
}) {
  const { text, cursor } = props.draft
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
