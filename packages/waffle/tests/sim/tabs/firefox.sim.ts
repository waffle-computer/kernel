/** A clear at a particular point in a real start or save, with the outcome a caller can see. */
import { expect, test } from "bun:test"
import { Head } from "../../../kernel/tables/store.ts"
import { NO_ERROR } from "../../../store/disk/head-values.ts"
import { VfsErrorCode } from "../../../vfs/shared/error-code.ts"
import { type Decisions, type Mutant, runCase, Verdict, type World } from "../engine.ts"
import { Engine } from "./browser/browser.ts"
import { REFUSES } from "./browser/firefox.ts"
import { TabsExcuse as Excuse, TabsRule as Rule } from "./names.ts"
import { WORKSPACE } from "./protocol.ts"
import { Site } from "./site.ts"
import { storeFile } from "./sources.ts"
import { buildTabs, tabsSuite } from "./suite.ts"
import type { Tab } from "./tab.ts"
import { type Times, WrittenTimes } from "./times.ts"

const DESKTOP = { parks: false, isNewer: false }
const REST_MS = 4000
const WATCH = storeFile("disk-watch.ts")
const CLEAR_ENDS = "Firefox finishes clearing the site"
const LOST = "the old page asks for a reload with OWNER_LOST"

type Play = (site: Site, world: World) => Promise<void>
interface History {
  readonly play: Play
  readonly times?: Times
  readonly fault?: Mutant
}

const open = (site: Site, name: string): Tab => site.openTab({ ...DESKTOP, name }, false)
/** What is in the volume's file. Empty without a file, or before the first save. */
function record({ browser }: Site): Int32Array {
  const { opfs } = browser.origin
  const path = opfs.names().find((path) => path.startsWith(`${WORKSPACE}.`))
  const bytes = path === undefined ? undefined : opfs.peekFile(path)
  return new Int32Array(bytes?.buffer ?? new ArrayBuffer(0))
}
const hasSaved = (site: Site): boolean => record(site).length > 0

function checkLoss(world: World, tab: Tab): void {
  const error = tab.state.error as { code?: string } | undefined
  world.always(
    Rule.TELLS_WHY,
    tab.hasEnded && error?.code === VfsErrorCode.OwnerLost,
    LOST,
    tab.describe(),
  )
}

/** This tab writes to the empty site. A second one must read that record before making its own. */
async function saveAndRead(site: Site, world: World, fresh = open(site, "fresh")): Promise<void> {
  await site.pause(REST_MS)
  const [saved, builds] = record(site)
  world.always(
    Rule.SAVES_ALL,
    fresh.isReady && hasSaved(site) && builds === 0,
    "the new volume starts empty and saves",
  )
  await site.close(fresh)
  const reader = open(site, "reader")
  await site.pause(REST_MS)
  const [, read] = record(site)
  world.always(Rule.SAVES_ALL, reader.isReady && read === saved, "the next tab reads the new save")
}

async function cleared(site: Site, world: World, leader: Tab): Promise<void> {
  await site.pause(REST_MS)
  world.always(Rule.OLD_ENDS, !site.browser.isClearing && !hasSaved(site), CLEAR_ENDS)
  checkLoss(world, leader)
  await saveAndRead(site, world)
}

async function idle(site: Site, world: World, sinceOpen = 1500): Promise<void> {
  const leader = open(site, "idle")
  await site.pause(sinceOpen)
  world.always(
    Rule.OLD_ENDS,
    leader.isReady && leader.holder?.missed !== undefined,
    "the leader sleeps with the file",
  )
  site.clear()
  await cleared(site, world, leader)
}

/** The first sync succeeds. The next is in the Worker's synchronous write when Firefox ends the connections. */
async function saving(site: Site, world: World): Promise<void> {
  const leader = open(site, "saving")
  await site.pause(1500)
  const w = leader.words!
  const sync = (): void => {
    Atomics.add(w, Head.SYNC_WANT, 1)
    site.write(leader)
  }
  const answered = (): boolean =>
    Atomics.load(w, Head.SYNC_DONE) === Atomics.load(w, Head.SYNC_WANT)
  const succeeded = (): boolean => answered() && Atomics.load(w, Head.SYNC_ERRNO) === NO_ERROR
  sync()
  await site.pause(600)
  world.always(
    Rule.SAVES_ALL,
    succeeded() && leader.savedChanges === leader.changes,
    "the first save succeeds",
  )
  sync()
  await site.pause(30)
  world.always(Rule.SAVES_ALL, leader.isSaving && leader.leads, "the leader is saving")
  site.clear()
  await site.pause(150)
  world.always(
    Rule.SAVES_ALL,
    site.browser.isClearing && leader.isFileOpen && !answered(),
    "the write holds up the clear",
  )
  await site.pause(300)
  world.always(Rule.SAVES_ALL, !succeeded(), "the save in doubt is not acknowledged")
  await cleared(site, world, leader)
  world.always(Rule.SAVES_ALL, answered() && !succeeded(), "the caller gets a failed sync")
}

async function reading(site: Site, world: World): Promise<void> {
  const leader = open(site, "reading")
  await site.pause(1500)
  // Its last look is over a second old. The commit asks the sign while it writes.
  site.write(leader)
  await site.pause(75)
  world.always(Rule.SAVES_ALL, leader.isSaving, "the Worker is reading the sign during a save")
  site.clear()
  await cleared(site, world, leader)
}

/** Like the outside owner in page/store/clear-cases. It keeps its Web Locks until after deletion. */
function inLine(knowsSign: boolean): Play {
  return async (site, world) => {
    const first = open(site, "first")
    await site.pause(REST_MS)
    await site.close(first)
    const holder = site.openTab({ ...DESKTOP, name: "holder" }, true)
    const locks = site.locks.manager(holder.name)
    const release = Promise.withResolvers<void>()
    const keep = (): Promise<void> => release.promise
    void locks.request("disk:other", {}, keep)
    void locks.request(`volume:${WORKSPACE}`, {}, keep)
    const waiting = open(site, "waiting")
    await site.pause(100)
    world.always(
      Rule.SETTLES,
      waiting.isDiskInLine && hasSaved(site),
      "the start is in line behind a saved volume",
    )
    site.clear()
    await site.pause(100)
    world.always(
      Rule.SETTLES,
      !site.browser.isClearing && waiting.isDiskInLine,
      "the lock survives the clear",
    )
    release.resolve()
    if (!knowsSign) return saveAndRead(site, world, waiting)
    await cleared(site, world, waiting)
  }
}

async function twice(site: Site, world: World): Promise<void> {
  for (const name of ["first", "second"]) {
    const leader = open(site, name)
    await site.pause(REST_MS)
    world.always(
      Rule.SAVES_ALL,
      leader.isReady && hasSaved(site),
      "the leader saved before the clear",
    )
    site.clear()
    await site.pause(REST_MS)
    checkLoss(world, leader)
  }
  world.always(Rule.OLD_ENDS, site.browser.origin.filesVersion === 2, "both clears finished")
  await saveAndRead(site, world)
}

const histories: Record<string, History> = {
  "a save in a synchronous file call": { play: saving, times: { work: 400, delay: 2, clear: 300 } },
  "a start in line with the old sign": { play: inLine(true), times: { delay: 2 } },
  "a start in line without the old sign": { play: inLine(false), times: { delay: 2, sign: 600 } },
  "a fresh leader between two clears": { play: twice },
  "a Worker asleep with an open file": {
    play: idle,
    fault: {
      name: "asks-the-databases-before-waking-the-worker",
      file: WATCH,
      find: `      current = undefined
      doubt()
      // It fails only once the page has ended.
      void lookAgain().catch(() => undefined)
`,
      replace:
        "      current = undefined\n      void isThere(SITE_SIGN, LIMIT_MS, databases).then(doubt)\n",
    },
  },
  "a Worker asleep before the page has its first connection": {
    play: (site, world) => idle(site, world, 900),
    times: { sign: 600 },
    fault: {
      name: "never-wakes-the-worker-while-opening-the-database",
      file: WATCH,
      find: "    const late = setTimeout(doubt, LATE_MS)\n",
      replace: "    const late = setTimeout(() => {}, LATE_MS)\n",
    },
  },
  "a save with a sign read that never answers": {
    play: reading,
    times: { delay: 15, work: 120 },
    fault: {
      name: "waits-for-a-transaction-after-close",
      file: storeFile("../database.ts"),
      find: '  database.addEventListener("close", ended.reject)\n',
      replace: "",
    },
  },
}

type Built = Awaited<ReturnType<typeof buildTabs>>
const right = await buildTabs()
function run(programs: Built, play: Play, decisions: Decisions, engine: Engine = Engine.Firefox) {
  const { fingerprint } = programs
  const run = async (world: World): Promise<void> => {
    const site = new Site(world, programs, engine)
    await play(site, world)
    await site.end()
    site.stopLooking()
  }
  const subject = { suite: tabsSuite, prepared: { fingerprint, run }, mutant: undefined }
  return runCase(subject, { seed: 0n, input: {}, decisions })
}

test.each(Object.entries(histories))("Firefox clears during %s", async (_name, history) => {
  const { play, times = {}, fault } = history
  const control = await run(right, play, new WrittenTimes(times))
  expect(control.violation).toBeUndefined()
  expect(control.verdict).toBe(Verdict.PASSED)
  if (!fault) return
  const programs = await buildTabs(fault)
  const broken = await run(programs, play, new WrittenTimes(times))
  expect(broken.violation?.property).toBe(Rule.OLD_ENDS)
  for (const engine of [Engine.Chromium, Engine.StuckChromium, Engine.WebKit]) {
    const other = await run(programs, play, new WrittenTimes(times), engine)
    expect(other.violation).toBeUndefined()
    expect(other.verdict).toBe(Verdict.PASSED)
  }
})

// A start whose questions about files the browser refuses, because a clear overtakes them

const STEP_MS = 3
const range = (from: number, to: number): readonly number[] =>
  Array.from({ length: (to - from) / STEP_MS + 1 }, (_, at) => from + at * STEP_MS)
/** In these a start without a sign asks for its folder, lists it, and makes and opens its file. It has waited half a second for the sign. */
const UNAWARES = { times: { delay: 15, sign: 600 }, clearsAt: range(501, 801) } as const
/** The start is still waiting for the sign then, and has no question for a file under way. */
const BEFORE_ITS_QUESTIONS_MS = 60
/** The same with a sign that was there at once. */
const AWARE = { times: { delay: 15 }, clearsAt: range(60, 360) } as const
const SENTENCE = "the browser refused the site's files and gave no reason"

/** It refuses each question that a clear overtakes. Otherwise some wait for the end of the clear. */
class Refusing extends WrittenTimes {
  override pick(stream: string, options: number): number {
    return stream === REFUSES ? 1 : super.pick(stream, options)
  }
}
/** What the first tab says at its end. */
async function startIn(programs: Built, times: Times, clearAt: number | undefined) {
  let says = ""
  const play: Play = async (site, world) => {
    const start = open(site, "start")
    if (clearAt !== undefined) {
      await site.pause(clearAt)
      site.clear()
    }
    await site.pause(REST_MS)
    says = String(start.state.error)
    if (start.hasEnded) await saveAndRead(site, world)
  }
  const { violation, coverage } = await run(programs, play, new Refusing(times))
  return { says, violation, isExcused: Excuse.REFUSED_START in coverage.sometimes }
}
const REFUSES_ALL: Mutant = {
  name: "every-listing-is-refused",
  file: storeFile("disk-file.ts"),
  find: "  for await (const name of root.keys()) names.push(name)\n",
  replace: "  throw undefined\n",
}
const ASKS_NO_SIGN: Mutant = {
  name: "asks-no-sign-what-a-refusal-meant",
  file: storeFile("disk-file.ts"),
  find: "    const sign = await look.sign\n    await stopIfCleared(sign)\n",
  replace: "    const sign = await look.sign\n    if (sign) throw error\n",
}

test("a start without a sign may say only that its files were refused in a clear, and the next tab saves", async () => {
  const said = new Set<string>()
  for (const clearAt of UNAWARES.clearsAt) {
    const { says, violation, isExcused } = await startIn(right, UNAWARES.times, clearAt)
    expect(violation).toBeUndefined()
    if (isExcused) said.add(says)
  }
  const all = Array.from(said).join()
  expect(all).toContain(SENTENCE)
  expect(all).toContain("NotFoundError: Entry not found")
})
test("nothing excuses the same end without a clear, or after one that overtook no question", async () => {
  const refuses = await buildTabs(REFUSES_ALL)
  const without = await startIn(refuses, UNAWARES.times, undefined)
  expect(without.isExcused).toBe(false)
  expect(without.violation?.property).toBe(Rule.TELLS_WHY)
  const after = await startIn(refuses, UNAWARES.times, BEFORE_ITS_QUESTIONS_MS)
  expect(after.isExcused).toBe(false)
  expect(after.violation?.property).toBe(Rule.TELLS_WHY)
  expect(after.violation?.cause).toContain(SENTENCE)
})
test("a start with a sign from before the clear says that the site was cleared", async () => {
  const forgets = await buildTabs(ASKS_NO_SIGN)
  const found = new Set<string>()
  for (const clearAt of AWARE.clearsAt) {
    expect((await startIn(right, AWARE.times, clearAt)).violation).toBeUndefined()
    const { violation } = await startIn(forgets, AWARE.times, clearAt)
    if (violation) found.add(violation.property).add(violation.cause)
  }
  const all = Array.from(found).join()
  expect(all).toContain(Rule.TELLS_WHY)
  expect(all).toContain(SENTENCE)
})
test("the excuse doesn't hide a site that refuses its files for good", async () => {
  const refuses = await buildTabs(REFUSES_ALL)
  let excused = 0
  for (const clearAt of UNAWARES.clearsAt) {
    const { violation, isExcused } = await startIn(refuses, UNAWARES.times, clearAt)
    expect(violation?.property).toBe(Rule.TELLS_WHY)
    if (isExcused) excused++
  }
  expect(excused).toBeGreaterThan(0)
})
