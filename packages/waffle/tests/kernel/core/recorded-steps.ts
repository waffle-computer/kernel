/** One seed per line and one digest for each 100 steps, including dispatches, answers,
 * handled signals, wakeups, guest outputs and regular samples of the compared tables.
 * See recorded-steps.test.ts for examples and beside-disk.ts for checks after reopening a volume.
 */
import { comparedWords, rulesFor, type Tables } from "../compared-tables.ts"
import { digestOfText, digestOfWords, lettersOf, mixed, sumOfText } from "../compare/look/bytes.ts"
import type { Side } from "./together.ts"

const INTERVAL = 100
export const RECORDED_STEPS = 1000
export type History = readonly string[]

export function histories(expected: number, records: readonly string[]): readonly History[] {
  if (records.length !== expected) throw new Error(`expected ${expected} histories`)
  return records.map((row, index) => {
    const groups = row.match(/[0-9a-f]{8}/g)
    if (!groups || groups.length * INTERVAL !== RECORDED_STEPS || groups.join("") !== row)
      throw new Error(`incomplete history for seed ${index + 1}`)
    return groups
  })
}

/** A program can issue a call during a disk save, or resume a call issued on an earlier turn. */
export class Dispatches {
  readonly calls: string[] = []
  readonly touched = new Map<number, WebAssembly.Memory>()

  clear(): void {
    this.calls.length = 0
    this.touched.clear()
  }

  call(
    slot: number,
    name: string,
    args: readonly number[],
    detail: string,
    memory: WebAssembly.Memory,
  ): void {
    this.calls.push(`${slot} ${name}(${args.join()})${detail ? " " + detail : ""}`)
    this.touched.set(slot, memory)
  }

  outputs(): readonly (readonly [number, string])[] {
    return Array.from(
      this.touched,
      ([slot, memory]) => [slot, digestOfWords(new Int32Array(memory.buffer))] as const,
    )
  }
}

/** Identify each nonzero kernel word by table, row and offset. Appending a zero field
 * should not change the history of every table that follows it. */
export function kernelDigest(kernel: Int32Array, rules: ReturnType<typeof rulesFor>): string {
  let sum = sumOfText("kernel")
  for (const { name, of, from, rows, words } of rules) {
    if (of !== "kernel") continue
    const table = sumOfText(name)
    for (let i = 0; i < rows * words; i++) {
      const value = kernel[from + i]!
      if (value === 0) continue
      const row = mixed(table, Math.floor(i / words))
      sum = mixed(mixed(sum, mixed(row, i % words)), value)
    }
  }
  return lettersOf(sum)
}

export function tableDigests(tables: Tables): readonly string[] {
  const { kernel, store, watches } = comparedWords(tables)
  const state = kernelDigest(kernel, rulesFor(tables))
  return [state, digestOfWords(store)].concat(watches.map(digestOfWords))
}

/** Receives one complete interval before the next one begins. */
export type NoteInterval = (
  seed: number,
  first: number,
  expected: string,
  digest: string,
  events: readonly string[],
) => void

export class RecordedSteps {
  private readonly events: string[] = []
  private count = 0

  constructor(
    private readonly history: History,
    private readonly seed: number,
    private readonly note?: NoteInterval,
  ) {}

  check(
    action: string,
    answer: number | void,
    side: Side,
    before: readonly number[],
    sample: Tables | undefined,
  ): string | undefined {
    if (this.count === RECORDED_STEPS) return
    const outcomes = Array.from(side.runners, ([slot, { busy, said, handled }]) => [
      slot,
      busy ? "waits" : said,
      handled,
    ])
    const moved = side.wakeWords().flatMap((word, slot) => (word === before[slot] ? [] : [slot]))
    const outputs = side.dispatched.outputs()
    const tables = sample && tableDigests(sample)
    this.events.push(JSON.stringify([action, answer, outcomes, moved, outputs, tables]))
    this.count++
    if (!side.runners.size && this.count < RECORDED_STEPS)
      return `ended after ${this.count} steps, recorded ${RECORDED_STEPS}`
    if (this.events.length < INTERVAL) return
    const digest = digestOfText(this.events.join("\n"))
    const expected = this.history[this.count / INTERVAL - 1]!
    this.note?.(this.seed, this.count - INTERVAL, expected, digest, this.events)
    this.events.length = 0
    if (!this.note && digest !== expected)
      return `steps ${this.count - INTERVAL} to ${this.count - 1} gave ${digest}, recorded ${expected}`
  }
}
