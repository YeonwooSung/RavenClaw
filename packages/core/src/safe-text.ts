/** Control, format (bidirectional, zero-width), surrogate and line separator characters, and spaces that look like others. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|(?! )\p{Zs}/gu

const NAME_CHARS = 80
const LISTED_NAMES = 6

/** Text that a project chose, made safe to print: it cannot move the cursor, hide or reorder characters. */
export function safeText(text: string): string {
  return text.replace(UNSAFE, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`)
}

/** `safeText` for one name in a sentence: also clipped. */
export function safeName(name: string): string {
  // Clipped before escaping as well, so that a huge name costs nothing.
  const text = safeText(name.slice(0, NAME_CHARS))
  return name.length > NAME_CHARS || text.length > NAME_CHARS * 2 ? `${text.slice(0, NAME_CHARS)}…` : text
}

/** The first names, then how many more there are. */
export function safeNames(names: readonly string[]): string {
  const rest = names.length - LISTED_NAMES
  return [...names.slice(0, LISTED_NAMES).map(safeName), ...(rest > 0 ? [`and ${rest} more`] : [])].join(', ')
}
