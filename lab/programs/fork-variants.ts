/**
 * `dash` and `bash` with their forks' copies in two files, once for each function on their lists: with that function in
 * the second file instead of the first. Usage: bun fork-variants.ts OUT_DIRECTORY PROGRAMS_OF_ANOTHER_BUILD
 *
 * OUT/PROGRAM.wasm asks for two files, and OUT/PROGRAM/WHAT.wasm and .rest.wasm are those. WHAT is `usual`, or the number
 * of the function that was taken out. OUT/whole has the programs with all copies in one file, and `other` those of another build.
 */
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { companionOf } from "../combined/compile.ts"
import { type ForkList, packed, type Synthesizers, usualAndRest } from "../combined/packed.ts"
import { PROGRAMS, WAFFLIFY } from "../combined/places.ts"

export const VARIED = ["dash", "bash"] as const
const AT_ONCE = 6

type Bytes = Uint8Array<ArrayBuffer>
async function build(out: string, others: string): Promise<void> {
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const make: Synthesizers = { all: (source) => companionOf(source, (whole) => synthesize(whole).bytes), parts: usualAndRest }
  const whole = async (source: Bytes, id: string): Promise<readonly [Bytes, Bytes]> => {
    const { bytes, copies } = await packed(id, source, make, { insideBytes: 0 })
    return [bytes, copies[0]!]
  }
  const jobs = VARIED.flatMap((id) => {
    const source = Bun.file(`${PROGRAMS}/${id}.wasm`).bytes()
    const list = Bun.file(`${import.meta.dir}/../../packages/waffle/tests/kernel/worker/fork-lists/${id}.json`).json() as Promise<ForkList>
    const vary = async (what: string, functions: (all: readonly number[]) => readonly number[]): Promise<void> => {
      const { build: of, functions: all } = await list
      const { bytes, copies } = await packed(id, await source, make, { insideBytes: 0, list: { build: of, functions: functions(all) } })
      if (copies.length !== 2) throw new Error(`the list of ${id} is for another build`)
      await Promise.all([Bun.write(`${out}/${id}.wasm`, bytes), Bun.write(`${out}/${id}/${what}.wasm`, copies[0]!), Bun.write(`${out}/${id}/${what}.rest.wasm`, copies[1]!)])
    }
    return [
      () => vary("usual", (all) => all),
      async () => {
        const [bytes, copies] = await whole(await source, id)
        await Promise.all([Bun.write(`${out}/whole/${id}.wasm`, bytes), Bun.write(`${out}/whole/${id}.fork.wasm`, copies)])
        const [, others_] = await whole(await Bun.file(`${others}/${id}.wasm`).bytes(), id)
        await Bun.write(`${out}/${id}/other.wasm`, others_)
      },
    ].concat(ITEMS[id].map((taken) => () => vary(String(taken), (all) => all.filter((each) => each !== taken))))
  })
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let job = jobs.pop(); job; job = jobs.pop()) await job()
  }))
}
export const ITEMS = Object.fromEntries(await Promise.all(VARIED.map(async (id) => [id, ((await Bun.file(`${import.meta.dir}/../../packages/waffle/tests/kernel/worker/fork-lists/${id}.json`).json()) as ForkList).functions]))) as Readonly<Record<(typeof VARIED)[number], readonly number[]>>
if (import.meta.main) {
  const [out, others] = process.argv.slice(2) as [string, string]
  await build(out, others)
  process.exit(0)
}
