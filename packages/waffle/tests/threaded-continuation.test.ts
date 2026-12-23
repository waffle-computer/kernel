import { expect, test } from "bun:test"
import {
  buildCompanionImports,
  copiesTableOf,
  emptyInstalledLazySlots,
  installLazySlots,
  instantiateBoundCompanion,
} from "../browser/worker/companion.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { InterruptModuleCache, compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import { extractRewindMap, lazyOrdinalsOf } from "../interrupt/rewind-map.js"
import { loadWafflifyCompanion } from "../interrupt/wafflify.js"
import { loadWafflify, pageWafflify } from "../interrupt/wafflify-prepare.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import {
  declareSharedMemoryModule,
  inspectSharedMemorySource,
  inspectStaticCommand,
  threadModuleDeclaration,
} from "../memory/declarations.js"
import {
  WasmAtomic,
  WasmElemSegment,
  WasmOp,
  WasmSection,
  WasmValType,
} from "../memory/wasm-format.js"
import { inspectInitializer } from "../interrupt/threaded-initializer.js"
import { i32Const, uleb } from "./fixtures/n1-wasm-programs.js"
import { ExecutableFormatError } from "../proc/start-errno.js"
import { threadedForkSource, threadedLongStartSource } from "./fixtures/wafflify-threaded.js"

const profile = InterruptProfile.Supervised
const prepare = await loadWafflify()
const synthesizeCompanion = await loadWafflifyCompanion()
const input = await threadedForkSource()
const output = prepare(input, profile)
const guard = 70000
const arena = 1024
const tid = 42
const argument = 128
const threadStack = 84480
const threadTls = 81920

interface Image extends WebAssembly.Exports {
  _start(): void
  wasi_thread_start(id: number, arg: number): void
  __wafflify_state(): number
  __wafflify_rewind(arena: number): void
  __wafflify_rewind_thread(arena: number, id: number, arg: number): void
  copy_tls(base: number): void
}

function instantiate(
  module: WebAssembly.Module,
  companion?: { readonly module: WebAssembly.Module; readonly ordinals: readonly number[] },
  copy?: Uint8Array,
  cancel = false,
  resume?: () => number,
) {
  const memory = new WebAssembly.Memory({ shared: true, initial: 2, maximum: 16 })
  const bytes = new Uint8Array(memory.buffer)
  const words = new Int32Array(memory.buffer)
  if (copy) bytes.set(copy)
  const exits: number[] = []
  let gates = 0
  let waits = 0
  function unexpected(): never {
    throw new Error("unexpected wait or spawn")
  }
  const fatal = () => {
    gates++
    return Number(cancel)
  }
  const wait64 = () => {
    waits++
    return 1
  }
  const instance = new WebAssembly.Instance(module, {
    env: { memory },
    wasi: { "thread-spawn": unexpected },
    wasi_snapshot_preview1: {
      proc_exit(status: number) {
        exits.push(status)
        throw new Error("process exited")
      },
    },
    runtime_proc: {
      __waffle_fatal: fatal,
      fork_resume: resume ?? unexpected,
      __waffle_wait32: unexpected,
      __waffle_wait64: wait64,
    },
  })
  expect(gates).toBe(1)
  expect(words[guard / 4]).toBe(2)
  if (companion && companion.ordinals.length > 0) {
    const imports = buildCompanionImports(instance, {
      memory,
      fatal,
      wait32: unexpected,
      wait64,
    })
    const bound = instantiateBoundCompanion(companion.module, imports, companion.ordinals)
    installLazySlots(copiesTableOf(instance)!, bound, emptyInstalledLazySlots())
  }
  return { bytes, words, exits, image: instance.exports as Image, waits: () => waits }
}

function buildCompanion(preparedBytes: Uint8Array) {
  const ordinals = lazyOrdinalsOf(extractRewindMap(preparedBytes))
  const { bytes: companionBytes } = synthesizeCompanion(preparedBytes)
  return { module: new WebAssembly.Module(companionBytes), ordinals }
}

const roots = [
  { name: "main", thread: false, direct: true },
  { name: "direct pthread", thread: true, direct: true },
  { name: "indirect pthread", thread: true, direct: false },
]

test.each(roots)(
  "capture and rewind the $name root once on each side",
  async ({ thread, direct }) => {
    const { bytes, receipt } = direct ? prepare(await threadedForkSource(true), profile) : output
    const module = await compileInterruptibleOwned(bytes, profile, { prepared: receipt })
    declareSharedMemoryModule(module, inspectSharedMemorySource(bytes)!)
    expect(threadModuleDeclaration(module)?.initializerGuard).toEqual({
      address: guard,
      complete: 2,
    })
    const companion = buildCompanion(bytes)
    const parent = instantiate(module, companion)
    parent.words.set([threadStack, threadTls, 1, 9], argument / 4)
    if (thread) parent.image.wasi_thread_start(tid, argument)
    else parent.image._start()
    expect(parent.image.__wafflify_state()).toBe(abi.modes.CAPTURED)
    expect(parent.waits()).toBe(1)
    // Neither continuation may run the post-callback stores on capture.
    expect(Array.from(parent.words.slice(4, 10))).toEqual([1, 0, 0, 0, 0, 0])
    parent.words.fill(0, argument / 4, argument / 4 + 4)
    parent.bytes[65536] = 99
    parent.bytes[65600] = 88
    const child = instantiate(module, companion, parent.bytes)
    for (const { image, bytes, words } of [parent, child]) {
      if (thread) image.__wafflify_rewind_thread(arena, tid, argument)
      else {
        image.__wafflify_rewind(arena)
        image._start()
      }
      expect(image.__wafflify_state()).toBe(abi.modes.NORMAL)
      const result = thread ? [threadStack, threadTls, tid, argument] : [65536, 65600, 0, 0]
      expect(Array.from(words.slice(4, 10))).toEqual([1, 1].concat(result))
      expect(bytes[65536]).toBe(99)
      expect(bytes[65600]).toBe(88)
      image.copy_tls(threadTls)
      expect(bytes[threadTls]).toBe(7)
    }
    expect(parent.waits()).toBe(1)
    expect(child.waits()).toBe(0)
    expect(() => instantiate(module, companion, child.bytes, true)).toThrow(
      WebAssembly.RuntimeError,
    )
  },
)

test("capture precedes both child exit and ordinary pthread cleanup", async () => {
  const { bytes, receipt } = prepare(await threadedForkSource(false, true), profile)
  const module = await compileInterruptibleOwned(bytes, profile, { prepared: receipt })
  const companion = buildCompanion(bytes)
  let resumed = 0
  const parent = instantiate(module, companion, undefined, false, () => ++resumed)
  parent.words.set([threadStack, threadTls, 1, 9], argument / 4)
  parent.image.wasi_thread_start(tid, argument)
  expect(resumed).toBe(0)
  expect(parent.words[5]).toBe(0)
  const child = instantiate(module, companion, parent.bytes, false, () => {
    resumed++
    return 0
  })
  expect(() => child.image.__wafflify_rewind_thread(arena, tid, argument)).toThrow("process exited")
  expect(child.exits).toEqual([0])
  expect(child.words[5]).toBe(0)
  parent.image.__wafflify_rewind_thread(arena, tid, argument)
  expect(parent.words[5]).toBe(1)
  expect(parent.exits).toEqual([])
  expect(resumed).toBe(2)
})

test("a receipt made by a raw cache miss cannot authorize threaded fork", async () => {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  try {
    const cache = new InterruptModuleCache(
      1,
      null,
      {},
      { wafflify: { reservations, prepare: pageWafflify } },
    )
    await expect(cache.compile(input, profile)).rejects.toThrow(ExecutableFormatError)
  } finally {
    reservations.dispose()
  }
})

test("a raw intrinsic or an unsupervised receipt cannot enter threaded restore", async () => {
  await expect(compileInterruptibleOwned(input, profile)).rejects.toThrow(ExecutableFormatError)
  const ordinary = InterruptProfile.Ordinary
  await expect(
    compileInterruptibleOwned(output.bytes, ordinary, {
      prepared: { ...output.receipt, profile: ordinary },
    }),
  ).rejects.toThrow(ExecutableFormatError)
})

test("a start function can move so much that it counts", async () => {
  const { bytes, receipt } = prepare(await threadedLongStartSource(), profile)
  const prepared = await compileInterruptibleOwned(bytes, profile, { prepared: receipt })
  expect(prepared).toBeInstanceOf(WebAssembly.Module)
  const command = inspectStaticCommand(bytes, true)!
  expect(inspectInitializer(command, command.thread!.initialPages)).toEqual({
    address: guard,
    complete: 2,
  })
})

const changes = [
  {
    name: "TLS base set to a pass global",
    before: i32Const(65600).concat(WasmOp.GlobalSet, 1),
    after: i32Const(65600).concat(WasmOp.GlobalSet, 3),
  },
  {
    name: "TLS base set to the countdown",
    before: i32Const(65600).concat(WasmOp.GlobalSet, 1),
    after: i32Const(65600).concat(WasmOp.GlobalSet, 10),
  },
  { name: "guard publication", before: [0x41, 2, 0xfe, 0x17], after: [0x41, 3, 0xfe, 0x17] },
  { name: "active segment", before: [1, 4, 97, 98, 99, 100], after: [0, 0x41, 0, 0x0b, 1, 100] },
  {
    name: "drop outside Start",
    before: [0x41, 0, 0x41, 8, 0xfc, 8, 1, 0, 0x0b],
    after: [0x1a, 0xfc, 9, 1, 1, 1, 1, 1, 0x0b],
  },
  { name: "arbitrary Start effect", before: [0xfc, 9, 0, 0x0b], after: [0x10, 1, 0x1a, 0x0b] },
  {
    name: "missing thread rewind",
    before: Array.from(new TextEncoder().encode(abi.exports.rewind_thread)),
    after: [88],
  },
]

test.each(changes)("refuses $name even with a matching receipt", async ({ before, after }) => {
  const bytes = output.bytes.slice()
  const at = Buffer.from(bytes).indexOf(new Uint8Array(before))
  expect(at).toBeGreaterThanOrEqual(0)
  bytes.set(after, at)
  expect(WebAssembly.validate(bytes)).toBe(true)
  const prepared = {
    ...output.receipt,
    output: { bytes: bytes.length, sha256: await sha256Hex(bytes) },
  }
  await expect(compileInterruptibleOwned(bytes, profile, { prepared })).rejects.toThrow(
    ExecutableFormatError,
  )
})

// Exercise the declaration scanner independently of the engine's support for
// typed references. All other sections come from the real prepared fixture.
function inspectSection(id: number, replace: (section: number[], start: number[]) => number[]) {
  const command = inspectStaticCommand(output.bytes, true)!
  const section = Array.from(command.sections.get(id)!)
  const start = Array.from(command.sections.get(WasmSection.Start)!)
  command.sections.set(id, new Uint8Array(replace(section, start)))
  return inspectInitializer(command, command.thread!.initialPages)
}

function addEntry(section: readonly number[], entry: readonly number[]) {
  // The fixture's table and element counts each fit in one byte.
  return uleb(section[0]! + 1).concat(section.slice(1), entry)
}

test("table initializers may name ordinary functions but never Start", () => {
  // (table 1 1 funcref (ref.func $start))
  const table = [0x40, 0, WasmValType.FuncRef, 1, 1, 1, WasmOp.RefFunc]
  const ordinary = inspectSection(WasmSection.Table, (section) =>
    addEntry(section, table.concat(0, WasmOp.End)),
  )
  expect(ordinary).toEqual({ address: guard, complete: 2 })
  expect(() =>
    inspectSection(WasmSection.Table, (section, start) =>
      addEntry(section, table.concat(start, WasmOp.End)),
    ),
  ).toThrow("re-entered initializer")
})

test.each([
  { name: "externref", table: [WasmValType.ExternRef, 0, 1] },
  { name: "shared", table: [WasmValType.FuncRef, 3, 1, 1] },
  { name: "64-bit", table: [WasmValType.FuncRef, 4, 1] },
])("rejects a $name table", ({ table }) => {
  expect(() => inspectSection(WasmSection.Table, (section) => addEntry(section, table))).toThrow(
    ExecutableFormatError,
  )
})

test("rejects unknown element flags", () => {
  expect(() =>
    inspectSection(WasmSection.Element, (section) =>
      addEntry(section, [WasmElemSegment.DeclarativeExprs + 1, 0, 0]),
    ),
  ).toThrow(ExecutableFormatError)
})

test.each([WasmValType.Ref, WasmValType.RefNull])(
  "rejects typed element and global declarations (%i) before reading the initializer",
  (type) => {
    expect(() =>
      inspectSection(WasmSection.Element, (section, start) =>
        addEntry(
          section,
          [WasmElemSegment.DeclarativeExprs, type, WasmValType.FuncRef, 1, WasmOp.RefFunc].concat(
            start,
            WasmOp.End,
          ),
        ),
      ),
    ).toThrow("unsupported typed reference")
    expect(() =>
      inspectSection(WasmSection.Global, (section, start) => {
        // Replace the unused memory-base global without shifting the ABI index.
        const base = [WasmValType.I32, 0, WasmOp.I32Const, 0, WasmOp.End]
        const at = Buffer.from(section).indexOf(new Uint8Array(base))
        expect(at).toBeGreaterThan(0)
        const typed = [type, WasmValType.FuncRef, 0, WasmOp.RefFunc].concat(start, WasmOp.End)
        return section.slice(0, at).concat(typed, section.slice(at + base.length))
      }),
    ).toThrow("unsupported typed reference")
  },
)

test.each([WasmSection.Table, WasmSection.Element, WasmSection.Global, WasmSection.Data])(
  "requires complete consumption of section %i",
  (id) => {
    expect(() => inspectSection(id, (section) => section.concat(0))).toThrow(ExecutableFormatError)
  },
)

test("scans past memory.grow and rejects disallowed policy opcodes in function bodies", () => {
  const target = [0x41, 0, 0x41, 8, 0xfc, 8, 1, 0, 0x0b]
  const patchBody = (section: number[], replacement: readonly number[]) => {
    const at = Buffer.from(section).indexOf(new Uint8Array(target))
    expect(at).toBeGreaterThan(0)
    expect(replacement.length).toBe(target.length)
    return section.slice(0, at).concat(replacement, section.slice(at + target.length))
  }
  expect(() =>
    inspectSection(WasmSection.Code, (section, start) =>
      patchBody(
        section,
        [WasmOp.MemoryGrow, 0, WasmOp.Drop, WasmOp.Call].concat(start, [
          WasmOp.Nop,
          WasmOp.Nop,
          WasmOp.Nop,
          WasmOp.End,
        ]),
      ),
    ),
  ).toThrow("re-entered initializer")
  expect(() =>
    inspectSection(WasmSection.Code, (section) =>
      patchBody(section, [
        WasmOp.TableSet,
        0,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.End,
      ]),
    ),
  ).toThrow("mutable table")
  expect(() =>
    inspectSection(WasmSection.Code, (section) =>
      patchBody(section, [
        WasmOp.PrefixAtomic,
        WasmAtomic.Wait32,
        2,
        0,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.Nop,
        WasmOp.End,
      ]),
    ),
  ).toThrow("unsupervised wait")
})
