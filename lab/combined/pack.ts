/**
 * Prepares the programs once, as a release would: each with what the kernel has to know about it, and with the module that
 * its forked processes go on in, inside when that is small and otherwise as a file of its own. With `--checked` a test can
 * also read their globals. Usage: bun pack.ts OUT_DIR [--checked]
 */
import { mkdir } from "node:fs/promises"
import { gzipSync } from "node:zlib"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { companionOf, FORK_SECTION, forkPartsOf, sectionOf } from "./compile.ts"
import { PROGRAMS, WAFFLIFY } from "./places.ts"
import { prepare } from "./prepare.ts"
import type { ProgramRow } from "./system-image.ts"

const [out, checked] = process.argv.slice(2) as [string, string | undefined]
const { programs } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: ProgramRow[] }
const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
/** So that a small shell needs no second download. */
const INSIDE_BYTES = 64 * 1024
const CUSTOM_SECTION = 0
const LOW_BITS = 0x7f
const u32 = (value: number): number[] => (value > LOW_BITS ? [(value & LOW_BITS) | (LOW_BITS + 1)].concat(u32(value >>> 7)) : [value])
const kib = (bytes: Uint8Array): string => `${(gzipSync(bytes, { level: 9 }).length / 1024).toFixed(1)}`
function withSection(bytes: Uint8Array, name: string, content: Uint8Array): Uint8Array<ArrayBuffer> {
  const inside = Buffer.concat([new Uint8Array(u32(name.length)), new TextEncoder().encode(name), content])
  return new Uint8Array(Buffer.concat([bytes, new Uint8Array([CUSTOM_SECTION].concat(u32(inside.length))), inside]))
}
/** Undefined for a program that the kernel cannot run yet, which stays as it is. */
function prepared(source: Uint8Array<ArrayBuffer>): ReturnType<typeof prepare> | undefined {
  try {
    return prepare(source, checked === "--checked")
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
  const { bytes, first: { pages, from, length }, again, shared, long } = ready
  const fork = forkPartsOf(new WebAssembly.Module(bytes), source)
  const companion = fork && companionOf(source, (whole) => synthesize(whole).bytes)
  const isInside = companion && companion.length <= INSIDE_BYTES
  const [name, about] = sectionOf({ id, first: { pages, from, length }, again, shared, long, fork })
  const packed = withSection(isInside ? withSection(bytes, FORK_SECTION, companion) : bytes, name, new TextEncoder().encode(about))
  await Bun.write(`${out}/${id}.wasm`, packed)
  if (companion && !isInside) await Bun.write(`${out}/${id}.fork.wasm`, companion)
  console.log(id, `KiB after gzip: ${kib(source)}, packed ${kib(packed)}`, companion ? `${isInside ? "with" : "and"} ${kib(companion)} for its forks` : "")
}
await Bun.write(`${out}/manifest.json`, JSON.stringify({ programs }))
process.exit(0)
