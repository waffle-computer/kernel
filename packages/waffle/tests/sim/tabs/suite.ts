/** Two to four tabs that share a workspace, while people and the browser do to them whatever they like. */
import { join } from "node:path"
import { buildProgram, type Mutant, type Suite, TICKS_PER_MS, type World } from "../engine.ts"
import { openTab, perform, type TabsInput, tabsInput } from "./acts.ts"
import { mutants } from "./mutants.ts"
import { TabsRule, TabsWitness } from "./names.ts"
import { type DiskProgram, type Programs, Site } from "./site.ts"
import { pageFile, storeFile } from "./sources.ts"
import type { PageProgram } from "./tab.ts"
import { TIMES_MS } from "./times.ts"

const DISK_LOOP = storeFile("disk-loop.ts")
const DISK_OPEN = pageFile("disk-open.ts")
/**
 * Here a Worker can't sleep or save without giving its turn away, because the clock stands still in the middle of a turn. So the
 * loop waits for both. Nothing else in it changes.
 */
const AWAITS: readonly Mutant[] = [
  ["rests", "    this.sleep(wake, limitMs)\n", "    return this.sleep(wake, limitMs)\n"],
  [
    "rests-in-reach",
    "    else this.rest(wake, limitMs)\n",
    "    else await this.rest(wake, limitMs)\n",
  ],
  [
    "works-while-asking",
    "!file.isLost) this.workOnce(end, trustedUntil)\n",
    "!file.isLost) await this.workOnce(end, trustedUntil)\n",
  ],
  ["saves", "    disk.save(isSync, isLast)\n", "    await disk.save(isSync, isLast)\n"],
  ["saves-while-asking", "    disk.save(true, true)\n", "    await disk.save(true, true)\n"],
  ["asks-while-saving", "  private workOnce(", "  private async workOnce("],
].map(([name, find, replace]) => ({
  name: name!,
  file: DISK_LOOP,
  find: find!,
  replace: replace!,
}))
/** For the same reason the browser holds a page that is left, instead of the page itself. */
const STANDS_STILL: Mutant = {
  name: "stands-still",
  file: pageFile("leave.ts"),
  find: `  // A page's own thread may not wait in any other way.
  while (mayKeepVolume(w) && performance.now() < limit);
`,
  replace: "  navigator.standStill(() => mayKeepVolume(w), limitMs)\n",
}
const NOT_HERE = 'Promise.reject(new Error("no page here needs this"))'
/**
 * What a runtime has beside its files is loaded only when it starts or is used, and none here uses it. Whatever a program could
 * load goes into it, so it would have all of the kernel.
 */
const LEFT_OUT: readonly Mutant[] = [
  {
    name: "unfurnished",
    file: pageFile("api/life/run.ts"),
    find: `      const { furnished } = await import("../../own/machine.ts")
      const all = await furnished(machine, life, onError)
`,
    replace: "      const all = machine as Started\n",
  },
  {
    name: "without-calls",
    file: pageFile("api/later.ts"),
    find: 'const download: Download = () => import("./later/code.ts")\n',
    replace: `const download: Download = () => ${NOT_HERE}\n`,
  },
  {
    name: "without-directories",
    file: pageFile("api/mounts/directories.ts"),
    find: 'import("../../own/directories.ts"),\n',
    replace: `${NOT_HERE},\n`,
  },
]
const REVISION_PREFIX = "export const REVISION = "
const NEWER: Mutant = {
  name: "newer-messages",
  file: pageFile("api/tabs/messages.ts"),
  find: REVISION_PREFIX,
  replace: `${REVISION_PREFIX}1 + `,
}

const PAGE = join(import.meta.dir, "page-program.ts")
const DISK = join(import.meta.dir, "disk-program.ts")
/** A fault in one of these files goes into the disk Worker's program alone. */
const IN_DISK: readonly string[] = [
  DISK_LOOP,
  DISK_OPEN,
  storeFile("disk-hold.ts"),
  storeFile("disk-file.ts"),
]
/** In one of these it goes into both programs, and in any other file into the page's alone. */
const IN_BOTH: readonly string[] = [
  storeFile("disk-watch.ts"),
  storeFile("web-locks.ts"),
  storeFile("../database.ts"),
]
export async function buildTabs(
  mutant?: Mutant,
): Promise<Programs & { readonly fingerprint: string }> {
  const isIn = (files: readonly string[]): boolean =>
    mutant !== undefined && files.includes(mutant.file)
  const isInDisk = isIn(IN_DISK)
  const page = [STANDS_STILL, ...LEFT_OUT, isInDisk ? undefined : mutant]
  const disk = AWAITS.concat(mutant && (isInDisk || isIn(IN_BOTH)) ? mutant : [])
  const programs = {
    page: await buildProgram<PageProgram>(PAGE, ...page),
    newerPage: await buildProgram<PageProgram>(PAGE, NEWER, ...page),
    disk: await buildProgram<DiskProgram>(DISK, ...disk),
  }
  const fingerprint = Object.values(programs)
    .map(({ fingerprint }) => fingerprint)
    .join(" ")
  return { ...programs, fingerprint }
}

/** Nothing goes wrong any more for so long that every tab that is seen can settle. */
const CALM_MS = 10_000

async function run(world: World, programs: Programs, input: TabsInput): Promise<void> {
  const site = new Site(world, programs, input.engine)
  for (const [at, { startsHidden }] of input.tabs.entries())
    openTab(site, input.tabs, at, startsHidden)
  for (const step of input.steps) {
    world.note(step)
    perform(site, input, step)
    await site.pause(step.waitMs)
  }
  world.note("calm")
  // Twice, because a save asks for the file only when the last answer is a second old.
  for (let half = 0; half < 2; half++) {
    site.calmDown()
    await site.pause(CALM_MS / 2)
  }
  await site.end()
  if (site.rules.hasRefusedStart) await site.startsAnew()
  site.stopLooking()
}

export const tabsSuite: Suite<TabsInput> = {
  name: "tabs",
  input: tabsInput,
  always: Object.values(TabsRule),
  sometimes: Object.values(TabsWitness),
  delays: TIMES_MS.delay.map((ms) => ms * TICKS_PER_MS),
  mutants,
  async prepare(mutant) {
    const { fingerprint, ...programs } = await buildTabs(mutant)
    return { fingerprint, run: (world, input) => run(world, programs, input) }
  },
}
