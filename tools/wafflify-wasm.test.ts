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
import { loadWafflifyCompanion } from "../packages/waffle/interrupt/wafflify.ts"
import {
  WasmForkImport,
  WasmImportModule,
  WasmOp,
  WasmSection,
} from "../packages/waffle/memory/wasm-format.ts"
import {
  assembleWasmModule,
  I32,
  i32Const,
  uleb,
  wasmName,
} from "../packages/waffle/tests/fixtures/n1-wasm-programs.ts"
import { wasiCat } from "../packages/waffle/tests/fixtures/wasi-cat.ts"
import { largeCommand } from "../packages/waffle/tests/fixtures/scaled-wasm.ts"
import { guestModule, wait32, wait64 } from "../packages/waffle/tests/threads-guest-module.ts"
import { wafflifyExecutable } from "./program-wafflify.ts"
import { threadedFork } from "./wafflify-fork-fixture.ts"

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

/** The subsection of a name section that holds the names of functions. */
const FUNCTION_NAMES = 1
const NAMED_FUNCTIONS = 128
/** Together they give over a million names. Kept in a list, those need more than the limit. */
const NAME_SECTIONS = 8200

test("a program that names the same functions many times gets its companion", async () => {
  const prepare = await loadWafflify()
  const synthesize = await loadWafflifyCompanion()
  const program = Buffer.from(prepare(fork, InterruptProfile.Ordinary).bytes)
  const unnamed = Array.from({ length: NAMED_FUNCTIONS }, (_, index) => uleb(index).concat(0))
  const names = uleb(NAMED_FUNCTIONS).concat(...unnamed)
  const payload = wasmName("name").concat(FUNCTION_NAMES, uleb(names.length), names)
  const section = Buffer.from(uleb(WasmSection.Custom).concat(uleb(payload.length), payload))
  const once = synthesize(Buffer.concat([program, section]))
  const often = synthesize(
    Buffer.concat([program, Buffer.alloc(NAME_SECTIONS * section.length, section)]),
  )
  expect(often.bytes).toEqual(once.bytes)
})
