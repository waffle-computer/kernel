/**
 * A Worker ends while its program prints, or while it looks after what somebody has typed, at every step of that. What counts of the
 * output can be seen, once, and makes room for others. A key is echoed, once.
 */
import { afterAll, expect, test } from "bun:test"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { BLOCK_BYTES, G } from "../../../kernel/tables/layout.ts"
import { L, RINGS, Y } from "../../../kernel/tables/terminal.ts"
import { T } from "../../../kernel/tables/layout.ts"
import { auditFiles } from "../audit/files.ts"
import { auditKernel } from "../audit/kernel.ts"
import { terminalWord } from "../audit/terminal-rows.ts"
import { auditTerminals } from "../audit/terminals.ts"
import { copyInto, copyOf, restore, tablesOf, type Tables } from "../compared-tables.ts"
import { Core } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { answering, chooseCore } from "../core/version.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { workerOn } from "../page/beside.ts"
import { pageStore } from "../page/page-store.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../scene.ts"
import { GONE, idle, newTask, newWorker, OTHER, USERS, WORKER, type World } from "../world.ts"

const selected = await chooseForFile(afterAll)
const inRust = test.skipIf(selected === Core.TYPESCRIPT)
// Only the Worker that ends has the build with steps. The selected one recovers what it leaves.
if (selected === Core.RUST) await chooseCore(Core.CHECKED, coreFile)
const stepped = { ...answering }
await chooseCore(selected, coreFile)

const [ROWS, COLUMNS] = [24, 80] as const
const ROOT = USERS[0]
const KEY = "a"
const DIGITS = 4
const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
/** Each part of it can be told from all others. */
const text = (bytes: number): string =>
  Array.from({ length: Math.ceil(bytes / DIGITS) }, (_, i) => String(i).padStart(DIGITS, "0"))
    .join("")
    .slice(0, bytes)
const SHORT = text(3)
const FULL = text(RINGS.out)

class Stopped extends Error {}

/** A terminal of the page, and two programs that have it open: one in the Worker that ends, and one in another. */
function scene() {
  const { page, files, core } = pageStore()
  const screen = core!.terminals
  const terminal = screen.make(ROWS, COLUMNS, 0, false)
  expect(terminal).toBeGreaterThanOrEqual(0)
  const programIn = (number: number) => {
    const world = workerOn(page.memory, page.at, number, [])
    world.jobs.begin()
    const task = newTask(world, ROOT)
    const fd = screen.open(task.slot, terminal)
    expect(fd).toBeGreaterThanOrEqual(0)
    return { world, task, fd }
  }
  const lost = programIn(WORKER)
  const other = programIn(OTHER)
  const word = (at: number): number => terminalWord(page, terminal, at)
  const rule = (at: L): number => word(T.Rules + at)
  /** All that the page can see now, until there is no more. */
  const seen = (): string => {
    const into = new Uint8Array(RINGS.out)
    let all = ""
    for (let count = screen.look(terminal, into); count > 0; count = screen.look(terminal, into))
      all += new TextDecoder().decode(into.subarray(0, count))
    return all
  }
  /** Another program can fill the whole ring, and the page sees that and nothing else. */
  const expectAllRoom = (): void => {
    expect(other.world.by.write(other.task, other.fd, encode(FULL))).toBe(FULL.length)
    expect(seen()).toBe(FULL)
  }
  const audit = (): string[] =>
    auditTerminals(page).concat(auditKernel(page), auditFiles(page, files))
  const rings = page.bytes(word(Y.Block), BLOCK_BYTES)
  return { page, screen, terminal, lost, other, rule, rings, seen, expectAllRoom, audit }
}
type Scene = ReturnType<typeof scene>

/** The tables as a Worker leaves them that ends before step `stop` of `act`, or undefined when that is over before. */
function leftAt(stop: number, live: Tables, all: Scene, act: (world: World) => void) {
  const { memory, at } = all.page
  let left = stop
  let relic: Tables | undefined
  const step = (): void => {
    if (left-- > 0) return
    relic ??= copyOf(live)
    throw new Stopped()
  }
  left = Infinity
  const world = newWorker(memory, at, WORKER, [], step, idle, undefined, stepped)
  left = stop
  try {
    act(world)
  } catch (error) {
    if (!(error instanceof Stopped)) throw error
  }
  return relic
}
/** Ends a Worker at each step of `act`, lets the page bury it, and asks `judge`. The last time it isn't ended before `act` is over. */
async function endAtEachStep(
  all: Scene,
  act: (world: World) => void,
  judge: () => void,
): Promise<number> {
  const live = tablesOf(all.lost.world)
  const before = copyOf(live)
  const ringsBefore = all.rings.slice()
  const undertaker = new Undertaker(all.page)
  for (let stop = 0; ; stop++) {
    restore(live, before)
    all.rings.set(ringsBefore)
    const relic = leftAt(stop, live, all, act)
    // An exception would tidy up, and a Worker that has ended doesn't.
    if (relic) copyInto(live, relic)
    await undertaker.find({ number: WORKER, gone: Promise.resolve() })
    judge()
    expect(all.audit()).toEqual([])
    if (!relic) return stop
  }
}

inRust.each([
  ["some of the room", SHORT],
  ["all of the room", FULL],
])(
  "output that counts can be seen once, and makes room for others, when its Worker has ended: %s",
  async (_size, printed) => {
    const all = scene()
    const { page, lost, rule, seen, expectAllRoom } = all
    const start = rule(L.OutHead)
    const told = page.words[G.ScreenWake]!
    const counted = new Set<number>()
    const steps = await endAtEachStep(
      all,
      ({ by }) => expect(by.write(lost.task, lost.fd, encode(printed))).toBe(printed.length),
      () => {
        const count = rule(L.OutHead) - start
        counted.add(count)
        if (count > 0) expect(page.words[G.ScreenWake]).not.toBe(told)
        expect(seen()).toBe(printed.slice(0, count))
        expectAllRoom()
      },
    )
    expect(steps).toBeGreaterThan(0)
    expect(counted).toContain(0)
    expect(counted).toContain(printed.length)
  },
  ALL_STEPS_HANG_MS,
)

/** The page types while another Worker has the lock, so it can only leave a note. */
function typeUnderLock({ page, screen, terminal, seen }: Scene): void {
  const keeper = new LockKeeper(page, GONE)
  keeper.take()
  expect(screen.type(terminal, encode(KEY))).toBe(1)
  expect(seen()).toBe("")
  keeper.drop()
}
/** There is no room for the echo. Then the page takes all of the output while another Worker has the lock. */
function makeRoomUnderLock({ page, screen, terminal, other, seen }: Scene): void {
  expect(other.world.by.write(other.task, other.fd, encode(FULL))).toBe(FULL.length)
  expect(screen.type(terminal, encode(KEY))).toBe(1)
  const keeper = new LockKeeper(page, GONE)
  keeper.take()
  expect(seen()).toBe(FULL)
  keeper.drop()
}
inRust.each([
  ["is typed while somebody has the lock", typeUnderLock],
  ["waited for room, which the page made while somebody had the lock", makeRoomUnderLock],
])(
  "a key that %s is echoed once, although the Worker that was about to do that has ended",
  async (_when, prepare) => {
    const all = scene()
    const { page, screen, terminal, other, rule, seen, expectAllRoom } = all
    prepare(all)
    expect(page.words[G.Notes]).not.toBe(0)
    expect(rule(L.RawHead) - rule(L.Taken)).toBe(1)
    const waited = new Set<number>()
    const steps = await endAtEachStep(
      all,
      ({ kernel }) => (kernel.core as RustCore).lookAfter(),
      () => {
        waited.add(rule(L.RawHead) - rule(L.Taken))
        screen.serveNotes()
        expect(seen()).toBe(KEY)
        expect([rule(L.RawHead) - rule(L.Taken), page.words[G.Notes]]).toEqual([0, 0])
        // The program gets it once too.
        expect(screen.type(terminal, encode("\r"))).toBe(1)
        expect(seen()).toBe("\r\n")
        const line = new Uint8Array(COLUMNS)
        const count = other.world.by.read(other.task, other.fd, line)
        expect(new TextDecoder().decode(line.subarray(0, count))).toBe(`${KEY}\n`)
        expectAllRoom()
      },
    )
    expect(steps).toBeGreaterThan(0)
    expect(waited).toContain(0)
  },
  ALL_STEPS_HANG_MS,
)
