import { Box, Text } from 'ink'

export interface SessionPanel {
  key: string
  title: string
  lines: readonly string[]
  selected?: number
}

export function panelPage(panel: SessionPanel, height: number, offset: number) {
  const length = Math.max(0, height - 1)
  const lastOffset = Math.max(0, panel.lines.length - length)
  const start = panel.selected === undefined
    ? Math.min(lastOffset, offset)
    : Math.max(0, Math.min(lastOffset, panel.selected - length + 1))
  return { start, length, lastOffset, lines: panel.lines.slice(start, start + length) }
}

export function PanelViewport(props: {
  panel: SessionPanel
  page: ReturnType<typeof panelPage>
}) {
  const { panel, page } = props
  const position = page.lastOffset > 0 && page.length > 0
    ? `  ${page.start + 1}–${page.start + page.lines.length}/${panel.lines.length}`
    : ''
  return (
    <Box flexDirection="column">
      <Text bold color="cyan" wrap="truncate-end">{panel.title}{position}</Text>
      {page.lines.map((line, index) => {
        const selected = page.start + index === panel.selected
        const prefix = panel.selected === undefined ? '' : selected ? '› ' : '  '
        return (
          <Text key={index} inverse={selected || line.startsWith('>')} wrap="truncate-end">
            {prefix}{line || ' '}
          </Text>
        )
      })}
    </Box>
  )
}
