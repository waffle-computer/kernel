// Producer-only parity check. Consumer suites have neither a CLI nor a Rust toolchain.
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { compileInterruptibleOwned } from "../packages/waffle/interrupt/loader-internal.ts"
import { threadModuleDeclaration } from "../packages/waffle/memory/declarations.ts"
import { loadWafflify } from "../packages/waffle/interrupt/wafflify-prepare.ts"
import { WasmForkImport, WasmImportModule, WasmOp } from "../packages/waffle/memory/wasm-format.ts"
import {
  assembleWasmModule,
  I32,
  i32Const,
  wasmName,
} from "../packages/waffle/tests/fixtures/n1-wasm-programs.ts"
import { wasiCat } from "../packages/waffle/tests/fixtures/wasi-cat.ts"
import { largeCommand } from "../packages/waffle/tests/fixtures/scaled-wasm.ts"
import {
  guestModule,
  wait32,
  wait64,
  i32,
  i64,
  call,
} from "../packages/waffle/tests/threads-guest-module.ts"
import { wafflifyExecutable } from "./program-wafflify.ts"

const cli = wafflifyExecutable()

const fork = assembleWasmModule({
  types: [
    [0x60, 2, I32, I32, 1, I32],
    [0x60, 0, 1, I32],
    [0x60, 0, 0],
  ],
  imports: [
    wasmName("wafflify").concat(wasmName("suspend"), [0, 0]),
    wasmName(WasmImportModule.RuntimeProc).concat(wasmName(WasmForkImport.Reserve), [0, 1]),
    wasmName(WasmImportModule.RuntimeProc).concat(wasmName(WasmForkImport.Resume), [0, 1]),
  ],
  startTypeIndex: 2,
  startFuncIndex: 3,
  body: [0, WasmOp.Call, 1, WasmOp.Drop].concat(i32Const(1024), i32Const(65536), [
    WasmOp.Call,
    0,
    WasmOp.Drop,
    WasmOp.Call,
    2,
    WasmOp.Drop,
    WasmOp.End,
  ]),
})

// No external assembler is needed in the producer job. Both entries reach the
// intrinsic and the initializer waits on a guard in the shared memory.
const suspend = i32(1024).concat(i32(32768), call(1), WasmOp.Drop)
const guard = i32(256)
const threadedFork = guestModule({
  imports: [
    { module: "wasi", name: "thread-spawn", params: [I32] },
    { module: "wafflify", name: "suspend", params: [I32, I32] },
  ],
  mutableI32s: 2,
  initial: suspend,
  secondary: [0x20, 1, 0x28, 2, 0, 0x24, 0, 0x20, 1, 0x28, 2, 4, 0x24, 1].concat(suspend),
  start: [2, 0x40, 2, 0x40, 2, 0x40].concat(
    guard,
    i32(0),
    i32(1),
    [0xfe, 0x48, 2, 0, 0x0e, 2, 0, 1, 2, 0x0b],
    guard,
    i32(2),
    [0xfe, 0x17, 2, 0],
    guard,
    i32(-1),
    [0xfe, 0, 2, 0, 0x1a, 0x0c, 1, 0x0b],
    guard,
    i32(1),
    i64(-1n),
    [0xfe, 1, 2, 0, 0x1a, 0x0b],
  ),
})

const cases = [
  { name: "threaded fork", input: threadedFork, profile: InterruptProfile.Supervised },
  { name: "ordinary", input: wasiCat(), profile: InterruptProfile.Ordinary },
  { name: "fork", input: fork, profile: InterruptProfile.Ordinary },
  {
    name: "waits",
    input: guestModule({ initial: wait32(0), secondary: wait64(8) }),
    profile: InterruptProfile.Supervised,
  },
  { name: "over 100 MB", input: largeCommand(), profile: InterruptProfile.Ordinary },
]

const sdk = process.env.WAFFLIFY_THREADED_FIXTURE
if (sdk) {
  for (const name of ["linked.wasm", "optimized.wasm"])
    cases.push({
      name,
      input: new Uint8Array(readFileSync(join(sdk, name))),
      profile: InterruptProfile.Supervised,
    })
}

test.each(cases)(
  "Wasm output and receipt agree with the CLI for $name",
  async ({ input, profile }) => {
    const directory = mkdtempSync(join(tmpdir(), "wafflify-parity-"))
    try {
      const source = join(directory, "in.wasm")
      const output = join(directory, "out.wasm")
      const receipt = join(directory, "receipt.json")
      writeFileSync(source, input)
      execFileSync(cli, [
        "process",
        source,
        "-o",
        output,
        "--profile",
        profile,
        "--receipt",
        receipt,
        "--json",
      ])
      const process = await loadWafflify()
      const actual = process(input, profile)
      expect(actual.bytes).toEqual(new Uint8Array(readFileSync(output)))
      expect(actual.receipt).toEqual(JSON.parse(readFileSync(receipt, "utf8")))
      expect(WebAssembly.validate(actual.bytes)).toBe(true)
      if (profile !== InterruptProfile.Supervised || !actual.receipt.fork) return
      const module = await compileInterruptibleOwned(actual.bytes, profile, {
        prepared: actual.receipt,
      })
      const facts = threadModuleDeclaration(module)?.initializerGuard
      expect(facts?.complete).toBe(2)
      if (input === threadedFork) expect(facts?.address).toBe(256)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
  300_000,
)
