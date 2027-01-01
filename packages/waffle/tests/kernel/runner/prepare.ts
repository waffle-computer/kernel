/** Builds everything that the chosen jobs need, once, into the folder of the run. */
import { mkdir, readdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { CommandCleanupError } from "../../../scripts/owned-command.ts"
import { buildSide, type Side } from "../speed/sides.ts"
import type { Job } from "./command.ts"
import { buildForLinux, type Guest } from "./guests.ts"
import { Engine, isBrowser, Kernel } from "./names.ts"
import { buildPackage, packageScriptFor, PackageScript } from "./package-files.ts"
import { newLibrary, PACKAGE } from "./places.ts"
import { planned } from "./plan.ts"
import { buildPrograms, eachOnce, type GuestsOfSuites } from "./programs.ts"
import { buildSite, type Site } from "./sites.ts"
import { SUITES } from "./suites.ts"

/** A run has one module selection. Each site has its own folder, shared by all parts and browsers. */
export function sitesOf(jobs: readonly Job[]): ReadonlySet<Site> {
  const inBrowsers = jobs.filter(({ engine }) => isBrowser(engine))
  return new Set(
    inBrowsers.flatMap(({ suite, kernel, part }) => SUITES[suite]!.site?.(kernel, part) ?? []),
  )
}

export type Comparisons = ReadonlyMap<string, readonly Side[]>

/** Each run has a fresh folder. Publish its comparisons only after every checkout and site is complete. */
export async function prepareSides(
  jobs: readonly Job[],
  wanted: readonly string[],
  folder: string,
  signal: AbortSignal,
  build = buildSide,
): Promise<Comparisons> {
  const sides = new Map<string, readonly Side[]>()
  for (const suite of new Set(jobs.map((job) => job.suite))) {
    const names = SUITES[suite]!.compares?.(wanted)
    if (!names?.length) continue
    if (new Set(names).size !== names.length)
      throw new Error("Choose different revisions for each comparison side")
    sides.set(suite, await buildTogether(names, join(folder, suite), signal, build))
  }
  return sides
}

/** Keep the first failure unless a command cannot confirm that its children are gone. */
async function buildTogether(
  names: readonly string[],
  prefix: string,
  signal: AbortSignal,
  build: typeof buildSide,
): Promise<Side[]> {
  const failed = new AbortController()
  const stop = AbortSignal.any([signal, failed.signal])
  const builds = names.map(async (name, at) => build(name, `${prefix}-side-${at}`, stop))
  try {
    return await Promise.all(builds)
  } catch (error) {
    failed.abort()
    for (const result of await Promise.allSettled(builds))
      if (result.status === "rejected" && result.reason instanceof CommandCleanupError)
        throw result.reason
    throw error
  }
}

export async function prepare(
  jobs: readonly Job[],
  wanted: readonly string[],
  folder: string,
  signal: AbortSignal,
): Promise<Comparisons> {
  const script = packageScriptFor(jobs, (suite) => SUITES[suite]!.usesPackage ?? false)
  // A new number in TypeScript has to reach Rust before the core is built. `prepare.ts` does this itself. The parts of the run
  // are processes of their own, so they read what is written here.
  if (script === PackageScript.KERNEL && process.env.WAFFLE_KERNEL_PREBUILT !== "1")
    await Bun.$`bun tooling/kernel-tables.ts`.cwd(PACKAGE).quiet()
  // The C programs are built with a tool among these files, so not beside this.
  if (script) await buildPackage(script)
  const sides = await prepareSides(jobs, wanted, folder, signal)
  signal.throwIfAborted()
  const sites = sitesOf(jobs)
  const guests = await guestsOf(jobs, wanted)
  const onLinux = jobs.filter(({ engine }) => engine === Engine.Linux)
  const onKernels = Object.values(Kernel).map((kernel) => ({
    kernel,
    own: jobs.filter(
      (job) =>
        job.engine !== Engine.Linux &&
        (job.kernel === kernel || sides.get(job.suite)?.some((side) => side.kernel === kernel)),
    ),
  }))
  await Promise.all([
    ...Array.from(sites, (site) =>
      buildSite(site, planned.site(folder, site), { isChecked: true }),
    ),
    buildLinux(neededBy(onLinux, guests), planned.linux(folder)),
    ...onKernels
      .filter(({ own }) => own.length > 0)
      .map(({ kernel, own }) => buildFor(kernel, neededBy(own, guests), folder)),
    ...Array.from(new Set(jobs.map(({ suite }) => suite)), (suite) =>
      SUITES[suite]!.build?.(folder),
    ),
  ])
  return sides
}
/** The C programs of all suites in a run. */
export async function guestsOf(
  jobs: readonly Job[],
  wanted: readonly string[],
): Promise<GuestsOfSuites> {
  const guests = new Map<string, readonly Guest[]>()
  for (const suite of new Set(jobs.map((job) => job.suite)))
    guests.set(suite, (await SUITES[suite]!.guests?.(wanted)) ?? [])
  return guests
}
const neededBy = (jobs: readonly Job[], guests: GuestsOfSuites): GuestsOfSuites =>
  new Map(jobs.map(({ suite }) => [suite, guests.get(suite)!]))

async function buildLinux(guests: GuestsOfSuites, out: string): Promise<void> {
  await mkdir(out, { recursive: true })
  await buildForLinux(eachOnce(guests), out)
}
async function buildFor(kernel: Kernel, guests: GuestsOfSuites, folder: string): Promise<void> {
  await buildPrograms(kernel, guests, folder)
  for (const suite of guests.keys())
    if (kernel === Kernel.New && SUITES[suite]!.usesNewLibrary)
      await addNewPrograms(planned.lists(folder, Kernel.New, suite))
}
/** Then this suite finds them before the released ones. */
async function addNewPrograms(lists: string): Promise<void> {
  const library = newLibrary()
  if (!library) return
  for (const name of await readdir(library.programs))
    if (name.endsWith(".wasm")) await symlink(join(library.programs, name), join(lists, name))
}
