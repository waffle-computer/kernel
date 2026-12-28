/** CI keys the cache from the same addresses and digests that the C compiler's runner uses. */
import { readWasiLibcPin } from "../../../../../tools/wasi-libc-install.ts"
import { fetchedSource, PACKAGE, type Remote } from "./places.ts"

const RAW = "https://raw.githubusercontent.com"
const { sourceUrl, sourceSha256 } = readWasiLibcPin(PACKAGE)
/** The version of `libc-test` that the tests of our C library were written for. The library's own build names it too. */
export const LIBC_TEST_COMMIT = "18e28496adee3d84fefdda6efcb9c5b8996a2398"
export const PINNED_SOURCES = {
  kilo: {
    url: `${RAW}/antirez/kilo/323d93b29bd89a2cb446de90c4ed4fea1764176e/kilo.c`,
    sha256: "4a44dd0e41670a9e49ecccb338ee199334f0dd472fc7f86467569cf99c391abe",
  },
  more: {
    url: `${RAW}/landley/toybox/6a0c0ef5eeb2c43e4feef9781398c1718b8bddcb/toys/pending/more.c`,
    sha256: "07d416c4c093b6ab20894b7ae9f0ce3b19c41af81d55f2c6f460467148f28060",
  },
  libc: { url: sourceUrl, sha256: sourceSha256 },
  libcTest: {
    url: `https://github.com/bytecodealliance/libc-test/archive/${LIBC_TEST_COMMIT}.tar.gz`,
    sha256: "5838fed9a3a46c845359e5bc18173624e431ce46eee6c645e49948c8578bc099",
  },
} satisfies Record<string, Remote>

if (import.meta.main) {
  const pins = Object.values(PINNED_SOURCES)
  if (process.argv.includes("--cache-key")) {
    const key = new Bun.CryptoHasher("sha256").update(JSON.stringify(pins)).digest("hex")
    console.log(`key=kernel-test-sources-${key}`)
  } else await Promise.all(pins.map((pin) => fetchedSource(pin)))
}
