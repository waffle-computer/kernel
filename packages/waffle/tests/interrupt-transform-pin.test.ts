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
    revision: 61,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "f4ef6d8a110dd78a5c711d56988c83ecfd01c92b491d462314caace780bc7134",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "bab37a508abf7afc349d97f3d1fb7d87fe1970999bcb9e1ef317222bbd2ae86e",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "769da24df0c5b4ba41cc1280d81ac134b55b724ab28fa948f5573603470196d2",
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
