import { expect, test } from "bun:test"
import { INTERRUPT_REWRITER_REVISION } from "../interrupt/rewriter-internal.js"

const PINNED_SOURCES = [
  "interrupt/rewriter-internal.ts",
  "memory/limits.ts",
  "core/preview1-abi.ts",
  "memory/wasm-format.ts",
  "core/interrupt-profile.ts",
] as const

async function sha256(relativePath: string): Promise<string> {
  const bytes = await Bun.file(new URL(`../${relativePath}`, import.meta.url)).bytes()
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
}

test("the persistent interrupt revision pins the exact admission implementation", async () => {
  const hashes = Object.fromEntries(
    await Promise.all(PINNED_SOURCES.map(async (path) => [path, await sha256(path)] as const)),
  )
  expect(
    { revision: INTERRUPT_REWRITER_REVISION, hashes },
    "Bump INTERRUPT_REWRITER_REVISION and update its pinned hashes after any rewriter or limits-decoder edit",
  ).toEqual({
    revision: 59,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "6d6aa1407d7b1bb2f544e8d4d5821bd5d9b6e3fb4ff90bcb9ee3891ffa8fc0e4",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "3155fdf414a472f47694f888879dc62aa13572971d87bc6b78d9827f1a50b7f5",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "d5630de0dce554162e5ff6d057c9a3dde5c68e0cd3498c87922fcac9850e6397",
    },
  })
})

test("the Rust interrupt pass names the same revision as the TypeScript rewriter", async () => {
  const path = "crates/wafflify/src/interrupt/mod.rs"
  const source = await Bun.file(new URL(`../../../${path}`, import.meta.url)).text()
  expect(
    Number(/pub const REWRITER_REVISION: u32 = (\d+);/.exec(source)?.[1]),
    `REWRITER_REVISION in ${path} must equal INTERRUPT_REWRITER_REVISION in packages/waffle/interrupt/rewriter-internal.ts`,
  ).toBe(INTERRUPT_REWRITER_REVISION)
})
