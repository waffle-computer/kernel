/**
 * Prepares the programs once, as a release would: each with what the kernel has to know about it, and with the module that
 * its forked processes go on in as a file of its own. Usage: bun pack.ts OUT_DIR
 */
import { mkdir } from "node:fs/promises"
import { gzipSync } from "node:zlib"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { companionOf, forkPartsOf, sectionOf } from "./compile.ts"
import { PROGRAMS, WAFFLIFY } from "./places.ts"
import { prepare } from "./prepare.ts"
import type { ProgramRow } from "./system-image.ts"

const [out] = process.argv.slice(2) as [string]
const { programs } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: ProgramRow[] }
const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
const CUSTOM_SECTION = 0
const LOW_BITS = 0x7f
const u32 = (value: number): number[] => (value > LOW_BITS ? [(value & LOW_BITS) | (LOW_BITS + 1)].concat(u32(value >>> 7)) : [value])
const kib = (bytes: Uint8Array): string => `${(gzipSync(bytes, { level: 9 }).length / 1024).toFixed(1)}`
function withSection(bytes: Uint8Array, section: readonly [string, string]): Uint8Array<ArrayBuffer> {
  const [name, content] = section.map((part) => new TextEncoder().encode(part)) as [Uint8Array, Uint8Array]
  const inside = Buffer.concat([new Uint8Array(u32(name.length)), name, content])
  return new Uint8Array(Buffer.concat([bytes, new Uint8Array([CUSTOM_SECTION].concat(u32(inside.length))), inside]))
}
/** Undefined for a program that the kernel cannot run yet, which stays as it is. */
function prepared(source: Uint8Array<ArrayBuffer>): ReturnType<typeof prepare> | undefined {
  try {
    return prepare(source)
  } catch (error) {
    console.log("left as it is:", String(error))
    return undefined
  }
}

await mkdir(out, { recursive: true })
for (const { id } of programs) {
  const source = new Uint8Array(await Bun.file(`${PROGRAMS}/${id}.wasm`).arrayBuffer())
  const ready = prepared(source)
  if (!ready) {
    await Bun.write(`${out}/${id}.wasm`, source)
    continue
  }
  const { bytes, first: { pages, from, length }, again, shared } = ready
  const fork = forkPartsOf(new WebAssembly.Module(bytes), source)
  const packed = withSection(bytes, sectionOf({ id, first: { pages, from, length }, again, shared, fork }))
  await Bun.write(`${out}/${id}.wasm`, packed)
  const companion = fork && companionOf(source, (whole) => synthesize(whole).bytes)
  if (companion) await Bun.write(`${out}/${id}.fork.wasm`, companion)
  console.log(id, `KiB after gzip: ${kib(source)}, packed ${kib(packed)}`, companion ? `and ${kib(companion)} for its forks` : "")
}
await Bun.write(`${out}/manifest.json`, JSON.stringify({ programs }))
process.exit(0)
