/** When something happened, in milliseconds since 1970, so that the page and its Workers share one clock. */
export type Mark = readonly [name: string, at: number]
export const marks: Mark[] = []
/** What another Worker has noted. */
export function addMarks(others: readonly Mark[]): void {
  marks.push(...others)
}
export function mark(name: string): void {
  marks.push([name, performance.timeOrigin + performance.now()])
}
