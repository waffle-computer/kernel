/**
 * Makes `dash` and `bash` whose copies for `fork` come in two files, once for each function on their lists: with that
 * function in the second file instead of the first. `forks` starts it, and nobody else has to.
 *
 * `OUT/PROGRAM.wasm` asks for two files, and `OUT/PROGRAM/WHAT.wasm` and `.rest.wasm` are those. WHAT is `usual`, or the
 * number of the function that was taken out. `OUT/whole` has all copies in one file, and `other` those of another build.
 */
import { join } from "node:path"
import { companionOf } from "../../../../../lab/combined/compile.ts"
import {
  type ForkList,
  packed,
  type Synthesizers,
  usualAndRest,
  withSection,
} from "../../../../../lab/combined/packed.ts"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { LAB, PACKAGE, releasedPrograms } from "./places.ts"

const AT_ONCE = 6
type Bytes = Uint8Array<ArrayBuffer>

const [out] = process.argv.slice(2) as [string]
const released = await releasedPrograms()
const synthesize = await loadWafflifyCompanion(
  Bun.pathToFileURL(join(PACKAGE, "interrupt/wafflify.wasm")),
)
const make: Synthesizers = {
  all: (source) => companionOf(source, (whole) => synthesize(whole).bytes),
  parts: usualAndRest,
}
/** All copies are files of their own. */
const APART = { insideBytes: 0 }

async function whole(id: string, source: Bytes): Promise<void> {
  const { bytes, copies } = await packed(id, source, make, APART)
  // The same program with one more section, so its copies are those of another build.
  const other = await packed(id, withSection(source, "x", new Uint8Array()), make, APART)
  await Promise.all([
    Bun.write(join(out, "whole", `${id}.wasm`), bytes),
    Bun.write(join(out, "whole", `${id}.fork.wasm`), copies[0]!),
    Bun.write(join(out, id, "other.wasm"), other.copies[0]!),
  ])
}
async function split(id: string, source: Bytes, what: string, list: ForkList): Promise<void> {
  const { bytes, copies } = await packed(id, source, make, { ...APART, list })
  if (copies.length !== 2) throw new Error(`the list of ${id} is for another build`)
  await Promise.all([
    Bun.write(join(out, `${id}.wasm`), bytes),
    Bun.write(join(out, id, `${what}.wasm`), copies[0]!),
    Bun.write(join(out, id, `${what}.rest.wasm`), copies[1]!),
  ])
}
async function jobsOf(id: string): Promise<(() => Promise<void>)[]> {
  const source = await Bun.file(join(released, `${id}.wasm`)).bytes()
  const list = (await Bun.file(join(LAB, "programs/fork-lists", `${id}.json`)).json()) as ForkList
  const without = (taken: number) => (): Promise<void> => {
    const functions = list.functions.filter((each) => each !== taken)
    return split(id, source, String(taken), { ...list, functions })
  }
  return [() => whole(id, source), () => split(id, source, "usual", list)].concat(
    list.functions.map(without),
  )
}
const jobs = (await Promise.all(["dash", "bash"].map(jobsOf))).flat().values()
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (const job of jobs) await job()
  }),
)
process.exit(0)
