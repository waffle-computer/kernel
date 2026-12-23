/** Builds everything that the chosen jobs need, once, into the folder of the run. */
import { existsSync } from "node:fs"
import { mkdir, readdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import type { ProgramRow } from "../hosts/machine.ts"
import { MANIFEST, programsFrom, RECEIPTS } from "../hosts/programs.ts"
import type { Job } from "./command.ts"
import { type Built, buildForKernels, buildForLinux, type Guest, pathOf } from "./guests.ts"
import { Engine, isBrowser } from "./names.ts"
import { newLibrary, releasedPrograms } from "./places.ts"
import { planned } from "./plan.ts"
import { buildSite } from "./sites.ts"
import { SUITES } from "./suites.ts"

export async function prepare(
  jobs: readonly Job[],
  wanted: readonly string[],
  folder: string,
): Promise<void> {
  const inBrowsers = jobs.filter(({ engine }) => isBrowser(engine))
  const sites = new Set(inBrowsers.map(({ suite, kernel }) => SUITES[suite]!.site(kernel)))
  const onLinux = jobs.filter(({ engine }) => engine === Engine.Linux)
  const onKernels = jobs.filter(({ engine }) => engine !== Engine.Linux)
  const [forLinux, forKernels] = await Promise.all([
    guestsOf(onLinux, wanted),
    guestsOf(onKernels, wanted),
  ])
  await Promise.all([
    ...Array.from(sites, (site) => buildSite(site, planned.site(folder, site))),
    buildLinux(forLinux, planned.linux(folder)),
    buildPrograms(forKernels, folder),
    ...Array.from(new Set(jobs.map(({ suite }) => suite)), (suite) =>
      SUITES[suite]!.build?.(folder),
    ),
  ])
}
type GuestsOfSuites = ReadonlyMap<string, readonly Guest[]>
async function guestsOf(jobs: readonly Job[], wanted: readonly string[]): Promise<GuestsOfSuites> {
  const guests = new Map<string, readonly Guest[]>()
  for (const suite of new Set(jobs.map((job) => job.suite)))
    guests.set(suite, (await SUITES[suite]!.guests?.(wanted)) ?? [])
  return guests
}
/** Suites may share some. */
const eachOnce = (guests: GuestsOfSuites): Guest[] =>
  Array.from(
    new Map(
      Array.from(guests.values()).flatMap((all) => all.map((one) => [one.name, one])),
    ).values(),
  )

async function buildLinux(guests: GuestsOfSuites, out: string): Promise<void> {
  await mkdir(out, { recursive: true })
  await buildForLinux(eachOnce(guests), out)
}
/** The compiled programs, and for each suite the lists of all programs that it has. */
async function buildPrograms(guests: GuestsOfSuites, folder: string): Promise<void> {
  const out = planned.programs(folder)
  await mkdir(out, { recursive: true })
  const released = await releasedPrograms()
  const theirs = programsFrom((name) => Bun.file(join(released, name)).arrayBuffer())
  const built = new Map<string, Built>()
  for (const one of await buildForKernels(eachOnce(guests), out)) built.set(one.guest.name, one)
  for (const [suite, all] of guests) {
    const listed = all.filter(({ isApart }) => !isApart)
    const own = listed.map((one): ProgramRow => ({ id: one.name, path: pathOf(one), aliases: [] }))
    const programs = await sharedFirst((await theirs.rows()).concat(own), [out, released])
    const receipts = (await theirs.receipts()).concat(
      listed.map(({ name }) => built.get(name)!.receipt),
    )
    const lists = planned.lists(folder, suite)
    await Bun.write(join(lists, MANIFEST), JSON.stringify({ programs }))
    await Bun.write(join(lists, RECEIPTS), JSON.stringify(oneForEachOutput(receipts)))
    if (SUITES[suite]!.usesNewLibrary) await addNewPrograms(lists)
  }
}
/** The new kernel gives a fork or a thread to another Worker only if it is one of so many programs of its list. */
const MOST_SHARED = 64
const SHARED = ["fork_resume", "thread-spawn"]
/** Puts the programs with forks and threads first, because those behind the first 64 would wait for ever. */
async function sharedFirst(
  rows: readonly ProgramRow[],
  folders: readonly string[],
): Promise<ProgramRow[]> {
  const isShared = async ({ id }: ProgramRow): Promise<boolean> => {
    const path = folders.map((folder) => join(folder, `${id}.wasm`)).find(existsSync)!
    const bytes = Buffer.from(await Bun.file(path).arrayBuffer())
    return SHARED.some((name) => bytes.includes(name))
  }
  const are = await Promise.all(rows.map(isShared))
  const first = rows.filter((_, at) => are[at])
  if (first.length > MOST_SHARED)
    console.log(
      `${first.length} programs fork or have threads. The new kernel can run ${MOST_SHARED} such programs.`,
    )
  return first.concat(rows.filter((_, at) => !are[at]))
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
/** Then this suite finds them before the released ones. */
async function addNewPrograms(lists: string): Promise<void> {
  const library = newLibrary()
  if (!library) return
  for (const name of await readdir(library.programs))
    if (name.endsWith(".wasm")) await symlink(join(library.programs, name), join(lists, name))
}
