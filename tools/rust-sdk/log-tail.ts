/** Enough of a command's last output to see where it was, without flooding a CI log. */
export const LOG_TAIL_CHARS = 16 * 1024

/** `text`, or its last `LOG_TAIL_CHARS` characters under a line that says what was cut. */
export function logTail(text: string): string {
  if (text.length <= LOG_TAIL_CHARS) return text
  return `[last ${LOG_TAIL_CHARS} of ${text.length} characters]\n${text.slice(-LOG_TAIL_CHARS)}`
}
