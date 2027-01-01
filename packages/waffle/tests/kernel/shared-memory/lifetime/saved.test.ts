/** Which bytes of a saved program are those of its memory now, when it gets that back. */
import { expect, test } from "bun:test"
import { MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { keepLive, sharedStretches } from "../../../../kernel/shared-memory/lifetime/saved.ts"
import type { SavedMemory } from "../../../../kernel/shared-memory/lifetime/contract.ts"
import { PAGE } from "../../../../kernel/worker/program.ts"
import { makeTask } from "../../../../kernel/worker/task/task.ts"

const [SAVED, LIVE] = [1, 2] as const
const COPY = 4 * PAGE
const TWIN = 6 * PAGE
const NOTES = 32 * PAGE + StoreNotes.header
const proc = makeTask(1, 1, 1, 0)
const row = (flags: number, twin = TWIN) => ({
  id: 1,
  map: { part: 1, copy: COPY, twin, bytes: PAGE, flags, seen: 0n, brought: 0, brings: 0n },
})
const imageWith = (exports: object) => ({ exports })
const noted = imageWith({ store_notes: new WebAssembly.Global({ value: "i32" }, NOTES) })
const saved = (ranges: SavedMemory["ranges"]): SavedMemory => ({
  proc,
  bytes: new Uint8Array(ranges.reduce((sum, { from, end }) => sum + end - from, 0)).fill(SAVED),
  ranges,
})

test("a copy, its twin and the notes with their bounds belong to the memory, but not which rooms there are", () => {
  expect(sharedStretches(noted, [row(MapFlag.Filled)])).toEqual([
    { from: COPY, end: COPY + PAGE },
    { from: TWIN, end: TWIN + PAGE },
    { from: NOTES + StoreNotes.low, end: NOTES + StoreNotes.high + 4 },
    { from: NOTES, end: NOTES + StoreNotes.bytes },
  ])
})
test("one that can only be read has no twin, and a program may have no notes", () => {
  expect(sharedStretches(imageWith({}), [row(MapFlag.Filled, 0)])).toEqual([
    { from: COPY, end: COPY + PAGE },
  ])
})
test("in a new memory everything comes from what was saved, also the notes", () => {
  expect(sharedStretches(noted, [row(MapFlag.Write)])).toEqual([])
  expect(sharedStretches(noted, [])).toEqual([])
})
test("only what lies in a saved range is taken from the memory", () => {
  const live = new Uint8Array(100).fill(LIVE)
  const snapshot = saved([
    { from: 10, end: 20 },
    { from: 40, end: 60 },
  ])
  keepLive(snapshot, live, [
    { from: 0, end: 12 },
    { from: 18, end: 42 },
    { from: 55, end: 99 },
    { from: 70, end: 80 },
  ])
  const at = Array.from(snapshot.bytes, (byte, index) => (byte === LIVE ? index : -1))
  expect(at.filter((index) => index >= 0)).toEqual([0, 1, 8, 9, 10, 11, 25, 26, 27, 28, 29])
})
