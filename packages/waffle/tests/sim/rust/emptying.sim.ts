/** A program empties a file between two steps of the page, which brings its contents, or the other way around. */
import { expect, test } from "bun:test"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Durable, PAGE, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { check } from "../../kernel/audit/store.ts"
import { formatFiles } from "../../../kernel/core/new-files.ts"
import { BYTES, LONGEST, PAGES, PATH, SOURCE, testEmptying, type World } from "../disk/emptying.ts"
import { coreOfPage } from "./build.ts"
import { RUST_CHANGES } from "./planted.ts"
import { PROGRAM_OWNER, rustTables } from "./volume-calls.ts"

const core = await coreOfPage(RUST_CHANGES)
// 64 pages per fill, as in the other core. More than enough room for the file and its map.
const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, rows: 64, pages: 1024 })

function unexpected(): never {
  throw new Error("a file in memory asked for the disk")
}
const noDisk = { serve: unexpected, save: unexpected }
function callsFor(pendingLength?: number) {
  const tables = rustTables(
    core,
    (rule, holds, cause, detail) => {
      if (!holds) throw new Error(`${rule}: ${cause} (${detail})`)
    },
    at,
  )
  const { memory } = tables
  formatFiles(memory, at, Durable.NO)
  const reads = tables.callsWith(noDisk)
  // The page would take all of its steps at once.
  const empties = tables.callsWith(noDisk, PROGRAM_OWNER)
  const fills = tables.callsWith(noDisk)
  if (pendingLength !== undefined) expect(reads.pend(PATH, SOURCE, pendingLength)).toBe(0)
  const facts = () => {
    const found = newStat()
    expect(reads.stat(PATH, found)).toBe(0)
    return found
  }
  const audit = () => {
    const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    expect(check({ at, memory, w })).toEqual([])
  }
  const empty = () => {
    const handle = empties.open(PATH, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
    expect(handle).toBeGreaterThan(0)
    expect(empties.close(handle)).toBe(0)
  }
  return { reads, empties, fills, facts, audit, empty }
}

type Calls = ReturnType<typeof callsFor>["reads"]
/** Only the page brings contents, and a program can't open the file to write before they are there. */
function shorten(page: Calls, calls: Calls, size: number): void {
  use(page, (handle) => expect(page.fill(handle, BYTES)).toBe(0))
  use(calls, (handle) => resize(calls, handle, size))
}
function use(calls: Calls, act: (handle: number) => void): void {
  const handle = calls.open(PATH, OpenFlag.WRITE, 0)
  expect(handle).toBeGreaterThan(0)
  act(handle)
  expect(calls.close(handle)).toBe(0)
}

function resize(calls: Calls, handle: number, size: number): void {
  const errno = calls.truncate(handle, size)
  if (errno !== 0) throw new Error(`cannot resize the file to ${size} bytes: ${errno}`)
}

function look({ facts, reads, audit }: ReturnType<typeof callsFor>): Uint8Array | undefined {
  const { size, aux } = facts()
  if (aux !== 0) {
    expect(size).toBe(BYTES.length)
    return undefined
  }
  const bytes = readBytes(reads, size)
  audit()
  return bytes
}

function readBytes(reads: Calls, size: number): Uint8Array {
  const handle = reads.open(PATH, OpenFlag.READ, 0)
  expect(handle).toBeGreaterThan(0)
  const bytes = new Uint8Array(size)
  for (let done = 0; done < size;) {
    const count = reads.read(handle, bytes.subarray(done), done)
    if (!(count > 0 && count <= size - done)) throw new Error(`short file at ${done}: ${count}`)
    done += count
  }
  expect(reads.close(handle)).toBe(0)
  return bytes
}

function world(there: number): World {
  const calls = callsFor(BYTES.length)
  const { fills, empties, facts, empty } = calls
  let first = 0
  const fill = (steps: number) => {
    const waiting = facts()
    if (waiting.aux === 0) return
    for (let i = 0; i < steps; i++) {
      const next = fills.fillPart(waiting, BYTES, first)
      if (next === 0) return
      if (!(next > first)) throw new Error(`fill at page ${first} answered ${next}`)
      first = next
    }
  }
  fill(there)
  first = 0
  return {
    empties: {
      set afterStep(step: () => void) {
        empties.afterStep = step
      },
      empty,
      shorten: (size) => shorten(fills, empties, size),
    },
    fill,
    shorten: (size) => shorten(fills, fills, size),
    look: () => look(calls),
  }
}

testEmptying(world)

function checkEmptying({ empties, empty, facts, audit }: ReturnType<typeof callsFor>): number {
  let steps = 0
  empties.afterStep = () => void steps++
  empty()
  expect(steps).toBeLessThanOrEqual(Math.ceil(PAGES / STEP_PAGES))
  const { size, aux } = facts()
  expect([size, aux]).toEqual([0, 0])
  audit()
  return steps
}

test("a 4 GiB pending file can be emptied after a refused fill", () => {
  const calls = callsFor(LONGEST)
  const waiting = calls.facts()
  expect(waiting.size).toBe(LONGEST)
  expect(calls.fills.fillPart(waiting, BYTES, 0)).toBe(-Errno.IO)
  checkEmptying(calls)
})

test("emptying a sparse 4 GiB file takes steps for its 576 resident pages", () => {
  const calls = callsFor()
  const { fills, reads, facts } = calls
  const prefix = BYTES.subarray(0, 576 * PAGE)
  const handle = fills.open(PATH, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(handle).toBeGreaterThan(0)
  for (let done = 0; done < prefix.length;) {
    const count = fills.write(handle, prefix.subarray(done), done)
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(prefix.length - done)
    done += count
  }
  resize(fills, handle, LONGEST)
  expect(fills.close(handle)).toBe(0)
  expect(facts().size).toBe(LONGEST)
  expect(Buffer.compare(readBytes(reads, prefix.length), prefix)).toBe(0)
  expect(checkEmptying(calls)).toBeGreaterThan(0)
})
