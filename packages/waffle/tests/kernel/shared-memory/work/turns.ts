/** When one thread exchanges its mappings, on the kernel's turns and the real exchange module. It has
 * no store notes, so it compares whole parts. */
import { MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Busy, MapFlag, MappingCalls, Turn } from "../../../../kernel/shared-memory/calls.ts"
import type { HeldPart } from "../../../../kernel/shared-memory/exchange/exchange.ts"
import type { MappingRange } from "../../../../kernel/shared-memory/exchange/thread.ts"
import type { Steps } from "../../../../kernel/shared-memory/work/contract.ts"
import { locked } from "../../../../kernel/shared-memory/work/waiting.ts"
import { M } from "../../../../kernel/tables/layout.ts"
import { FREE, partAt } from "../../core/mapping-fixture.ts"
import { bind } from "../fixture.ts"
import type { Program } from "./system.ts"

export interface Turns {
  start(): Steps<void>
  leave(): void
  before(): Steps<void>
  after(): Steps<void>
  fill(map: MappingRange, file: HeldPart): void
}
const ALONE = 1
const NO_NOTES = 0

class Exchanges implements Turns {
  private readonly run
  private readonly calls: MappingCalls
  private readonly caller: number
  private entered = 0

  constructor(
    private readonly program: Program,
    room: number,
  ) {
    this.run = bind(program.guest, { room })
    this.calls = new MappingCalls(program.core)
    this.caller = program.caller
  }

  *start(): Steps<void> {
    this.turn(Turn.Start, NO_NOTES)
    this.entered = this.turn(Turn.In)
    yield* this.each()
  }
  leave(): void {
    this.turn(Turn.Out, this.entered)
  }
  *before(): Steps<void> {
    this.entered = this.turn(Turn.Renew)
    const { since } = this.calls.turns()
    yield* this.each(since)
  }
  after(): Steps<void> {
    return this.each()
  }
  fill(map: MappingRange, file: HeldPart): void {
    this.run.fill(map, file)
  }

  private turn(action: Turn, value = 0): number {
    this.call(() => this.calls.call("mapping_turn", this.caller, action, value))
    return Number(this.calls.first())
  }

  private *each(since?: number): Steps<void> {
    let map = this.next(0)
    while (map !== 0) {
      yield* this.exchange(map, this.calls.map(), since)
      map = this.next(map)
    }
  }
  private next(after: number): number {
    return this.call(() => this.calls.call("mapping_next", this.caller, after))
  }
  private call(attempt: () => number): number {
    const answer = locked(this.program.core, attempt)
    if (answer < 0) throw new Error(`A mapping call failed (${answer})`)
    return answer
  }

  private *exchange(
    id: number,
    { part, copy, bytes }: Readonly<Record<"part" | "copy" | "bytes", number>>,
    since?: number,
  ): Steps<void> {
    const { system, world } = this.program
    const { calls, caller } = this
    for (;;) {
      const buffer = system.buffers.get(world)!.get(part)
      if (!buffer) {
        yield { part }
        continue
      }
      const holder = this.call(() => calls.call("mapping_busy", caller, part, Busy.Take))
      if (holder !== FREE) {
        yield { part, holder }
        continue
      }
      const isHere = this.call(() => calls.call("mapping_find", caller, copy, bytes)) === id
      if (isHere) this.publish(id, buffer, since)
      this.call(() => calls.call("mapping_busy", caller, part, Busy.Release))
      return
    }
  }
  private publish(id: number, buffer: SharedArrayBuffer, since?: number): void {
    const { program, calls, caller } = this
    const { words } = program.world
    const { part, flags, twin, ...map } = calls.map()
    const at = (partAt(part) + MemoryPart.Brings) * Int32Array.BYTES_PER_ELEMENT
    const clock = new BigUint64Array(words.buffer, words.byteOffset + at, 1)
    const inside = words[program.memoryWord(M.In)]! + words[program.memoryWord(M.InNext)]!
    const seen = this.run.exchange(
      { ...map, twin: flags & MapFlag.Write ? twin : 0, alone: inside === ALONE },
      { buffer, brings: map.brings, raise: () => Atomics.add(clock, 0, 1n) + 1n },
    )
    const advances = since !== undefined
    this.call(() => calls.call("mapping_exchange", caller, id, seen, since ?? 0, advances))
  }
}

/** `room` is where the thread works in its program's memory. No other thread may use it. */
export const turnsOf = (program: Program, room: number): Turns => new Exchanges(program, room)
