// Some providers reject a lone half of a surrogate pair, so a cut next to one leaves both halves out.

/** At most the first `max` characters. */
export function headOf(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, Math.max(0, max)).replace(/[\uD800-\uDBFF]$/, '')
}

/** At most the last `max` characters. */
export function tailOf(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - Math.max(0, max)).replace(/^[\uDC00-\uDFFF]/, '')
}
