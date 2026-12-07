import { Box, Text } from 'ink'
import type { PendingAskAnswer, StreamEvent } from '@ravenclaw/core'
import { displayText } from './terminal-layout'

export type PermissionAsk = Extract<StreamEvent, { type: 'permission_ask' }>
export const PERMISSION_KEYS = 'y allow   n deny   a always   i skip   esc abort'
export const PERMISSION_KEYS_ONCE = 'y allow once   n deny   i skip   esc abort'

export function permissionAskChildLabel(event: PermissionAsk): string | undefined {
  return event.childSessionId ? `child ${event.childSessionId}` : undefined
}

export function permissionAskDetails(event: PermissionAsk): string {
  const { input } = event
  const command = event.tool === 'Bash' && input && typeof input === 'object' &&
    'command' in input && typeof input.command === 'string' ? input.command : undefined
  return [permissionAskChildLabel(event), event.message, command].filter(Boolean).join('\n')
}

export function PermissionDialog(props: { event: PermissionAsk }) {
  return (
    <Box flexDirection="column" borderStyle="single" paddingX={1}>
      <Text bold>Allow {props.event.tool}?</Text>
      <Text>{displayText(permissionAskDetails(props.event))}</Text>
      <Text dimColor>{props.event.allowOnce ? PERMISSION_KEYS_ONCE : PERMISSION_KEYS}{'   / mode'}</Text>
    </Box>
  )
}

export function keyToPermission(
  input: string,
): PendingAskAnswer | undefined {
  if (input === 'y' || input === 'Y') return 'allow'
  if (input === 'n' || input === 'N') return 'deny'
  if (input === 'a' || input === 'A') return 'allow_always'
  if (input === 'i' || input === 'I') return 'ignored'
  return undefined
}
