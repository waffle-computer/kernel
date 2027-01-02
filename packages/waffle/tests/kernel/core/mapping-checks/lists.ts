/** Memories with more than one copy, and what the lists are like once a child has its own. */
import { strict as assert } from "node:assert"
import {
  MAX_MEMORY_MAPS,
  MemoryMap,
  MemoryObject,
  MemoryPart,
} from "../../../../kernel/tables/regions.ts"
import { BufferAction, Busy, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { M, MEMORY_BASE, P } from "../../../../kernel/tables/layout.ts"
import { giveMemory } from "../../given-memory.ts"
import { WORKER } from "../../world.ts"
import { mapAt, Operation, PAGE as WASM_PAGE, PAGES, partAt, PROT } from "../mapping-fixture.ts"
import { Flags } from "../mapping-table.ts"
import type { Mapped } from "./scene.ts"
import type { State } from "./states.ts"

const PIECE_PAGES = 4
const WRITER = Flags.Write | Flags.MayWrite
const END = 0

/** The map rows that are free, in the order in which they are taken. */
function freeRows(m: Mapped): readonly number[] {
  const all = Array.from({ length: MAX_MEMORY_MAPS }, (_, i) => i + 1)
  return all.filter((id) => m.ofMap(id, MemoryMap.Part) === 0)
}
/** The copies of the memory, in its order. */
function copiesOf(m: Mapped): readonly number[] {
  const found: number[] = []
  for (let id = m.inMemory(M.Maps); id !== END; id = m.ofMap(id, MemoryMap.NextOfMemory))
    found.push(id)
  return found
}

/** The program maps twice as much of the file once more. Its first half is the part that is there, and the other half is another. */
export function mappedTwice(m: Mapped): Mapped {
  m.filled()
  const { fd, program } = m.file
  const { api, calls, caller } = program
  const bytes = 2 * WASM_PAGE
  const [copy, twin] = [4 * WASM_PAGE, 8 * WASM_PAGE]
  const first = api.mapping_begin(
    caller,
    Operation.Map,
    fd,
    0n,
    bytes,
    PROT,
    0,
    0,
    copy,
    twin,
    bytes,
  )
  assert.equal(m.inMemory(M.Maps), first)
  const second = m.ofMap(first, MemoryMap.NextOfMemory)
  const other = m.ofMap(second, MemoryMap.Part)
  assert.ok(other !== m.part && m.ofMap(first, MemoryMap.Part) === m.part)
  bring(m, other)
  for (const id of [first, second]) {
    const part = m.ofMap(id, MemoryMap.Part)
    assert.equal(calls.call("mapping_busy", caller, part, Busy.Take), 0)
    assert.equal(calls.call("mapping_fill", caller, id), 0)
    assert.equal(calls.call("mapping_busy", caller, part, Busy.Release), 0)
  }
  assert.equal(api.mapping_finish(caller, first, 0, Operation.Map, PROT, true), 0)
  assert.equal(copiesOf(m).length, 3)
  return m
}
/** The part has a buffer, and all that the file has of it. */
function bring(m: Mapped, part: number): void {
  const { page } = m.file
  assert.equal(m.buffer(BufferAction.Share, WORKER, page, part), 1)
  assert.equal(m.buffer(BufferAction.Ready, 0, page, part), 0)
  const { calls, caller } = page
  const pieces = m.words[partAt(part) + MemoryPart.Pieces]!
  assert.equal(calls.call("mapping_busy", caller, part, Busy.Take), 0)
  for (let piece = 1; piece <= pieces; piece++)
    assert.equal(
      calls.call("mapping_pages", caller, part, Pages.Load, piece * PIECE_PAGES, 0, 0n),
      0,
    )
  assert.equal(calls.call("mapping_busy", caller, part, Busy.Release), 0)
  assert.equal(m.words[partAt(part) + MemoryPart.State], PartState.Full)
}
/** Another program has mapped the part again and again to read it, until only `left` rows are free. */
export function crowded(m: Mapped, left: number): Mapped {
  const first = m.of(MemoryPart.Maps)
  const free = freeRows(m)
  const more = free.slice(0, free.length - left)
  const { kernel } = m.h.world
  const memory = giveMemory(kernel, m.addNeighbour(), PAGES, PAGES)
  for (const [i, id] of more.entries()) {
    m.putInMap(id, MemoryMap.Part, m.part)
    m.putInMap(id, MemoryMap.Memory, memory + 1)
    m.putInMap(id, MemoryMap.Address, (i + 1) * WASM_PAGE)
    m.putInMap(id, MemoryMap.Count, 1)
    m.putInMap(id, MemoryMap.Flags, Flags.Filled | Flags.Last)
    m.putInMap(id, MemoryMap.NextOfPart, more[i + 1] ?? first)
    m.putInMap(id, MemoryMap.NextOfMemory, more[i + 1] ?? END)
  }
  m.put(MemoryPart.Maps, more[0]!)
  m.words[MEMORY_BASE + memory * M.WORDS + M.Maps] = more[0]!
  assert.equal(freeRows(m).length, left)
  return m
}

/** The child has a copy of each, on a list of its own from the first to the last, and at the head of the list of its part. */
export function apart(m: Mapped): State {
  const free = freeRows(m)
  const words: [word: number, value: number][] = []
  const heads = new Map<number, number>()
  let writers = m.ofFile(MemoryObject.Writers)
  for (const [i, source] of copiesOf(m).entries()) {
    const [copy, part] = [free[i]!, m.ofMap(source, MemoryMap.Part)]
    const flags = m.ofMap(source, MemoryMap.Flags)
    const isLast = m.ofMap(source, MemoryMap.NextOfMemory) === END
    const fields: readonly (readonly [MemoryMap, number])[] = [
      [MemoryMap.Part, part],
      [MemoryMap.Memory, 0],
      [MemoryMap.Address, m.ofMap(source, MemoryMap.Address)],
      [MemoryMap.Twin, m.ofMap(source, MemoryMap.Twin)],
      [MemoryMap.NextOfPart, heads.get(part) ?? m.words[partAt(part) + MemoryPart.Maps]!],
      [MemoryMap.NextOfMemory, isLast ? END : free[i + 1]!],
      [MemoryMap.Count, m.ofMap(source, MemoryMap.Count)],
      [MemoryMap.Flags, flags & (WRITER | Flags.Last)],
      [MemoryMap.Seen, 0],
      [MemoryMap.Seen + 1, 0],
      [MemoryMap.Brought, m.inMemory(M.Turn) - 1],
    ]
    for (const [field, value] of fields) words.push([mapAt(copy) + field, value])
    heads.set(part, copy)
    if (flags & WRITER) writers++
  }
  for (const [part, head] of heads) words.push([partAt(part) + MemoryPart.Maps, head])
  words.push([m.wordOfProcess(m.child, P.Memory), -free[0]!])
  words.push([m.wordOfFile(MemoryObject.Writers), writers])
  return { name: "with copies for the child", words }
}
