import { expect, test } from "bun:test"
import { InterruptProfile } from "../../../core/interrupt-profile.ts"
import { loadWafflify } from "../../../interrupt/wafflify-prepare.ts"
import { HEAD_BYTES } from "../../../kernel/abi/exec-request.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { HEADER_BYTES, I32, joined } from "../../../kernel/worker/wasm-code.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { compileWat } from "../../fixtures/compile-wat.ts"
import { auditKernel } from "../audit/kernel.ts"
import { adapt, bootWith } from "../check.ts"
import { Errno, exited } from "../../../kernel/tables/layout.ts"
import { packed } from "../packed.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "../worker/driver.ts"
import { build } from "../worker/module.ts"
import { openLanes } from "./lane-page.ts"
import { bytesOf, LARGE } from "./one-file/programs.ts"

const TARGET = "/usr/bin/old"
const CALLER = "/usr/bin/caller"
const HANG_MS = 30000
/** What the console has to say, once for each file. */
const NAMED = expect.stringContaining("unsupported import runtime_proc.poll")

/** Pack a module with an ordinary import, then restore its former name without changing its size. */
async function oldProgram(note = "note"): Promise<Uint8Array<ArrayBuffer>> {
  const raw = build({
    imports: [
      { module: "runtime_proc", name: "stub", params: [I32, I32, I32, I32], results: [I32] },
    ],
    functions: [{ export: "_start", code: [] }],
    customs: [["padding", new Uint8Array(LARGE)]],
  })
  // Put the import beyond the header that is read when the name is found.
  const prefix = withSection(raw.slice(0, HEADER_BYTES), note, new Uint8Array(512))
  const { bytes } = await packed("old", joined([prefix, raw.subarray(HEADER_BYTES)]))
  const at = Buffer.from(bytes).indexOf("stub")
  expect(at).toBeGreaterThan(HEAD_BYTES)
  bytes.set(bytesOf("poll"), at)
  expect(WebAssembly.Module.imports(new WebAssembly.Module(bytes))).toContainEqual({
    module: "runtime_proc",
    name: "poll",
    kind: "function",
  })
  return bytes
}

// The executable, argv and empty environment of a binary exec or spawn request.
const REQUEST = String.raw`
  (data (i32.const 0) "\40\00\00\00\20\00\00\00\28\00\00\00")
  (data (i32.const 32) "\40")
  (data (i32.const 64) "${TARGET}\00")`
const COMMON = `
  (import "runtime_proc" "waitid" (func $wait (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))`

/** Its status is why the other program can't start. */
const starting = (name: string, size: number) =>
  compileWat(
    "caller.wat",
    `(module ${COMMON}
      (import "runtime_proc" "${name}" (func $start (param i32 i32) (result i32)))
      (memory (export "memory") 1) ${REQUEST}
      (func (export "_start") (local $result i32)
        (local.set $result (call $start (i32.const 0) (i32.const ${size})))
        (if (i32.ne (call $wait (i32.const 0) (i32.const 0) (i32.const 5) (i32.const 128))
                    (i32.const ${-Errno.CHILD})) (then unreachable))
        (call $exit (i32.sub (i32.const 0) (local.get $result)))))`,
  )
/** One Worker with both programs, and what it tells. */
async function booted(caller: Uint8Array, old: Uint8Array) {
  const told: string[] = []
  const host = await bootWith(
    [
      { id: "caller", path: CALLER, aliases: [] },
      { id: "old", path: TARGET, aliases: [] },
    ],
    (id) => (id === "old" ? old : caller),
    undefined,
    { spread: Spread.NONE, sliceMs: Infinity, diagnostic: (text) => told.push(text) },
  )
  return { host, told }
}

for (const [name, size] of [
  ["spawn", 36],
  ["exec", 12],
] as const) {
  test(
    `${name} of a program that is compiled first returns ENOEXEC and names the retired import`,
    async () => {
      const { host, told } = await booted(await starting(name, size), await oldProgram())
      expect((await sh(host, "", { argv: [CALLER] })).status).toBe(Errno.NOEXEC)
      expect(told).toEqual([NAMED])
      expect(auditKernel(host.kernel)).toEqual([])
    },
    HANG_MS,
  )
  test(
    `${name} of a lane with a retired import returns ENOEXEC and leaves no child`,
    async () => {
      const caller = await starting(name, size)
      const old = await oldProgram()
      const told: string[] = []
      const diagnostic = (text: string) => void told.push(text)
      const lanes = await openLanes({ caller, old }, ["old"], { wanted: () => {} }, { diagnostic })
      try {
        const { host, kernel } = lanes
        const first = lanes.start(CALLER)
        const fromImage = await lanes.ended()
        const { root } = await sceneOf(host)
        const stored = await oldProgram("stored")
        lanes.vouched.add(await sourceOf(stored), stored.length)
        root.put(TARGET, stored, 0o755)
        adapt(host.files, host.image, TARGET)
        const second = lanes.start(CALLER)
        expect([fromImage, await lanes.ended()]).toEqual([
          [first, exited(Errno.NOEXEC)],
          [second, exited(Errno.NOEXEC)],
        ])
        // It was refused for good, so nobody compiles it before its next start only to name it once more.
        await host.compileAhead(TARGET)
        expect(told).toEqual([NAMED, NAMED])
        expect(auditKernel(kernel)).toEqual([])
      } finally {
        lanes.close()
      }
    },
    HANG_MS,
  )
}

test(
  "a fork child can report a retired import on both cold and repeated exec",
  async () => {
    const prepare = await loadWafflify()
    const source = await compileWat(
      "fork.wat",
      `(module ${COMMON}
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
    (import "runtime_proc" "fork_resume" (func $resume (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 2) ${REQUEST}
    (global (mut i32) (i32.const 1024))
    (func (export "_start")
      (if (call $reserve) (then unreachable))
      (drop (call $suspend (i32.const 1024) (i32.const 65536)))
      (if (i32.eqz (call $resume))
        (then (call $exit (i32.sub (i32.const 0) (call $exec (i32.const 0) (i32.const 12))))))
      (if (call $wait (i32.const 0) (i32.const 0) (i32.const 4) (i32.const 128)) (then unreachable))
      (call $exit (i32.load (i32.const 136)))))`,
    )
    const caller = prepare(source, InterruptProfile.Ordinary).bytes
    const old = await oldProgram()
    expect(old.length).toBeGreaterThan(LARGE)
    const { host, told } = await booted(caller, old)
    const attempt = async () => (await sh(host, "", { argv: [CALLER] })).status
    expect([await attempt(), await attempt()]).toEqual([Errno.NOEXEC, Errno.NOEXEC])
    expect(told).toEqual([NAMED])
    expect(auditKernel(host.kernel)).toEqual([])
  },
  HANG_MS,
)
