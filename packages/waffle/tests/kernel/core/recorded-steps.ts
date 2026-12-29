/** One seed per line and one digest for every 100 steps, including the calls, their
 * answers, signals handled and wake words that moved. Both builds also compare live
 * memories and tables. See terminal-waits.ts for stopped foreground groups and
 * beside-disk.ts for the independent checks after reopening a volume.
 */
import { comparedWords, type Tables } from "../compared-tables.ts"
import { digestOfText, digestOfWords } from "../compare/look/bytes.ts"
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

  call(slot: number, name: string, args: readonly number[], detail: string, memory: WebAssembly.Memory): void {
    this.calls.push(`${slot} ${name}(${args.join()})${detail ? " " + detail : ""}`)
    this.touched.set(slot, memory)
  }

  outputs(): readonly (readonly [number, string])[] {
    return Array.from(this.touched, ([slot, memory]) => [slot, digestOfWords(new Int32Array(memory.buffer))] as const)
  }
}

export function tableDigests(tables: Tables): readonly string[] {
  const { kernel, store, watches } = comparedWords(tables)
  return [digestOfWords(kernel), digestOfWords(store)].concat(watches.map(digestOfWords))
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
