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
    revision: 41,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "1b377bb9498c8db607ad05e5ef59f6deb0361b1b054388f907ac65eb0f11f777",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "367bc179a5803c54e7db5de6553064efdeaab72bd7d1f9465c9b197249073855",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "def77a9450ee3d1753d5a4d6a46238be8a5cb54f9015f65a6c83ac99b74bbb4f",
    },
  })
})
