/** Where the number ends: an extension ("ext. 12", "x12", "#12", ",12") or a second number. */
const NUMBER_END = /\s*(?:ext|x\s*\d|[#,;]|(?<=\d\D*)\+)/i
/** The trunk zero people write after a country code ("+44 (0)20"), never dialled with it. */
const TRUNK_ZERO = /\(0\)/

/**
 * A `tel:` link for a phone number as people write it ("+1 555 0100",
 * "(02) 1234-5678"): digits only, a leading plus kept, everything else
 * dropped. An extension is left out rather than glued to the number, which
 * would dial somebody else: the screens show the text next to the link.
 * Null when nothing dialable is left. Pure.
 */
export function telHref(phone: string | null | undefined): string | null {
  if (!phone) {
    return null
  }
  const trimmed = phone.trim().split(NUMBER_END, 1)[0] ?? ''
  const international = trimmed.startsWith('+')
  const digits = (international ? trimmed.replace(TRUNK_ZERO, '') : trimmed).replace(/\D/g, '')
  if (digits.length === 0) {
    return null
  }
  return `tel:${international ? '+' : ''}${digits}`
}
