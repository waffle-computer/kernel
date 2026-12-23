/** The programs of a run. Each kernel has its own, because they need not be from the same release or C library. */
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { ProgramRow } from "../hosts/machine.ts"
import { MANIFEST, programsFrom, RECEIPTS } from "../hosts/programs.ts"
import { type Built, buildForKernels, type Guest, pathOf } from "./guests.ts"
import { Kernel } from "./names.ts"
import { releasedPrograms } from "./places.ts"
import { type Plan, planned } from "./plan.ts"
import { buildForToday, todayPrograms } from "./today.ts"

export type GuestsOfSuites = ReadonlyMap<string, readonly Guest[]>
/** Suites may share some. */
export const eachOnce = (guests: GuestsOfSuites): Guest[] =>
  Array.from(
    new Map(
      Array.from(guests.values()).flatMap((all) => all.map((one) => [one.name, one])),
    ).values(),
  )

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
  const build = kernel === Kernel.Today ? buildForToday : buildForKernels
  const built = new Map<string, Built>()
  for (const one of await build(eachOnce(guests), out)) built.set(one.guest.name, one)
  for (const [suite, all] of guests) {
    const listed = all.filter(({ isApart }) => !isApart)
    const own = listed.map((one): ProgramRow => ({ id: one.name, path: pathOf(one), aliases: [] }))
    const programs = (await theirs.rows()).concat(own)
    const receipts = (await theirs.receipts()).concat(
      listed.map(({ name }) => built.get(name)!.receipt),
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
