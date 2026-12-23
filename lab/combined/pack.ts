/**
 * Prepares the programs once, as a release would: each with what the kernel has to know about it, and with the copies of
 * its functions that its forked processes go on in. Few copies are inside the program, many are a file of their own. For a
 * program with a list of the functions that are on its stack when it usually forks they are two files, and most users never
 * need the second. With `--checked` a test can also read the programs' globals.
 * Usage: bun pack.ts OUT_DIR [--checked] [--lists DIRECTORY]
 */
import { mkdir } from "node:fs/promises"
import { gzipSync } from "node:zlib"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { companionOf, forkFile } from "./compile.ts"
import { type ForkList, packed, type Synthesizers, usualAndRest } from "./packed.ts"
import { PROGRAMS, WAFFLIFY } from "./places.ts"
import type { ProgramRow } from "./system-image.ts"

const [out, ...flags] = process.argv.slice(2) as [string, ...string[]]
const checked = flags.includes("--checked")
const lists = flags.includes("--lists") ? flags[flags.indexOf("--lists") + 1] : undefined
const { programs } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: ProgramRow[] }
const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
const make: Synthesizers = { all: (source) => companionOf(source, (whole) => synthesize(whole).bytes), parts: usualAndRest }
const kib = (bytes: Uint8Array): string => `${(gzipSync(bytes, { level: 9 }).length / 1024).toFixed(1)}`
async function listOf(id: string): Promise<ForkList | undefined> {
  const file = Bun.file(`${lists}/${id}.json`)
  return lists !== undefined && (await file.exists()) ? ((await file.json()) as ForkList) : undefined
}

await mkdir(out, { recursive: true })
for (const { id } of programs) {
  const source = new Uint8Array(await Bun.file(`${PROGRAMS}/${id}.wasm`).arrayBuffer())
  const { bytes, copies, isInside, note } = await packed(id, source, make, { checked, list: await listOf(id) })
  await Bun.write(`${out}/${id}.wasm`, bytes)
  if (!isInside) for (const [file, module] of copies.entries()) await Bun.write(`${out}/${forkFile(id, file)}`, module)
  const parts = copies.map(kib).join(" + ")
  console.log(id, `KiB after gzip: ${kib(source)}, packed ${kib(bytes)}`, parts && `${isInside ? "with" : "and"} ${parts} for its forks`, note)
}
await Bun.write(`${out}/manifest.json`, JSON.stringify({ programs }))
process.exit(0)
