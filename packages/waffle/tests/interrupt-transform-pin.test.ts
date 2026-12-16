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
    revision: 51,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "51408f44e7b3d3f54761798e8eca38b989262b2149202fc5f1b2a6fb79801401",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "8d1042e3c573b123b2ac669cd3da706ce0e5ddcaa96ef8470f6a518d3545db87",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "79eee0d18160e161c484e3062b45a0393979a1590baca12b680f0e7fe11f9467",
    },
  })
})
