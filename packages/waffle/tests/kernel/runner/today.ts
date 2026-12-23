/**
 * Today's kernel, which is not in this repository any more. The last commit that has it also has a runner that knows it.
 * So everything about it comes from a checkout of that commit: its host, its page, its programs, and the C library and
 * Wafflify that C programs for it are built with. The commit never changes, so what this file calls there stays as it is.
 */
import { existsSync } from "node:fs"
import { readdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import type { Machine } from "../hosts/machine.ts"
import type { Programs } from "../hosts/programs.ts"
import { checkOut } from "./commits.ts"
import type { Built, Guest } from "./guests.ts"
import { BUILT } from "./places.ts"

const COMMIT = "8785489ea0e06bc01b681cf6b40f097cbb0f7e24"
const LEFT = new RegExp(`^${COMMIT}[.](\\d+)$`)
const PACKAGE_IN = "packages/waffle"
const RUNNER_IN = `${PACKAGE_IN}/tests/kernel`

/** What we use of its files. */
interface Theirs {
  readonly "hosts/today.ts": {
    readonly TodayMachine: new (programs: Programs, options: object) => Machine
  }
  readonly "runner/guests.ts": {
    buildForKernels(guests: readonly Guest[], out: string): Promise<Built[]>
  }
  readonly "runner/places.ts": { releasedPrograms(): Promise<string> }
  readonly "runner/sites.ts": { buildSite(site: "today", out: string): Promise<void> }
}
const load = async <Name extends keyof Theirs>(name: Name): Promise<Theirs[Name]> =>
  import(join(await checkout(), RUNNER_IN, name))

export async function todayInBun(programs: Programs): Promise<Machine> {
  const { TodayMachine } = await load("hosts/today.ts")
  const workers = join(await checkout(), PACKAGE_IN, "browser")
  const worker = (name: string): URL => Bun.pathToFileURL(join(workers, name))
  return new TodayMachine(programs, {
    workers: { fs: worker("fs-worker.ts"), processOwner: worker("process-owner-worker.ts") },
    filesystem: { storage: "memory" },
  })
}
export async function buildTodaySite(out: string): Promise<void> {
  const { buildSite } = await load("runner/sites.ts")
  await buildSite("today", out)
}
/** With its own C library. */
export async function buildForToday(guests: readonly Guest[], out: string): Promise<Built[]> {
  const { buildForKernels } = await load("runner/guests.ts")
  return buildForKernels(guests, out)
}
/** The last release that runs on it, whatever the new kernel gets. */
export async function todayPrograms(): Promise<string> {
  const { releasedPrograms } = await load("runner/places.ts")
  return releasedPrograms()
}

let found: Promise<string> | undefined
/** Made once and kept between runs. `WAFFLE_TEST_KERNELS` names a folder in which several checkouts share it. */
function checkout(): Promise<string> {
  found ??= findCheckout()
  return found
}
async function findCheckout(): Promise<string> {
  const kept = process.env.WAFFLE_TEST_KERNELS ?? join(BUILT, "test-kernels")
  const folder = join(kept, COMMIT)
  if (existsSync(folder)) return folder
  console.log("Getting today's kernel, which takes half a minute and is done only once")
  const early = `${folder}.${process.pid}`
  await removeDead(kept)
  try {
    await checkOut(COMMIT, early)
    await install(early)
    await rename(early, folder)
  } catch (error) {
    await rm(early, { recursive: true, force: true })
    // Another run may have been faster.
    if (!existsSync(folder)) throw error
  }
  return folder
}
/** Its package's own preparation wants a clone. Only Wafflify is needed of it. */
async function install(root: string): Promise<void> {
  const crates = join(root, "crates/target")
  await bun(root, "install", "--frozen-lockfile", "--ignore-scripts")
  await bun(join(root, PACKAGE_IN), "scripts/build-wafflify.ts")
  await rm(crates, { recursive: true, force: true })

  async function bun(cwd: string, ...args: readonly string[]): Promise<void> {
    const env = { ...process.env, CARGO_TARGET_DIR: crates }
    const child = Bun.spawn([process.execPath, ...args], {
      cwd,
      env,
      stdout: "ignore",
      stderr: "pipe",
    })
    const errors = await new Response(child.stderr).text()
    if ((await child.exited) !== 0) throw new Error(`bun ${args.join(" ")} in ${cwd}\n${errors}`)
  }
}
/** What a run left that was killed while it made one. */
async function removeDead(kept: string): Promise<void> {
  for (const name of await readdir(kept).catch(() => [])) {
    const pid = LEFT.exec(name)?.[1]
    if (pid && !isAlive(Number(pid))) await rm(join(kept, name), { recursive: true, force: true })
  }
}
function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
