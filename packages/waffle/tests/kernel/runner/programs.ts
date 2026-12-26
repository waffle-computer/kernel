/** The programs of a run. Each kernel has its own, because they need not be from the same release or C library. */
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ProgramRow } from "../hosts/machine.ts"
import type { PreparedReceipt } from "../../../core/wasi/prepared-receipt.ts"
import { MANIFEST, programsFrom, RECEIPTS } from "../hosts/programs.ts"
import { type Built, buildForKernels, type Guest, pathOf } from "./guests.ts"
import { Kernel } from "./names.ts"
import { releasedPrograms } from "./places.ts"
import { type Plan, planned } from "./plan.ts"
import { buildForToday, todayPrograms } from "./today.ts"

export type GuestsOfSuites = ReadonlyMap<string, readonly Guest[]>
/** Suites may share some. Two that differ can't have one name, because each is built into the file `NAME.wasm`. */
export function eachOnce(guests: GuestsOfSuites): Guest[] {
  const all = new Map<string, Guest>()
  for (const one of Array.from(guests.values()).flat()) {
    const other = all.get(one.name) ?? one
    if (!isDeepStrictEqual(madeOf(one), madeOf(other)))
      throw new Error(
        `two programs are called ${one.name}: ${sourceName(other)} and ${sourceName(one)}`,
      )
    all.set(one.name, one)
  }
  return Array.from(all.values())
}
/** Every suite of a run finds the files of the tests before the released ones, so with this name it would get the wrong program. */
export function refuseReleasedNames(
  guests: readonly Guest[],
  released: readonly ProgramRow[],
): void {
  const taken = new Set(released.map(({ id }) => id))
  const same = guests.find(({ name }) => taken.has(name))
  if (same)
    throw new Error(
      `a program of the tests is called like a released one, ${same.name}: ${sourceName(same)}`,
    )
}
/** All that its file depends on. The rest says where a page finds it. */
const madeOf = ({ path: _path, isApart: _isApart, ...made }: Guest): object => made
const sourceName = ({ source }: Guest): string =>
  typeof source === "string" ? source : JSON.stringify(source)

const releasedFor = (kernel: Kernel): Promise<string> =>
  kernel === Kernel.Today ? todayPrograms() : releasedPrograms()

/** The compiled programs, and for each suite the lists of all programs that it has. */
export async function buildPrograms(
  kernel: Kernel,
  guests: GuestsOfSuites,
  folder: string,
): Promise<void> {
  const out = planned.programs(folder, kernel)
  await mkdir(out, { recursive: true })
  const released = await releasedFor(kernel)
  const theirs = programsFrom((name) => Bun.file(join(released, name)).arrayBuffer())
  const releasedRows = await theirs.rows()
  const wanted = eachOnce(guests)
  refuseReleasedNames(wanted, releasedRows)
  const build = kernel === Kernel.Today ? buildForToday : buildForKernels
  const built = new Map<string, Built>()
  for (const one of await build(wanted, out)) built.set(one.guest.name, one)
  for (const [suite, all] of guests) {
    const listed = all.filter(({ isApart }) => !isApart)
    const own = listed.map((one): ProgramRow => ({ id: one.name, path: pathOf(one), aliases: [] }))
    const programs = releasedRows.concat(own)
    const receipts = (await theirs.receipts()).concat(
      all.map(({ name }) => built.get(name)!.receipt),
    )
    const lists = planned.lists(folder, kernel, suite)
    await Bun.write(join(lists, MANIFEST), JSON.stringify({ programs }))
    await Bun.write(join(lists, RECEIPTS), JSON.stringify(oneForEachOutput(receipts)))
  }
}
interface Receipt {
  readonly output: { readonly sha256: string }
}
/** Two programs may be the same once they are prepared, and today's kernel wants one receipt for both. */
function oneForEachOutput(receipts: readonly unknown[]): unknown[] {
  const all = new Map<string, unknown>()
  for (const one of receipts as readonly (Receipt | undefined)[])
    if (one) all.set(one.output.sha256, one)
  return Array.from(all.values())
}

/** Finds a file of a program: one that only this suite has, one made for the tests, or a released one. */
export async function programFile(
  { folder, suite, kernel }: Pick<Plan, "folder" | "suite" | "kernel">,
  name: string,
): Promise<string> {
  const own = join(planned.lists(folder, kernel, suite), name)
  if (name === MANIFEST || name === RECEIPTS || existsSync(own)) return own
  const made = join(planned.programs(folder, kernel), name)
  return existsSync(made) ? made : join(await releasedFor(kernel), name)
}
/** What the build says about the program `name`, for an app that brings it along. */
export async function receiptOf(
  name: string,
  plan: Parameters<typeof programFile>[0],
): Promise<PreparedReceipt | undefined> {
  const [bytes, receipts] = await Promise.all([
    programFile(plan, `${name}.wasm`).then((path) => Bun.file(path).bytes()),
    programFile(plan, RECEIPTS).then((path) => Bun.file(path).json()),
  ])
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  return (receipts as PreparedReceipt[]).find(({ output }) => output.sha256 === sha256)
}
