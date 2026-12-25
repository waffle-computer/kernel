import { expect, test } from "bun:test"
import { INTERRUPT_REWRITER_REVISION } from "../interrupt/rewriter-internal.js"

const PINNED_SOURCES = [
  "interrupt/rewriter-internal.ts",
  "interrupt/binary.ts",
  "interrupt/bulk.ts",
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
    revision: 60,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "25bad5fe04717190afb5c90d781860e6620ea3102c48833ce9b37719541b7d08",
      "interrupt/binary.ts": "86ea8f219bb33e48a667a51a47be128666ca2e2ca47b634f8d7322300e602496",
      "interrupt/bulk.ts": "f23ae56b4c2ea0ffa0919354056f8278e5992f6d89ea40297c943be8ac48950d",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "17de04ba236d2e60383ef022d62d0cc243ecf71b90d9d7b8f549354030caa7da",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "edc110b58c19e3c8fa3633aed971e0a041d504b1a51078fad344ead4d93a2ccb",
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
