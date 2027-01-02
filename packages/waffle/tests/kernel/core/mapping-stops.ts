/** Interrupt each operation at every instrumented store and atomic access.
 * The visible result must belong entirely to one side of the transaction. */
import { strict as assert } from "node:assert"
import {
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObject,
  MemoryObjectKind,
} from "../../../kernel/tables/regions.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { G } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Flags } from "./mapping-table.ts"
import { CheckedCore } from "./checked.ts"
import { Guest, mapAt, Operation, PAGE, partAt, PROT } from "./mapping-fixture.ts"

interface Exports {
  mapping_begin(caller: number, op: number, fd: number, offset: bigint, ...args: number[]): number
  mapping_fill(caller: number, map: number): number
  mapping_finish(
    caller: number,
    first: number,
    previous: number,
    op: number,
    prot: number,
    commit: number,
  ): number
  mapping_retire(caller: number, part: number, lost: number): number
}

class Interrupted extends Error {}

function visible(g: Guest): string {
  const words = g.words
  const high = words[G.PartHigh]!
  const result = [g.first, high]
  for (let id = 1; id <= MAX_MEMORY_OBJECTS; id++) {
    const row = partAt(id)
    const kind = words[row + MemoryObject.Kind]
    if (kind === MemoryObjectKind.Free) continue
    if (kind === MemoryObjectKind.Part) assert.ok(id <= high)
    result.push(id)
    for (const word of words.subarray(row, row + MemoryObject.WORDS)) result.push(word)
  }
  if (g.first === 0) return result.join()
  const at = mapAt(g.first)
  // Seen and Brought become observable only with the filled copy.
  const end = words[at + MemoryMap.Flags]! & Flags.Filled ? MemoryMap.WORDS : MemoryMap.Seen
  for (const word of words.subarray(at, at + end)) result.push(word)
  return result.join()
}

function everyStop(
  g: Guest,
  name: string,
  call: (kernel: Exports) => number,
  expected: number,
): void {
  const { world } = g
  let left = Infinity
  const core = new CheckedCore(g.core.modules, world.kernel, () => {
    if (left-- === 0) throw new Interrupted()
  })
  const kernel = core.kernel as unknown as Exports
  const live = tablesOf(world)
  const before = copyOf(live)
  const old = visible(g)
  assert.equal(call(kernel), expected)
  const done = visible(g)
  assert.notEqual(old, done)
  for (let step = 0; ; step++) {
    restore(live, before)
    left = step
    try {
      assert.equal(call(kernel), expected)
      assert.ok(step > 0)
      console.log(name, step, "interruption points")
      return
    } catch (error) {
      if (!(error instanceof Interrupted)) throw error
    }
    left = Infinity
    // Even before recovery a reader without the lock must see every published part.
    visible(g)
    core.abandon()
    assert.equal(world.store[Head.LOCK], 0)
    const after = visible(g)
    assert.ok(after === old || after === done, name + " partial change at step " + step)
    if (after === old) {
      assert.equal(call(kernel), expected)
      assert.equal(visible(g), done)
    }
  }
}

export function interruptions(): void {
  const g = new Guest()
  const { caller, fd } = g
  const begin = (k: Exports): number =>
    k.mapping_begin(caller, Operation.Map, fd, 0n, PAGE, PROT, 0, 0, PAGE, 2 * PAGE, PAGE)
  everyStop(g, "mapping_begin", begin, 1)
  const id = g.first
  const part = g.words[mapAt(id) + MemoryMap.Part]!
  g.ready(part)
  g.withBusy(part, () => everyStop(g, "mapping_fill", (k) => k.mapping_fill(caller, id), 0))
  everyStop(g, "mapping_finish", (k) => k.mapping_finish(caller, id, 0, Operation.Map, PROT, 0), 0)
  g.withBusy(part, () =>
    everyStop(g, "mapping_retire", (k) => k.mapping_retire(caller, part, 0), 1),
  )
}
