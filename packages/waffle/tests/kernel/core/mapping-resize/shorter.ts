/** A long shrink says when a length in between is there. Whoever can keep its state goes on with that, whatever comes between. Whoever
 * can't may give it up, and begin anew. */
import { EFBIG } from "../../../../core/control/errno.ts"
import { THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import { PAGE, STEP_PAGES } from "../../../../kernel/tables/store.ts"
import { endProcess } from "../../processes.ts"
import { makeWorld } from "../../world.ts"
import type { Findings } from "../findings.ts"
import { keptBy, Owner } from "../kept-length.ts"
import { thread } from "../relatives.ts"
import { stopsAfter } from "./abandoned.ts"
import { Host, Lost, PART, PIECE, Progress } from "./host.ts"
import { OTHER_PATH, PLACE } from "./kept.ts"
import { namesNothing, namesVersion } from "./page-version.ts"
import { acts, type By, callers, FAR, type Resize, Watcher, ways } from "./published.ts"
import { MANY_PAGES, OLD, PATH, Scene } from "./scene.ts"

const BOTH = 2 * PART
/** More than two edits can free. */
const MANY = 2 * STEP_PAGES + 88
/** What a cut to `PIECE` gives back, with the page of the map. */
const FREED = MANY - PIECE / PAGE + 1
const longOne = (f: Findings): Scene =>
  new Scene(f, { bytes: MANY * PAGE, world: makeWorld(false, 2 * MANY_PAGES) })
const descriptorOf = (s: Scene, resize: Resize): number => (resize === ways.ftruncate ? s.fd : -1)

export function saysShorter(f: Findings): void {
  for (const [name, resize] of Object.entries(ways)) {
    if (name === FAR) continue
    const s = longOne(f)
    const watcher = new Watcher(s)
    const { size: from, left } = s
    const answers: number[] = []
    let before = from
    s.host.heard = (answer) => {
      answers.push(answer)
      const { size } = s
      const what = `${name}, ${size} after ${answers.length}`
      watcher.hears(`${what}: told`, size === PIECE && before !== PIECE ? 1 : 0)
      before = size
      if (answer !== Progress.Done) f.equal(what, answer, meaningOf(size, from))
    }
    f.equal(name, resize(s, s.host, PIECE), 0)
    const wanted = [Progress.More, Shorter, Shorter, Published, Published, Published, Done]
    f.equal(`${name}: answers`, answers.join(), wanted.join())
    f.equal(`${name}: pages that files can have`, s.left, left + FREED)
    s.finish()
  }
}
function meaningOf(size: number, from: number): number {
  if (size === PIECE) return Progress.Published
  return size < from ? Progress.Shorter : Progress.More
}

/** Each of these ends before the cut goes on. All of the cut comes after that, so only its own length counts. */
export function betweenCuts(f: Findings): void {
  for (const [caller, by] of Object.entries(callers))
    for (const [name, { act, isSame, isStopped }] of Object.entries(acts)) {
      if (isSame && isStopped) continue
      for (const at of [1, 2]) comesBetween(f, `${caller}, ${name}, ${at}`, by, act, at)
    }
}
function comesBetween(
  f: Findings,
  what: string,
  { resize, isPage }: By,
  act: (typeof acts)[string]["act"],
  at: number,
): void {
  const s = longOne(f)
  const { h } = s
  const other = new Scene(f, { world: h.world, path: OTHER_PATH, place: PLACE })
  const second = thread(h, h.task, true)
  const host = isPage ? s.mapped.onPage() : s.host
  const beside = new Host(host.core, h.task.slot, other.mapped.homes)
  const between = { s, other, peer: s.peer(), host, beside }
  if (isPage) namesVersion(s, host)
  const { left } = s
  let shorter = 0
  host.heard = (answer) => {
    if (answer !== Progress.Shorter || ++shorter !== at) return
    host.heard = undefined
    if (isPage) namesNothing(host)
    act(between)
  }
  f.equal(what, resize(s, host, PIECE), 0)
  f.equal(`${what}: it came`, shorter, at)
  f.equal(`${what}: length`, s.size, PIECE)
  s.shows(`${what}: the old bytes`, 0, PIECE, OLD)
  f.equal("let go", host.calls.let_go(host.caller), 0)
  const { size } = other
  f.equal("empty the other", other.resize(0), 0)
  if (size === 0) f.equal(`${what}: pages that files can have`, s.left, left + FREED)
  f.equal(
    `${what}: what the thread keeps`,
    keptBy(h.world.kernel, h.task.slot).owner,
    Owner.Nothing,
  )
  f.equal(`${what}: grow`, s.resize(BOTH + PART), 0)
  s.shows(`${what}: the rest`, PIECE, BOTH + PART, 0)
  endProcess(h.world.kernel, second, THREAD_OVER)
  other.close()
  s.finish()
}

interface Middle {
  /** Runs when the first step has answered. */
  readonly act: (s: Scene) => void
  readonly answers: readonly number[]
  readonly end: number
}
const { Shorter, Published, Done } = Progress
const middles: Readonly<Record<string, Middle>> = {
  "": {
    act: () => {},
    answers: [Shorter, Shorter, Published, Published, Published, Done],
    end: PIECE,
  },
  // Then nothing is left to take. It must not get longer again.
  ", a peer cuts it to one byte": {
    act: (s) => s.f.equal("the peer", s.peer().resize(s.fd, 1), 0),
    answers: [Shorter, Published, Done],
    end: 1,
  },
  ", given up": {
    act: () => {
      throw new Lost()
    },
    answers: [Shorter],
    end: PIECE,
  },
}
/** Nobody has mapped the file when the cut begins. After its first edit a program maps two parts, and the rest takes a resize. */
export function mapsBetweenCuts(f: Findings): void {
  for (const [name, middle] of Object.entries(middles))
    mapsAfterFirst(f, `a program${name}`, middle)
}
/** The page cuts such a file in one hold of the lock, so nobody can map it in between. */
export function pageCutsAtOnce(f: Findings): void {
  const world = makeWorld(false, 2 * MANY_PAGES)
  const s = new Scene(f, { bytes: MANY * PAGE, parts: [], world })
  const page = s.mapped.onPage()
  const watcher = new Watcher(s)
  const { left } = s
  namesVersion(s, page)
  let between = 0
  page.between = () => between++
  f.equal("the page", page.resize(s.fd, PIECE), 0)
  f.equal("steps that others see", between, 0)
  f.equal("length", s.size, PIECE)
  watcher.hears("told", 1)
  f.equal("pages that files can have", s.left, left + FREED)
  s.finish()
}
/** `open` with `O_TRUNC` never leaves a cut to the page, which would make the whole call again. It cuts such a file with a resize. */
export function pageCutsBesideOpen(f: Findings): void {
  for (const isGivenUp of [false, true]) pageRefusedThenCuts(f, isGivenUp)
}
function pageRefusedThenCuts(f: Findings, isGivenUp: boolean): void {
  const s = longOne(f)
  const page = s.mapped.onPage()
  const watcher = new Watcher(s)
  const { left } = s
  const heard: number[] = []
  page.heard = (answer) => {
    heard.push(answer)
    if (isGivenUp && heard.length === 2) throw new Lost()
  }
  const what = `O_TRUNC${isGivenUp ? ", given up" : ""}`
  f.equal(`${what}: open`, page.empty(PATH).opened, -EFBIG)
  f.equal(`${what}: length after that`, s.size, MANY * PAGE)
  f.equal(`${what}: pages after that`, s.left, left)
  watcher.hears(`${what}: told of the open`, 0)
  try {
    f.equal(what, page.resize(s.fd, 0), 0)
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    page.heard = undefined
    watcher.hears(`${what}: told before`, 0)
    f.equal(`${what}: abandon`, page.abandon(s.fd), 0)
    watcher.hears(`${what}: told by abandon`, 1)
    f.equal(`${what}, anew`, page.resize(s.fd, 0), 0)
  }
  const all = [Progress.More, Shorter, Shorter, Published, Published, Published, Done]
  f.equal(`${what}: answers`, heard.join(), (isGivenUp ? all.slice(0, 2) : all).join())
  f.equal(`${what}: length`, s.size, 0)
  watcher.hears(`${what}: told of the end`, 1)
  f.equal("let go", page.calls.let_go(page.caller), 0)
  f.equal(`${what}: pages that files can have`, s.left, left + MANY + 1)
  f.equal(`${what}: grow`, s.resize(BOTH), 0)
  s.shows(`${what}: the old bytes`, 0, BOTH, 0)
  s.finish()
}
function mapsAfterFirst(f: Findings, what: string, { act, answers, end }: Middle): void {
  const world = makeWorld(false, 2 * MANY_PAGES)
  const s = new Scene(f, { bytes: MANY * PAGE, parts: [], world })
  const { host } = s
  const watcher = new Watcher(s)
  const { left } = s
  const heard: number[] = []
  host.between = () => {
    if (s.homes.length === 0) s.homes.push(s.mapped.map(0), s.mapped.map(PART))
  }
  host.heard = (answer) => {
    heard.push(answer)
    if (heard.length === 1) act(s)
  }
  try {
    f.equal(what, host.resize(s.fd, PIECE), 0)
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    host.heard = undefined
    watcher.hears(`${what}: told before`, 0)
    f.equal(`${what}: abandon`, host.abandon(s.fd), 0)
    watcher.hears(`${what}: told by abandon`, 1)
    f.equal(`${what}, anew`, host.resize(s.fd, PIECE), 0)
  }
  f.equal(`${what}: answers`, heard.join(), answers.join())
  f.equal("let go", host.calls.let_go(host.caller), 0)
  f.equal(`${what}: length`, s.size, end)
  s.shows(`${what}: the old bytes`, 0, end, OLD)
  if (end === PIECE) f.equal(`${what}: pages that files can have`, s.left, left + FREED)
  f.equal(`${what}: grow`, s.resize(BOTH), 0)
  s.shows(`${what}: the rest`, end, BOTH, 0)
  s.finish()
}

/** Whoever watches the file hears of the length in between. Then the same call can begin anew. */
export function givesUpShorter(f: Findings): void {
  for (const [name, resize] of Object.entries(ways)) {
    if (name === FAR) continue
    for (const at of [2, 3]) {
      const s = longOne(f)
      const watcher = new Watcher(s)
      const { host, h } = s
      const { size: from, left } = s
      const by = { host, slot: h.task.slot, fd: s.fd }
      const what = `${name}, given up after step ${at}`
      f.isTrue(
        `${what}: it stops`,
        stopsAfter(at, s, by, () => resize(s, host, PIECE)),
      )
      const { size } = s
      f.isTrue(`${what}: length ${size}`, size < from && size > PIECE)
      watcher.hears(`${what}: told before`, 0)
      f.equal("abandon", host.abandon(descriptorOf(s, resize)), 0)
      watcher.hears(`${what}: told by abandon`, 1)
      f.equal(`${what}: kept`, keptBy(h.world.kernel, by.slot).owner, Owner.Nothing)
      f.equal(`${what}: length after that`, s.size, size)
      f.equal(`${what}, anew`, resize(s, host, PIECE), 0)
      watcher.hears(`${what}: told of the last length`, 1)
      f.equal(`${what}: pages that files can have`, s.left, left + FREED)
      f.equal(`${what}: grow`, s.resize(BOTH), 0)
      s.shows(`${what}: the rest`, PIECE, BOTH, 0)
      s.finish()
    }
  }
}
