/** What a call would cost more if the core worked on a copy of the window: in a memory of its own, or beside the tables. */
import { KernelPage } from "../runner/kernel-page.ts"
import type { TestRun } from "../runner/test-run.ts"

const SIZES = [16, 128, 1024, 4096, 65536] as const
interface Copied {
  readonly to: string
  readonly bytes: number
  /** Nanoseconds of one copy in and one out. */
  readonly ns: number
}
/** Runs in the page. */
function measure(sizes: readonly number[]): Copied[] {
  const PAGE_BYTES = 65536
  const BATCHES = 9
  const BATCH_MS = 12
  const window = new Uint8Array(new SharedArrayBuffer(2 * PAGE_BYTES)).fill(7)
  const own = new WebAssembly.Memory({ initial: 2, maximum: 2 })
  const tables = new WebAssembly.Memory({ initial: 256, maximum: 256, shared: true })
  const targets = {
    "own memory": new Uint8Array(own.buffer),
    "beside the tables": new Uint8Array(tables.buffer),
  }
  const copy = (bytes: Uint8Array, length: number, times: number): number => {
    const from = performance.now()
    for (let i = 0; i < times; i++) {
      // Another place each time, as calls have, so that no engine keeps the views.
      const at = 8 + (i & 7) * 8
      bytes.set(window.subarray(at, at + length), at)
      window.set(bytes.subarray(at, at + length), at)
    }
    return performance.now() - from
  }
  const timesFor = (bytes: Uint8Array, length: number): number => {
    let times = 64
    while (copy(bytes, length, times) < BATCH_MS) times *= 2
    return times
  }
  const one = (to: string, bytes: Uint8Array, length: number): Copied => {
    const times = timesFor(bytes, length)
    const all = Array.from({ length: BATCHES }, () => copy(bytes, length, times) / times).sort(
      (a, b) => a - b,
    )
    return { to, bytes: length, ns: all[BATCHES >> 1]! * 1e6 }
  }
  return Object.entries(targets).flatMap(([to, bytes]) => sizes.map((size) => one(to, bytes, size)))
}
/** Asked for with `lanes ENGINE new copies`. */
export async function measureCopies(run: TestRun): Promise<void> {
  const page = await KernelPage.open(run)
  const all = await page.tab.evaluate(measure, SIZES)
  const rows = all.map(
    ({ to, bytes, ns }) =>
      `${to.padEnd(18)} ${String(bytes).padStart(6)} bytes ${ns.toFixed(0).padStart(7)} ns`,
  )
  run.note(["a copy in and one out"].concat(rows).join("\n"))
}
