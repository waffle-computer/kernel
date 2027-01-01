import { expect, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { InterruptModuleCache, compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import { loadWafflify, pageWafflify } from "../interrupt/wafflify-prepare.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { inspectStaticCommand } from "../memory/declarations.js"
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
import { keepsApart } from "./kernel/worker/fork-callers.js"
import { threadedForkSource, threadedLongStartSource } from "./fixtures/wafflify-threaded.js"

const profile = InterruptProfile.Supervised
const prepare = await loadWafflify()
const input = await threadedForkSource()
const output = prepare(input, profile)
const guard = 70000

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

test("a program that has children only by `fork_call` is not rewritten for `fork`", async () => {
  const { bytes, receipt } = prepare(keepsApart, profile)
  expect(receipt.fork).toBeNull()
  const module = await compileInterruptibleOwned(bytes, profile, { prepared: receipt })
  const names = (of: WebAssembly.Module) => WebAssembly.Module.exports(of).map(({ name }) => name)
  expect(names(module)).toEqual(names(new WebAssembly.Module(keepsApart)))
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
