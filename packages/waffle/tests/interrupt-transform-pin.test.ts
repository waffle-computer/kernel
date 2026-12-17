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
    revision: 52,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "feb9f57f38cacb4e551c4ac13d3d8c1cf640b8c6297dc9d742a230d2cb33efc0",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "bf3982f15fcf685e199f959e93abdcabb85dc6b7ac07f060ac617cba1266537f",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "79eee0d18160e161c484e3062b45a0393979a1590baca12b680f0e7fe11f9467",
    },
  })
})
