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
    revision: 58,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "c160574f57e292d0576b70f49f12b6552cd6614f785edcc1629647f255331a8c",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "9e2ad0788df563017c3bdf82ed8d86d0cfbf68c1da3acd54bc4d2e24aac3a024",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "6f9f84b2a5eb255bd296c307795996c22b8b5fff89df3cd422f684996a4eab74",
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
