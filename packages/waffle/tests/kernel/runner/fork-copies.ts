/**
 * Makes one program whose copies for `fork` come in two files. `forks` starts it, and nobody else has to.
 * Arguments: OUT PROGRAM [SHARE], such as `1/4`.
 *
 * Of the released `bash` it makes them once for each function that its first file has: with that function in the second
 * file instead. A share is some of those. `OUT/bash/functions.json` says which functions those are.
 *
 * `OUT/PROGRAM/WHAT/` has the program and its two files. WHAT is `usual`, or the number of the function that was taken out.
 * `OUT/PROGRAM/whole/` has all copies in one file, and `other/` those of another build.
 *
 * `two-ways` gets its two files from the program build's own step, in `usual/`. `older/` is the same program with another
 * list of functions.
 */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import {
  loadProgramPacking,
  loadWafflifyPreparation,
  stripWasmNames,
} from "../../../../../tools/program-build-tools.ts"
import { programCopySuffixes } from "../../../../../tools/program-pack.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { bashFunctions } from "../noted-forks.ts"
import { APART, packed, TWO_WAYS, TWO_WAYS_THREADS } from "../packed.ts"
import { buildForKernels } from "./guests.ts"
import { BASH_FUNCTIONS, PACKAGE, releasedPrograms } from "./places.ts"

type Bytes = Uint8Array<ArrayBuffer>
/** What is on the stack of `TWO_WAYS` in both of its forks, beside one function that only this one has. */
const ALWAYS = ["_start", "__main_void", "main", "fork"]

/** Writes a program and its files of copies to `OUT/ID/WHAT/`. */
async function write(id: string, what: string, program: Bytes, copies: readonly Bytes[]) {
  const files = copies.map((bytes, file) => ({
    ending: programCopySuffixes[file] as string,
    bytes,
  }))
  const all = [{ ending: ".wasm", bytes: program }].concat(files)
  await Promise.all(
    all.map(({ ending, bytes }) => Bun.write(join(out, id, what, id + ending), bytes)),
  )
}
async function whole(id: string, source: Bytes): Promise<void> {
  // The same program with one more section, so its copies are those of another build.
  const other = withSection(source, "x", new Uint8Array())
  for (const [what, program] of Object.entries({ whole: source, other })) {
    const { bytes, copies } = await packed(id, program, APART)
    await write(id, what, bytes, copies)
  }
}
async function split(
  id: string,
  source: Bytes,
  what: string,
  usual: readonly number[],
): Promise<void> {
  const { bytes, copies } = await packed(id, source, { ...APART, usual })
  await write(id, what, bytes, copies)
}
async function shell(id: string, share: string): Promise<void> {
  const released = await releasedPrograms()
  const source = undone(await Bun.file(join(released, `${id}.wasm`)).bytes())
  const functions = await bashFunctions(released)
  const { usual } = functions
  const without = (taken: number) => (): Promise<void> =>
    split(
      id,
      source,
      String(taken),
      usual.filter((each) => each !== taken),
    )
  const jobs = [
    async (): Promise<void> => {
      await Bun.write(join(out, id, BASH_FUNCTIONS), JSON.stringify(functions))
      await whole(id, source)
    },
    () => split(id, source, "usual", usual),
  ].concat(usual.map(without))
  const [at, of] = share.split("/").map(Number) as [number, number]
  for (const [number, job] of jobs.entries()) if (number % of === at - 1) await job()
}
/** Made as in the program build, which knows the functions by their names. */
async function twoWays(): Promise<void> {
  const raw = join(out, "raw")
  await mkdir(raw, { recursive: true })
  const source = join(PACKAGE, `tests/kernel/guests/forks/${TWO_WAYS}.c`)
  const guest = { source, isUnprepared: true }
  await buildForKernels(
    [
      { ...guest, name: TWO_WAYS, isThreaded: false },
      { ...guest, name: TWO_WAYS_THREADS, isThreaded: true, flags: ["-DWITH_THREADS"] },
    ],
    raw,
  )
  const [prepare, packing] = await Promise.all([loadWafflifyPreparation(), loadProgramPacking()])
  const lists = { usual: "often", older: "seldom" }
  for (const id of [TWO_WAYS, TWO_WAYS_THREADS]) {
    const named = await Bun.file(join(raw, `${id}.wasm`)).bytes()
    for (const [what, own] of Object.entries(lists)) {
      const usualForks = ALWAYS.concat(own)
      const { bytes, files = [] } = packing(prepare, { id, usualForks, ...APART }).prepare(
        stripWasmNames(named),
        named,
      )
      if (files.length !== 2) throw new Error(`${files.length} files of copies instead of two`)
      const copies = files.map((file) => new Uint8Array(file.bytes))
      await write(id, what, new Uint8Array(bytes), copies)
    }
  }
}
const [out, program, share = "1/1"] = process.argv.slice(2) as [string, string, string?]
if (program === TWO_WAYS) await twoWays()
else await shell(program, share)
process.exit(0)
