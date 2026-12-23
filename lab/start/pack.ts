/**
 * Prepares the programs ahead of time, as `lab/combined/pack.ts` does, and lists what a page has to know about each.
 * Afterwards an engine can compile them straight from the network.
 * Usage: bun pack.ts OUT_DIR [checked]
 * `checked` adds what the comparison of a kept instance with a new one needs.
 */
import { mkdir, rm } from "node:fs/promises"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { companionOf, forkFile } from "../combined/compile.ts"
import { buildOf, type ForkList, packed as pack, usualAndRest } from "../combined/packed.ts"
import { PROGRAMS, WAFFLIFY } from "../combined/places.ts"
import type { ProgramRow } from "../combined/system-image.ts"
import type { PackedProgram } from "./programs.ts"

/** Which functions are on the stack when these builds of the shells and of `git` fork. */
const LISTS = `${import.meta.dir}/../../packages/waffle/tests/kernel/worker/fork-lists/libc-543e86e4`
const [out, checked] = process.argv.slice(2) as [string, string?]
const { programs } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: ProgramRow[] }
const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
const zipped = (bytes: Uint8Array): string => JSON.stringify({
  gzip: gzipSync(bytes, { level: 9 }).length,
  // The strongest setting takes a minute for the large ones.
  brotli: checked || bytes.length > 2 ** 19 ? 0 : brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
})
async function listOf(id: string): Promise<ForkList | undefined> {
  const file = Bun.file(`${LISTS}/${id}.json`)
  return (await file.exists()) ? ((await file.json()) as ForkList) : undefined
}
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
const packed: PackedProgram[] = []
for (const { id, path, aliases } of programs) {
  const source = new Uint8Array(await Bun.file(`${PROGRAMS}/${id}.wasm`).arrayBuffer())
  const { bytes, copies, isInside, note } = await pack(id, source, { all: (whole) => companionOf(whole, (from) => synthesize(from).bytes), parts: usualAndRest }, { checked: checked !== undefined, list: await listOf(id) })
  await Bun.write(`${out}/${id}.wasm`, bytes)
  if (!isInside) for (const [file, module] of copies.entries()) await Bun.write(`${out}/${forkFile(id, file)}`, module)
  packed.push({ id, path, aliases, size: bytes.length, source: buildOf(bytes) })
  const forks = copies.map((copy) => `${copy.length} ${zipped(copy)}`).join(" and ")
  console.log(id, "released", source.length, zipped(source), "prepared", bytes.length, zipped(bytes), forks && `copies for forks ${isInside ? "inside" : "beside"} ${forks}`, note)
}
await Bun.write(`${out}/packed.json`, JSON.stringify(packed))
console.log("manifest", zipped(new Uint8Array(await Bun.file(`${out}/packed.json`).arrayBuffer())))
process.exit(0)
