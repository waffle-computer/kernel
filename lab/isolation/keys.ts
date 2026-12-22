/** Keys on a terminal, for `delays.ts` and `turns.ts`. */
export enum Way {
  /** The page writes it into the tables, and looks there for the answer. */
  TABLES = "pageKey",
  /** The page sends it to the program's Worker, which sends the answer back. So the prototype does it. */
  MESSAGES = "key",
}
/** For `evaluate` in the page. */
export const typing = (way: Way): string => `(${keys})("${way}")`
/** Runs in the page. Each key waits for the one before, and at least 25 ms after it. */
async function keys(way: string): Promise<number[]> {
  const COUNT = 50
  const EVERY_MS = 25
  const GIVE_UP_MS = 6000
  const { lab } = globalThis as unknown as { lab(op: string): Promise<void> }
  const times: number[] = []
  const end = performance.now() + GIVE_UP_MS
  for (let i = 0; i < COUNT && performance.now() < end; i++) {
    await new Promise((resolve) => setTimeout(resolve, EVERY_MS))
    const sent = performance.now()
    const back = await Promise.race([lab(way).then(() => true), new Promise((resolve) => setTimeout(resolve, GIVE_UP_MS))])
    times.push(performance.now() - sent)
    if (!back) break
  }
  return times
}
const at = (sorted: readonly number[], share: number): string => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!.toFixed(1)
export function summary(times: readonly number[]): string {
  const sorted = times.toSorted((a, b) => a - b)
  return `median ${at(sorted, 0.5)} | p95 ${at(sorted, 0.95)} | worst ${at(sorted, 1)} | ${sorted.length} keys`
}
