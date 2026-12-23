import { beforeAll, test } from "bun:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { InterruptProfile } from "../../packages/waffle/core/interrupt-profile.ts"
import { rewriteInterrupts } from "../../packages/waffle/interrupt/rewriter.ts"
import { loadWafflify } from "../../packages/waffle/interrupt/wafflify-prepare.ts"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import {
  DEFAULT_WASI_TARGET,
  readWasiLibcPin,
  resolveWasiSdk,
  WASI_TARGETS,
} from "../wasi-libc-install.ts"
import { build } from "./build.ts"
import { output, root } from "./sources.ts"

const BUILD_MS = 300_000
const PREPARE_MS = 60_000
const wafflify = await loadWafflify()
let guests: Awaited<ReturnType<typeof build>>

beforeAll(async () => {
  guests = await build()
}, BUILD_MS)

test("wasm32-wasip1 archives and linked client use no atomics or shared memory", () => {
  const { sdk } = resolveWasiSdk(readWasiLibcPin(join(root, "packages/waffle")))
  const dir = join(output, DEFAULT_WASI_TARGET)
  const client = guests[WASI_TARGETS.indexOf(DEFAULT_WASI_TARGET)].roundtrip
  const [memory] = parseModuleMemory(client)
  assert.equal(memory.kind, "private")
  assert.equal(memory.origin, "defined")
  // Clang advertises -matomics even when a source uses no atomic instructions.
  const features = WebAssembly.Module.customSections(
    new WebAssembly.Module(client),
    "target_features",
  )
  assert.equal(features.length, 1)
  assert.doesNotMatch(new TextDecoder().decode(features[0]), /atomics/)
  for (const file of [
    "libwayland-client.a",
    "libwayland-cursor.a",
    "libffi.a",
    "libxkbcommon.a",
    "roundtrip.wasm",
  ]) {
    const code = execFileSync(
      join(sdk, "bin/llvm-objdump"),
      ["-d", "--no-show-raw-insn", join(dir, file)],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
    )
    assert.match(code, /Disassembly of section CODE/, file)
    assert.doesNotMatch(code, /\batomic\.|<unknown>/, file)
  }
})

for (const [index, target] of WASI_TARGETS.entries()) {
  test(
    `${target} clients can be prepared for the kernel`,
    () => {
      const { roundtrip, keyboard, callbacks, theme, shm } = guests[index]!
      for (const bytes of [roundtrip, keyboard, callbacks, theme, shm]) {
        const [memory] = parseModuleMemory(bytes)
        const profile =
          memory!.kind === "private" ? InterruptProfile.Ordinary : InterruptProfile.Supervised
        assert.ok(WebAssembly.validate(rewriteInterrupts(bytes, { profile })))
        assert.ok(WebAssembly.validate(wafflify(bytes, profile).bytes))
      }
    },
    PREPARE_MS,
  )
}
