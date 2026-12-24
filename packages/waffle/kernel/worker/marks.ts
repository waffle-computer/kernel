import { sharedNow } from "../../store/clock.ts"

/** When something happened, on the clock that the page and its Workers share. What comes before a Worker knows that clock may be a little off. */
export type Mark = readonly [name: string, at: number]
export const marks: Mark[] = []
/** What another Worker has noted. */
export function addMarks(others: readonly Mark[]): void {
  marks.push(...others)
}
export function mark(name: string): void {
  marks.push([name, sharedNow()])
}
