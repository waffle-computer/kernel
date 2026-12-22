import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import {
  CapturedMemoryKind,
  SPARSE_SNAPSHOT_PAGE_BYTES,
  type CapturedMemory,
} from "../browser/worker/contracts.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { createRuntime } from "../index.js"
import { activeDataRange, type ActiveDataRange } from "../memory/active-data.js"
import { continuationImageOf } from "../interrupt/companion-store.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { Cursor } from "../memory/code.js"
import { WasmDataSegment, WasmOp, WasmSection } from "../memory/wasm-format.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  capturePrivateSnapshot,
  restoreSnapshot,
  seedArena,
} from "./fixtures/continuation-snapshot.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const WASM_HEADER_BYTES = 8
const CHUNK = SPARSE_SNAPSHOT_PAGE_BYTES
const CHUNKS_PER_PAGE = PAGE_BYTES / CHUNK
const NOTHING: ActiveDataRange = { start: 0, end: 0 }
const PREPARED_PATH = "/bin/active-data"

function invalid(reason: string): never {
  throw new Error(reason)
}

function sectionsOf(bytes: Uint8Array): Map<number, Uint8Array> {
  const cursor = new Cursor(bytes, invalid)
  cursor.skip(WASM_HEADER_BYTES)
  const sections = new Map<number, Uint8Array>()
  while (cursor.at < bytes.length) {
    const id = cursor.byte()
    const length = cursor.leb()
    sections.set(id, bytes.subarray(cursor.at, cursor.at + length))
    cursor.skip(length)
  }
  return sections
}

function segment(offset: number, length: number): string {
  return `(data (i32.const ${offset}) "${"\\aa".repeat(length)}")`
}

/** A module a fork child can restore into, with `body` holding its data and start function. */
async function forkable(body: string, pages = 1) {
  const { imports, exports: runner } = abi
  const bytes = await compileWat(
    "active-data.wat",
    `(module
      (import "${imports.host_module}" "${imports.fork_resume}" (func $resume (result i32)))
      (memory (export "memory") ${pages} 8)
      (func (export "${runner.state}") (result i32) i32.const 0)
      (func (export "${runner.arena}") (result i32) i32.const 0)
      (func (export "${runner.rewind}") (param i32))
      (func (export "${runner.root}") (drop (call $resume)))
      ${body})`,
  )
  return {
    module: new WebAssembly.Module(bytes),
    range: activeDataRange(sectionsOf(bytes), invalid),
  }
}

type Forkable = Awaited<ReturnType<typeof forkable>>

/** Fork a parent that `mutate` changed. The child's memory must equal the parent's, byte by byte. */
async function expectSameMemory(
  { module, range }: Forkable,
  mutate: (memory: WebAssembly.Memory) => void,
): Promise<CapturedMemory["kind"]> {
  const parent = new WebAssembly.Instance(module, {
    [abi.imports.host_module]: { [abi.imports.fork_resume]: () => 0 },
  })
  const memory = parent.exports.memory as WebAssembly.Memory
  mutate(memory)
  seedArena(memory)
  const expected = new Uint8Array(memory.buffer.slice(0))
  const { snapshot, finishErrno } = capturePrivateSnapshot(memory)
  expect(finishErrno).toBe(0)
  const { kind } = snapshot.memory!
  const child = await restoreSnapshot(module, snapshot, range)
  const actual = new Uint8Array(child.memory!.buffer)
  expect(actual.byteLength).toBe(expected.byteLength)
  expect(actual.findIndex((byte, at) => byte !== expected[at])).toBe(-1)
  return kind
}

const clearAll = (memory: WebAssembly.Memory) => new Uint8Array(memory.buffer).fill(0)

test("records the range that covers every active segment, whatever its order or overlap", async () => {
  const range = async (body: string) => (await forkable(body)).range
  expect(await range("")).toEqual(NOTHING)
  expect(await range(segment(9000, 10) + segment(5000, 10))).toEqual({ start: 5000, end: 9010 })
  expect(await range(segment(5000, 900) + segment(5100, 10))).toEqual({ start: 5000, end: 5900 })
  // Passive and empty segments write nothing.
  expect(await range(`(data "\\aa")`)).toEqual(NOTHING)
  expect(await range(`(data "\\aa")${segment(64, 0)}${segment(5000, 1)}`)).toEqual({
    start: 5000,
    end: 5001,
  })
})

test("leaves the range unknown when the bytes instantiation writes are not provable", async () => {
  const start = await forkable(
    `(func $init (i32.store8 (i32.const 60000) (i32.const 204))) (start $init) ${segment(5000, 1)}`,
  )
  expect(start.range).toBeUndefined()

  const imported = await compileWat(
    "imported-offset.wat",
    `(module (import "env" "base" (global $base i32)) (memory 1) (data (global.get $base) "\\aa"))`,
  )
  expect(activeDataRange(sectionsOf(imported), invalid)).toBeUndefined()

  const { I32Const, I64Const, End, I32Add } = WasmOp
  const { Active, ActiveMemory } = WasmDataSegment
  const data = (...segmentBytes: number[]) =>
    activeDataRange(new Map([[WasmSection.Data, Uint8Array.of(1, ...segmentBytes)]]), invalid)
  expect(data(Active, I32Const, 16, I32Const, 16, I32Add, End, 1, 0xaa)).toBeUndefined()
  expect(data(Active, I64Const, 16, End, 1, 0xaa)).toBeUndefined()
  expect(data(ActiveMemory, 1, I32Const, 16, End, 1, 0xaa)).toBeUndefined()
  expect(data(ActiveMemory + 1, I32Const, 16, End, 1, 0xaa)).toBeUndefined()
  expect(data(ActiveMemory, 0, I32Const, 16, End, 1, 0xaa)).toEqual({ start: 16, end: 17 })
})

test("reads a segment at the top of a 4 GiB memory without wrapping", () => {
  const { I32Const, End } = WasmOp
  const minusOne = 0x7f
  const data = Uint8Array.of(1, WasmDataSegment.Active, I32Const, minusOne, End, 1, 0xaa)
  const range = activeDataRange(new Map([[WasmSection.Data, data]]), invalid)
  expect(range).toEqual({ start: 2 ** 32 - 1, end: 2 ** 32 })
})

test("a fork child sees cleared active data as zero", async () => {
  // Two segments with a hole between them, one across a chunk edge, one ending the memory.
  const image = await forkable(
    segment(CHUNK + 100, 64) + segment(3 * CHUNK - 8, 16) + segment(PAGE_BYTES - 32, 32),
  )
  expect(await expectSameMemory(image, clearAll)).toBe(CapturedMemoryKind.SPARSE)
  // The same memory, now with one chunk of the hole and one inside a segment still in use.
  await expectSameMemory(image, (memory) => {
    clearAll(memory)
    const bytes = new Uint8Array(memory.buffer)
    bytes[2 * CHUNK] = 1
    bytes[PAGE_BYTES - 1] = 2
  })
})

test("a fork child of a grown parent matches it across the initial-size boundary", async () => {
  const image = await forkable(segment(PAGE_BYTES - CHUNK - 8, CHUNK + 8))
  for (const marker of [undefined, PAGE_BYTES - 1, PAGE_BYTES, 3 * PAGE_BYTES - 1]) {
    await expectSameMemory(image, (memory) => {
      clearAll(memory)
      memory.grow(2)
      if (marker !== undefined) new Uint8Array(memory.buffer)[marker] = 0x5a
    })
  }
})

test("a fork child clears what a start function wrote", async () => {
  const image = await forkable(
    `(func $init (i32.store8 (i32.const 60000) (i32.const 204))) (start $init) ${segment(5000, 1)}`,
  )
  await expectSameMemory(image, clearAll)
})

test("a dense snapshot replaces every byte whatever range is recorded", async () => {
  const image = await forkable(segment(CHUNK, 64))
  const kind = await expectSameMemory(image, (memory) => {
    const bytes = new Uint8Array(memory.buffer)
    bytes.fill(0)
    for (let chunk = 2; chunk < CHUNKS_PER_PAGE; chunk++) bytes[chunk * CHUNK] = chunk
  })
  expect(kind).toBe(CapturedMemoryKind.DENSE)
})

test("restore writes only the recorded range of an omitted chunk", async () => {
  const { module } = await forkable(segment(5 * CHUNK, 64))
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 8 })
  seedArena(memory)
  const restore = async (range?: ActiveDataRange) => {
    const { snapshot } = capturePrivateSnapshot(memory)
    const child = await restoreSnapshot(module, snapshot, range)
    return new Uint8Array(child.memory!.buffer)[5 * CHUNK]
  }
  // A false range shows the skip is real: the segment's byte survives outside it.
  expect(await restore(NOTHING)).toBe(0xaa)
  expect(await restore({ start: 5 * CHUNK, end: 5 * CHUNK + 64 })).toBe(0)
  expect(await restore()).toBe(0)
})

test("fork children match parents with random segments, writes and growth", async () => {
  let state = 0x2f6e2b1
  const random = (limit: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state % limit
  }
  const pages = 2
  for (let round = 0; round < 40; round++) {
    const segments = Array.from({ length: random(6) }, () => {
      const length = random(9000)
      return segment(random(pages * PAGE_BYTES - length), length)
    })
    const image = await forkable(segments.join(""), pages)
    expect(image.range).toBeDefined()
    await expectSameMemory(image, (memory) => {
      memory.grow(random(3))
      const bytes = new Uint8Array(memory.buffer)
      for (let at = 0; at < bytes.length; at += CHUNK) {
        const action = random(4)
        if (action > 0) bytes.fill(0, at, at + CHUNK)
        if (action > 2) bytes[at + random(CHUNK)] = 1 + random(255)
      }
    })
  }
})

test("a prepared program's fork child runs with its parent's cleared data", async () => {
  const { host_module: proc, intrinsic_module: intrinsic, ...fork } = abi.imports
  const first = 200_000
  const last = 262_080
  const raw = await compileWat(
    "active-data-fork.wat",
    `(module
      (import "${intrinsic}" "${fork.suspend}" (func $suspend (param i32 i32) (result i32)))
      (import "${proc}" "${fork.fork_reserve}" (func $reserve (result i32)))
      (import "${proc}" "${fork.fork_resume}" (func $resume (result i32)))
      (import "${proc}" "signal" (func $signal (param i32 i32) (result i32)))
      (import "${proc}" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 4 16)
      ${segment(first, 64)}
      ${segment(last, 64)}
      (func $fork (result i32) (local $rc i32)
        (local.set $rc (call $reserve))
        (if (local.get $rc) (then (return (local.get $rc))))
        (drop (call $signal (i32.const 0) (i32.const 6)))
        (drop (call $suspend (i32.const 65536) (i32.const ${abi.static_arena.bytes})))
        (local.set $rc (call $resume))
        (drop (call $signal (i32.const 0) (i32.const 7)))
        (local.get $rc))
      (func (export "_start") (local $pid i32)
        (if (i32.eqz (i32.load (i32.const ${first}))) (then (call $exit (i32.const 90))))
        (memory.fill (i32.const ${first}) (i32.const 0) (i32.const 64))
        (memory.fill (i32.const ${last}) (i32.const 0) (i32.const 64))
        (drop (memory.grow (i32.const 1)))
        (i32.store (i32.const 262144) (i32.const 21))
        (local.set $pid (call $fork))
        (if (i32.lt_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 91))))
        (if (i32.eqz (local.get $pid))
          (then (call $exit (i32.or
            (i32.or (i32.load (i32.const ${first})) (i32.load (i32.const ${last})))
            (i32.load (i32.const 262144))))))
        (if (call $waitid (i32.const 1) (local.get $pid) (i32.const 4) (i32.const 4096))
          (then (call $exit (i32.const 92))))
        (call $exit (i32.load (i32.const 4104)))))`,
  )
  const prepare = await loadWafflify()
  const prepared = prepare(raw, InterruptProfile.Ordinary)
  const module = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  expect(continuationImageOf(module)?.activeData).toEqual({ start: first, end: last + 64 })

  const runtime = createRuntime()
  cleanup.push(() => runtime.dispose())
  const source = async () => prepared.bytes
  const program = { path: PREPARED_PATH, source, prepared: prepared.receipt }
  await installPrograms(runtime, [
    defineProgramPackage({ name: "active-data", programs: [program] }),
  ])
  const { exit } = await runtime.run(PREPARED_PATH, [])
  expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 21 })
})
