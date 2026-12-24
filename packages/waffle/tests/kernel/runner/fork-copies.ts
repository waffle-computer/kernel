/**
 * Makes one program whose copies for `fork` come in two files. `forks` starts it, and nobody else has to.
 * Arguments: OUT PROGRAM [SHARE], such as `1/4`.
 *
 * Of `dash` and `bash` it makes them once for each function on their lists: with that function in the second file instead
 * of the first. A share is some of those.
 *
 * `OUT/PROGRAM.wasm` asks for two files, and `OUT/PROGRAM/WHAT.wasm` and `.rest.wasm` are those. WHAT is `usual`, or the
 * number of the function that was taken out. `OUT/whole` has all copies in one file, and `other` those of another build.
 *
 * `two-ways` gets its two files from the program build's own step. They are beside it in `OUT`.
 */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import {
  loadProgramPacking,
  loadWafflifyPreparation,
  stripWasmNames,
} from "../../../../../tools/program-build-tools.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { APART, type ForkList, packed, TWO_WAYS } from "../packed.ts"
import { buildForKernels } from "./guests.ts"
import { FORK_LISTS, PACKAGE, releasedPrograms } from "./places.ts"

type Bytes = Uint8Array<ArrayBuffer>
/** What is on the stack of `TWO_WAYS` in one of its two forks. The other has `seldom` instead of `often`. */
const OFTEN = ["_start", "__main_void", "main", "often", "fork"]

async function whole(id: string, source: Bytes): Promise<void> {
  const { bytes, copies } = await packed(id, source, APART)
  // The same program with one more section, so its copies are those of another build.
  const other = await packed(id, withSection(source, "x", new Uint8Array()), APART)
  await Promise.all([
    Bun.write(join(out, "whole", `${id}.wasm`), bytes),
    Bun.write(join(out, "whole", `${id}.fork.wasm`), copies[0]!),
    Bun.write(join(out, id, "other.wasm"), other.copies[0]!),
  ])
}
async function split(id: string, source: Bytes, what: string, list: ForkList): Promise<void> {
  const { bytes, copies } = await packed(id, source, { ...APART, list })
  await Promise.all([
    Bun.write(join(out, `${id}.wasm`), bytes),
    Bun.write(join(out, id, `${what}.wasm`), copies[0]!),
    Bun.write(join(out, id, `${what}.rest.wasm`), copies[1]!),
  ])
}
async function shell(id: string, share: string): Promise<void> {
  const released = await releasedPrograms()
  const source = await Bun.file(join(released, `${id}.wasm`)).bytes()
  const list = (await Bun.file(join(FORK_LISTS, `${id}.json`)).json()) as ForkList
  const without = (taken: number) => (): Promise<void> => {
    const functions = list.functions.filter((each) => each !== taken)
    return split(id, source, String(taken), { ...list, functions })
  }
  const jobs = [() => whole(id, source), () => split(id, source, "usual", list)].concat(
    list.functions.map(without),
  )
  const [at, of] = share.split("/").map(Number) as [number, number]
  for (const [number, job] of jobs.entries()) if (number % of === at - 1) await job()
}
/** Made as in the program build, which knows the functions by their names. */
async function twoWays(): Promise<void> {
  const raw = join(out, "raw")
  await mkdir(raw, { recursive: true })
  const source = join(PACKAGE, `tests/kernel/guests/forks/${TWO_WAYS}.c`)
  await buildForKernels([{ name: TWO_WAYS, source, isUnprepared: true }], raw)
  const named = await Bun.file(join(raw, `${TWO_WAYS}.wasm`)).bytes()
  const [prepare, packing] = await Promise.all([loadWafflifyPreparation(), loadProgramPacking()])
  const { bytes, files = [] } = packing(prepare, {
    id: TWO_WAYS,
    usualForks: OFTEN,
    ...APART,
  }).prepare(stripWasmNames(named), named)
  if (files.length !== 2) throw new Error(`${files.length} files of copies instead of two`)
  const modules = [{ suffix: ".wasm", bytes }].concat(files)
  await Promise.all(modules.map((each) => Bun.write(join(out, TWO_WAYS + each.suffix), each.bytes)))
}
const [out, program, share = "1/1"] = process.argv.slice(2) as [string, string, string?]
if (program === TWO_WAYS) await twoWays()
else await shell(program, share)
process.exit(0)
