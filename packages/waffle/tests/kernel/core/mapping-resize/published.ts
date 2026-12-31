/** From the step on that publishes a shorter length, the answer says so. Then the host can wait as long as it has to, and make other
 * calls meanwhile, but never the same one from its start. */
import { Answer } from "../../../../kernel/core/shared-numbers.ts"
import { Flag } from "../../../../kernel/tables/events.ts"
import { Errno, THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { Change } from "../../../../kernel/tables/watches.ts"
import { endProcess } from "../../processes.ts"
import { eventsOf } from "../eventful.ts"
import type { Findings } from "../findings.ts"
import { keptBy, Owner } from "../kept-length.ts"
import { close, unlink } from "../programs.ts"
import { thread } from "../relatives.ts"
import { WatchProgram } from "../watching-program.ts"
import { byDescriptor, byPath, stopsAfter } from "./abandoned.ts"
import { Host, PART, PIECE, Progress } from "./host.ts"
import { OTHER_PATH, PLACE } from "./kept.ts"
import { namesNothing, namesVersion } from "./page-version.ts"
import { filled, leaveBehindEnd, NEW, OLD, PATH, Scene } from "./scene.ts"

const BOTH = 2 * PART
export type Resize = (s: Scene, host: Host, size: number) => number
export const FAR = "a far pwrite"
export const ways: Readonly<Record<string, Resize>> = {
  ftruncate: (s, host, size) => host.resize(s.fd, size),
  truncate: (s, host, size) => byPath(s, host, s.h.task.slot, size),
  [FAR]: (s, host, size) => host.write(s.fd, size - 1, filled(1, 0)) - 1,
}

export function saysWhen(f: Findings): void {
  for (const [name, resize] of Object.entries(ways)) {
    saysFrom(f, `${name}, longer`, resize, PIECE, BOTH)
    if (name === FAR) continue
    for (const to of [0, PIECE]) saysFrom(f, `${name}, to ${to}`, resize, BOTH, to)
    overtakes(f, name, resize)
  }
}
/** Only a shrink can have its length while there is more to do. */
function saysFrom(f: Findings, what: string, resize: Resize, from: number, to: number): void {
  const s = new Scene(f, { bytes: from })
  leaveBehindEnd(s, from)
  const published = listens(s, what, to)
  f.equal(what, resize(s, s.host, to), 0)
  // The new length, and one part after the other.
  f.equal(`${what}: how often it says that`, published.length, to < from ? 3 : 0)
  s.finish()
}
/** Compares every answer with the length that the file has then. */
function listens(s: Scene, what: string, to: number): number[] {
  const published: number[] = []
  let steps = 0
  s.host.heard = (answer) => {
    steps++
    if (answer === Progress.Done) return
    const said = s.size === to ? Progress.Published : Progress.More
    s.f.equal(`${what}: answer ${steps}`, answer, said)
    if (answer === Progress.Published) published.push(steps)
  }
  return published
}
/** The file gets longer than the call wants before that has published. So it has to be cut. */
function overtakes(f: Findings, name: string, resize: Resize): void {
  const s = new Scene(f, { bytes: PIECE })
  leaveBehindEnd(s, PIECE)
  const { h, host } = s
  const second = thread(h, h.task, true)
  const peer = new Host(host.core, second, s.mapped.homes)
  const what = `${name}, longer, and another thread makes it longer still`
  const published = listens(s, what, BOTH)
  s.host.between = (steps) => {
    if (steps === 2) f.equal("the other thread", peer.resize(s.fd, BOTH + PART), 0)
  }
  f.equal(what, resize(s, s.host, BOTH), 0)
  f.isTrue(`${what}: it says that`, published.length > 0)
  f.equal(`${what}: length`, s.size, BOTH)
  s.shows(what, PIECE, BOTH, 0)
  endProcess(h.world.kernel, second, THREAD_OVER)
  s.finish()
}

export interface Between {
  readonly s: Scene
  readonly other: Scene
  readonly peer: Host
  /** The caller of the shrink, with this file and with the other one. */
  readonly host: Host
  readonly beside: Host
}
export interface Act {
  readonly act: (between: Between) => void
  /** How long the file is after all of it, when that isn't what the shrink wants. */
  readonly end?: number
  /** What comes behind the shorter length. */
  readonly value?: number
  readonly isStopped?: boolean
  /** It is about the file of the shrink. */
  readonly isSame?: boolean
}
export const APPENDED = 100
/** Its last step is never made, and it has charged pages. */
const stops = (s: Scene, host: Host): void =>
  s.f.isTrue(
    "the second one stops",
    stopsAfter(3, s, { host, slot: s.h.task.slot, fd: s.fd }, byDescriptor),
  )
export const acts: Readonly<Record<string, Act>> = {
  nothing: { act: () => {} },
  "an append": {
    act: ({ s, peer }) =>
      s.f.equal("append", peer.write(s.fd, PIECE, filled(APPENDED, NEW)), APPENDED),
    end: PIECE + APPENDED,
    value: NEW,
  },
  "a growth of another file": {
    act: ({ other, beside }) => other.f.equal("grow the other", other.resize(BOTH, beside), 0),
  },
  "a shrink of another file": {
    act({ other, beside }) {
      other.f.equal("grow the other", other.resize(BOTH, beside), 0)
      other.f.equal("cut the other", other.resize(1, beside), 0)
    },
  },
  "a growth of another file that stops": {
    act: ({ other, beside }) => stops(other, beside),
    isStopped: true,
  },
  "a growth of the same file": {
    act: ({ s, host }) => s.f.equal("grow", s.resize(BOTH, host), 0),
    end: BOTH,
    value: 0,
  },
  "a shrink of the same file": {
    act({ s, host }) {
      s.f.equal("grow", s.resize(BOTH, host), 0)
      s.f.equal("cut", s.resize(PIECE, host), 0)
    },
  },
  "a growth of the same file that stops": {
    act: ({ s, host }) => stops(s, host),
    isStopped: true,
    isSame: true,
  },
}
/** Who makes the call. The page has named the version that it has seen. */
export interface By {
  readonly resize: Resize
  readonly isPage?: boolean
}
export const callers: Readonly<Record<string, By>> = {
  ftruncate: { resize: ways.ftruncate! },
  "the page": { resize: ways.ftruncate!, isPage: true },
  truncate: { resize: ways.truncate! },
}
export function betweenSteps(f: Findings): void {
  for (const [caller, by] of Object.entries(callers))
    for (const [name, act] of Object.entries(acts))
      // The first one after the new length, and after each part.
      for (const at of [1, 2, 3]) comesBetween(f, `${caller}, ${name}, ${at}`, by, act, at)
}
function comesBetween(
  f: Findings,
  what: string,
  { resize, isPage }: By,
  { act, end = PIECE, value = NEW, isStopped }: Act,
  at: number,
): void {
  const s = new Scene(f, { bytes: BOTH })
  const { h } = s
  const other = new Scene(f, { world: h.world, path: OTHER_PATH, place: PLACE })
  // Then a call of several steps keeps its open file, which the next one of the same caller finds.
  const beside = thread(h, h.task, true)
  const host = isPage ? s.mapped.onPage() : s.host
  const { slot } = h.task
  const between = {
    s,
    other,
    peer: s.peer(),
    host,
    beside: new Host(host.core, slot, other.mapped.homes),
  }
  if (isPage) namesVersion(s, host)
  let [published, left] = [0, 0]
  host.heard = (answer) => {
    if (answer !== Progress.Published || ++published !== at) return
    host.heard = undefined
    ;({ left } = s)
    if (isPage) namesNothing(host)
    act(between)
  }
  f.equal(what, resize(s, host, PIECE), 0)
  f.equal(`${what}: it came`, published, at)
  f.equal(`${what}: length`, s.size, end)
  // Whatever has come between, the shrink clears what is behind the end.
  const stale = s.homes.map(({ bytes, from }) =>
    bytes.subarray(Math.min(Math.max(end - from, 0), PART)).findIndex((byte) => byte !== 0),
  )
  f.equal(`${what}: old bytes behind the end`, stale.join(), "-1,-1")
  s.shows(`${what}: the old bytes`, 0, PIECE, OLD)
  s.shows(`${what}: behind them`, PIECE, end, value)
  f.equal("let go", host.calls.let_go(host.caller), 0)
  if (isStopped) f.equal(`${what}: pages of the stopped call`, s.left, left)
  f.equal("empty the other", other.resize(0), 0)
  if (end === PIECE) f.equal(`${what}: pages that files can have`, s.left, left)
  f.equal(`${what}: what the thread keeps`, keptBy(h.world.kernel, slot).owner, Owner.Nothing)
  f.equal(`${what}: grow`, s.resize(BOTH + PART), 0)
  s.shows(`${what}: the rest`, end, BOTH + PART, 0)
  endProcess(h.world.kernel, beside, THREAD_OVER)
  other.close()
  s.finish()
}

/** What has been told of files in this directory since the last look. */
export class Watcher {
  private readonly program: WatchProgram
  private readonly inbox: number
  constructor(private readonly s: Scene) {
    eventsOf(s.h.world)
    this.program = new WatchProgram(s.h)
    this.inbox = this.program.inotify(Flag.NONBLOCK)!
    this.program.observe(this.inbox, "/open", Change.WRITTEN)
  }
  /** Two equal ones in a row would be one, so this looks after each thing that could tell. */
  hears(what: string, times: number): void {
    const news = `1:${Change.WRITTEN.toString(16)} ${PATH.slice(PATH.lastIndexOf("/") + 1)}`
    this.s.f.equal(what, this.program.news(this.inbox), times === 0 ? Errno.AGAIN : news)
  }
}
export function tellsOnce(f: Findings): void {
  for (const [name, resize] of Object.entries(ways))
    for (const [from, to] of [
      [BOTH, PIECE],
      [PIECE, BOTH],
    ] as const) {
      if (name === FAR) continue
      const what = `${name} from ${from} to ${to}`
      tellsAtLength(f, what, resize, from, to)
      let at = 1
      while (abandonedAfter(f, `${what}, given up after step ${at}`, resize, from, to, at)) at++
      f.isTrue(`${what}: it took steps`, at > 3)
    }
}
/** The step that publishes the length tells of it, and nobody after that. */
function tellsAtLength(f: Findings, what: string, resize: Resize, from: number, to: number): void {
  const s = new Scene(f, { bytes: from })
  const watcher = new Watcher(s)
  const { host } = s
  let before = from
  host.heard = (answer) => {
    const { size } = s
    watcher.hears(`${what}: told with ${size} after ${answer}`, size === before ? 0 : 1)
    before = size
  }
  f.equal(what, resize(s, host, to), 0)
  f.equal("abandon", host.abandon(resize === ways.ftruncate ? s.fd : -1), 0)
  watcher.hears(`${what}: told by abandon after the last step`, 0)
  f.equal(`${what}: length`, s.size, to)
  s.finish()
}
function abandonedAfter(
  f: Findings,
  what: string,
  resize: Resize,
  from: number,
  to: number,
  at: number,
): boolean {
  const s = new Scene(f, { bytes: from })
  const watcher = new Watcher(s)
  const { host, h } = s
  const { left } = s
  const by = { host, slot: h.task.slot, fd: s.fd }
  if (!stopsAfter(at, s, by, () => resize(s, host, to))) {
    s.finish()
    return false
  }
  const { size } = s
  watcher.hears(`${what}: told before`, size === from ? 0 : 1)
  f.equal("abandon", host.abandon(resize === ways.ftruncate ? s.fd : -1), 0)
  watcher.hears(`${what}: told by abandon`, 0)
  // Nobody lets go after that.
  f.equal(`${what}: kept`, keptBy(h.world.kernel, by.slot).owner, Owner.Nothing)
  f.equal(`${what}: length`, s.size, size)
  if (size === from) f.equal(`${what}: pages that files can have`, s.left, left)
  f.equal(`${what}: grow`, s.resize(BOTH + PART), 0)
  s.shows(`${what}: behind the end`, Math.min(size, from), BOTH + PART, 0)
  s.finish()
  return true
}

/** The page never waits for the lock. A call whose length is there can end all the same, and leaves alone what the next one has charged. */
export function endsUnderLock(f: Findings): void {
  for (const to of [PIECE, BOTH + PART]) {
    const s = new Scene(f, { bytes: BOTH, parts: [0, PART, BOTH] })
    const page = s.mapped.onPage()
    const { words, at } = s.h.world
    const lock = at.base + Head.LOCK
    const by = { host: page, slot: s.h.task.slot, fd: s.fd }
    f.isTrue("the call stops", stopsAfter(2, s, by, byDescriptor, to))
    const { size } = s
    const isDone = size === to
    f.equal(`to ${to}: whether the length is there`, isDone, to < BOTH)
    if (isDone) stops(s, new Host(page.core, by.slot, s.mapped.homes))
    words[lock] = s.host.core.worker + 1
    const answer = page.abandon(s.fd)
    words[lock] = 0
    f.equal(`to ${to}: abandon under the lock`, answer, isDone ? 0 : Answer.BUSY)
    f.equal("let go", page.calls.let_go(page.caller), 0)
    f.equal(`to ${to}: length`, s.size, size)
    s.finish()
  }
}

/** Once the length is there, the shrink needs nobody who holds the file. The homes are clear in any case, as long as there are any. */
export function endsWithoutFile(f: Findings): void {
  for (const isMapped of [true, false]) {
    const s = new Scene(f, { bytes: BOTH })
    const { h, host, fd } = s
    const homes = s.homes.slice()
    const what = isMapped ? "a file that is only mapped" : "a file that is gone"
    host.heard = (answer) => {
      if (answer !== Progress.Published) return
      host.heard = undefined
      f.equal("close", close(h, fd), 0)
      f.equal("unlink", unlink(h, PATH), 0)
      if (!isMapped) s.mapped.unmap()
    }
    f.equal(what, host.resize(fd, PIECE), 0)
    f.equal("let go", host.calls.let_go(host.caller), 0)
    if (isMapped) {
      const stale = homes.map(({ bytes, from }) =>
        bytes.subarray(Math.max(PIECE - from, 0)).findIndex((byte) => byte !== 0),
      )
      f.equal(`${what}: old bytes behind the end`, stale.join(), "-1,-1")
      s.mapped.unmap()
    }
    f.isWhole(h)
  }
}
