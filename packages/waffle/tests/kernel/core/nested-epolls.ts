/**
 * What an `epoll` says to whoever waits for the `epoll` itself, with `poll` or with another one.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/nested-epolls.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock } from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EDGE, EventProgram, inMs, ONCE } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { inTime, toRead } from "./polling.ts"
import { BUFFER } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { inet } from "./socket-steps.ts"
import { Talker } from "./talker.ts"
import { chooseCore } from "./version.ts"
import { auditEpolls } from "../audit/epolls.ts"

const PORT = 5000
const PIPE_BYTES = 65536
const PAGE_BYTES = 4096
/** So often an epoll can itself be watched. How many files it watches is not limited by this. */
const MOST_ON_ONE = 32
/** More than one poll takes in these cases on any computer, and less than one that looks at everything again and again. */
const HANG_MS = 10_000
/** So many files one poll may ask for. */
const MOST_ASKED = 1024
/** With so many watches of one file, and so many changes of it, a wake that went every way up would take minutes. */
const [MANY, MORE] = [800, 50]

function programOf(): readonly [h: Hand, program: EventProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  return [h, new EventProgram(h)]
}
/** Another thread of the same process. */
function threadOf(h: Hand): EventProgram {
  const other = new EventProgram(h)
  other.by = secondThread(h)
  return other
}
function isGood(f: Findings, h: Hand): void {
  f.isWhole(h)
  f.equal("the rows of epoll", auditEpolls(h.world.kernel).join("; "), "")
  isInRust(f, h, "epoll_ctl", "epoll_pwait", "poll_oneoff")
}
/** What an `epoll` tells now. */
function tells(
  f: Findings,
  program: EventProgram,
  epoll: number,
  what: string,
  want: string,
): void {
  f.equal(what, program.wait(epoll, 0), 0)
  f.equal(`${what}: the events`, program.told, want)
}

/** Who waits until an epoll has something to tell. */
const Who = { POLL: "poll", OUTER: "an epoll around it" } as const
type Who = (typeof Who)[keyof typeof Who]
interface Nest {
  readonly f: Findings
  readonly h: Hand
  readonly program: EventProgram
  readonly inner: number
  /** Somebody waits for the inner one, and `news` has to wake them. */
  readonly hears: (what: string, news: () => void) => void
}
function nest(f: Findings, who: Who): Nest {
  const [h, program] = programOf()
  const other = threadOf(h)
  const [inner, outer] = [program.epoll()!, program.epoll()!]
  f.equal("an epoll in another", program.watch(outer, inner), 0)
  const wait = (): number | undefined =>
    who === Who.POLL ? other.poll(toRead(inner)) : other.wait(outer, -1)
  const heard = (): string => (who === Who.POLL ? other.heard : other.told)
  const hears = (what: string, news: () => void): void => {
    const waits = onWaits(other, news)
    f.equal(`${what}: the wait of ${who}`, wait(), 0)
    f.equal(`${what}: times that it slept`, waits(), 1)
    f.equal(`${what}: what it hears`, heard(), who === Who.POLL ? "1 in" : `${inner} in`)
  }
  return { f, h, program, inner, hears }
}
/** The first news of an `eventfd` are taken without its epoll, and then there are others. */
function hearsAgain(who: Who, events: number, isAsked: boolean): Case {
  return (f) => {
    const { h, program, inner, hears } = nest(f, who)
    const event = program.eventfd(0)!
    f.equal("watch", program.watch(inner, event, events), 0)
    for (const what of ["the first news", "the second", "the third"]) {
      hears(what, () => f.equal("add", program.add(event, 1n), 0))
      if (isAsked) tells(f, program, inner, `${what}, from itself`, `${event} in`)
      f.equal("take them", program.take(event), 1n)
    }
    isGood(f, h)
  }
}
function hearsOfRoom(who: Who): Case {
  return (f) => {
    const { h, program, inner, hears } = nest(f, who)
    program.pipe()
    const [read, write] = [2, 3]
    const fills = (bytes: number): void => {
      program.list([BUFFER, bytes])
      f.equal("write", program.write(write), 0)
    }
    const empties = (): void => {
      program.list([BUFFER, PAGE_BYTES])
      f.equal("read", program.read(read), 0)
    }
    fills(PIPE_BYTES)
    f.equal("watch", program.watch(inner, write, Ready.Out), 0)
    for (const what of ["the first room", "the second"]) {
      hears(what, empties)
      fills(PAGE_BYTES)
    }
    isGood(f, h)
  }
}
const again: Readonly<Record<string, Case>> = Object.fromEntries(
  Object.values(Who).flatMap((who) => [
    [`${who} hears of news again, which were told in between`, hearsAgain(who, Ready.In, true)],
    [`${who} hears of news again, which nobody has asked for`, hearsAgain(who, Ready.In, false)],
    [`${who} hears of each change`, hearsAgain(who, Ready.In | EDGE, false)],
    [`${who} hears of room in a pipe again`, hearsOfRoom(who)],
  ]),
)

/** Each of these epolls watches the one before it as often as it can. */
function chain(f: Findings, program: EventProgram, count: number): readonly number[] {
  const epolls = Array.from({ length: count }, () => program.epoll()!)
  for (const [at, outer] of epolls.slice(1).entries())
    for (let copy = 0; copy < MOST_ON_ONE; copy++)
      f.equal("watch", program.watch(outer, program.dup(epolls[at]!, 0)!), 0)
  return epolls
}
/** An outer epoll that wants to hear only of changes. */
function onlyChanges(
  f: Findings,
): readonly [h: Hand, program: EventProgram, inner: number, outer: number] {
  const [h, program] = programOf()
  const [inner, outer] = [program.epoll()!, program.epoll()!] as const
  f.equal("an epoll in another", program.watch(outer, inner, Ready.In | EDGE), 0)
  return [h, program, inner, outer]
}

const LIMITED = "an epoll that many watch"
const NEWS_ON_NEWS = "an epoll hears of more news of one that has some"
const ASKED = "asking an epoll is no news for one around it"
const CHANGED = "a watch that is changed is no news when it had some, and keeps its place"
const CONNECTS = "an epoll hears that a socket connects that could be written to before"
const MOST_WAYS = "epolls that watch each other as often as they can"
const MANY_WAYS = "more news go up once, however many ways there are"
const cases: Readonly<Record<string, Case>> = {
  ...again,
  "a poll of an epoll in which only some have news left"(f) {
    const { h, program, inner, hears } = nest(f, Who.POLL)
    const events = [1, 2, 3, 4].map(() => program.eventfd(1)!)
    const [first, second, third, fourth] = events as [number, number, number, number]
    for (const fd of events) f.equal("watch", program.watch(inner, fd), 0)
    for (const fd of [first, second, fourth]) f.equal("take", program.take(fd), 1n)
    f.equal("poll", program.poll(toRead(inner)), 0)
    f.equal("the third has news", program.heard, "1 in")
    isGood(f, h)
    program.add(first, 1n)
    tells(f, program, inner, "the first one comes behind it", `${third} in, ${first} in`)
    for (const fd of [first, third]) f.equal("take", program.take(fd), 1n)
    hears("the second", () => program.add(second, 1n))
    tells(f, program, inner, "only that", `${second} in`)
    isGood(f, h)
  },
  "very many watches lose their news in one change"(f) {
    const [h, program] = programOf()
    const [counters, copies] = [4, 249]
    const inner = [program.epoll()!, program.epoll()!]
    const events = Array.from({ length: counters }, () => program.eventfd(0)!)
    const all = events.flatMap((event) =>
      [event].concat(Array.from({ length: copies }, () => program.dup(event, 0)!)),
    )
    for (const epoll of inner) {
      const watched = all.filter((fd) => program.watch(epoll, fd) === 0)
      f.equal("watches", watched.length, counters * (copies + 1))
    }
    for (const event of events) f.equal("add", program.add(event, 1n), 0)
    f.equal("a poll of all", program.poll(...inner.map(toRead)), 0)
    f.equal("both have news", program.heard, "1 in, 2 in")
    for (const event of events) f.equal("take", program.take(event), 1n)
    f.equal(
      "a poll without news",
      program.poll(...inner.map(toRead), inTime(Clock.MONOTONIC, 0)),
      0,
    )
    f.equal("no news", program.heard, "3 time")
    for (const event of events) {
      const waits = onWaits(program, () => f.equal("add", program.add(event, 1n), 0))
      f.equal("a poll that waits", program.poll(...inner.map(toRead)), 0)
      f.equal("times that it slept", waits(), 1)
      f.equal("both hear of it", program.heard, "1 in, 2 in")
      f.equal("take", program.take(event), 1n)
    }
    f.equal("a poll after all", program.poll(...inner.map(toRead), inTime(Clock.MONOTONIC, 0)), 0)
    f.equal("nothing is left", program.heard, "3 time")
    f.equal("the rows of epoll", auditEpolls(h.world.kernel).join("; "), "")
    isGood(f, h)
  },
  "a timer comes due for an epoll that doesn't want to hear of it"(f) {
    const [h, program] = programOf()
    const [timer, event] = [program.timerfd(Clock.MONOTONIC)!, program.eventfd(0)!]
    const [deaf, inner] = [program.epoll()!, program.epoll()!]
    f.equal("room in a timer", program.watch(deaf, timer, Ready.Out), 0)
    f.equal("a number", program.watch(deaf, event), 0)
    f.equal("the timer", program.watch(inner, timer), 0)
    for (let round = 0; round < 3; round++) {
      program.setTime(timer, inMs(1), 1)
      program.add(event, 1n)
      f.equal("take the number", program.take(event), 1n)
      f.equal("poll", program.poll(toRead(deaf), toRead(inner)), 0)
      f.equal("only one of them hears of it", program.heard, "2 in")
      isGood(f, h)
      f.equal("the timer", program.take(timer), 1n)
    }
    const waits = onWaits(program, () => program.add(event, 1n))
    f.equal("a poll that waits", program.poll(toRead(deaf), toRead(inner)), 0)
    f.equal("the number", program.heard, "1 in")
    f.equal("times that it slept", waits(), 1)
    isGood(f, h)
  },
  [LIMITED](f) {
    const [h, program] = programOf()
    const event = program.eventfd(0)!
    const [inner, outer, other] = [program.epoll()!, program.epoll()!, program.epoll()!]
    f.equal("watch the number", program.watch(inner, event), 0)
    const copies = Array.from({ length: MOST_ON_ONE }, () => program.dup(inner, 0)!)
    for (const fd of copies) f.equal(`watch ${fd}`, program.watch(outer, fd), 0)
    f.equal("one more", program.watch(outer, inner), -Errno.INVAL)
    f.equal("in another one", program.watch(other, inner), -Errno.INVAL)
    f.equal("a circle is told first", program.watch(inner, outer), -Errno.LOOP)
    f.equal("any other file", program.watch(outer, event), 0)
    const [first, second] = copies as [number, number]
    f.equal("change one", program.control(outer, Ctl.MOD, first, Ready.In | ONCE), 0)
    f.equal("end one", program.control(outer, Ctl.DEL, second), 0)
    f.equal("then there is room", program.watch(other, inner), 0)
    f.equal("and no more", program.watch(other, second), -Errno.INVAL)
    program.add(event, 1n)
    f.equal("all that hear of it", program.wait(outer, 0, 2 * MOST_ON_ONE), 0)
    f.equal("without the one that ended", program.moved, MOST_ON_ONE)
    isGood(f, h)
  },
  [NEWS_ON_NEWS](f) {
    const [h, program, inner, outer] = onlyChanges(f)
    const [event, other] = [program.eventfd(0)!, program.eventfd(0)!]
    for (const fd of [event, other]) f.equal("watch", program.watch(inner, fd), 0)
    const hears = (what: string, news: () => void): void => {
      news()
      tells(f, program, outer, what, `${inner} in`)
      tells(f, program, outer, `${what}, and only once`, "")
      isGood(f, h)
    }
    hears("the first", () => program.add(event, 1n))
    hears("more of the same file", () => program.add(event, 1n))
    hears("another file", () => program.add(other, 1n))
    f.equal("take", program.take(other), 1n)
    hears("the file whose news were taken", () => program.add(other, 1n))
    const waits = onWaits(program, () => program.add(event, 1n))
    f.equal("the wait", program.wait(outer, -1), 0)
    f.equal("times that it slept", waits(), 1)
    f.equal("what it hears", program.told, `${inner} in`)
    isGood(f, h)
  },
  [ASKED](f) {
    const [h, program, inner, outer] = onlyChanges(f)
    const event = program.eventfd(1)!
    f.equal("watch", program.watch(inner, event), 0)
    tells(f, program, outer, "the first news", `${inner} in`)
    for (let round = 0; round < 2; round++) {
      tells(f, program, inner, "the inner one", `${event} in`)
      tells(f, program, outer, "nothing new", "")
    }
    isGood(f, h)
  },
  [CHANGED](f) {
    const [h, program, inner, outer] = onlyChanges(f)
    const events = [program.eventfd(1)!, program.eventfd(1)!] as const
    const [first, second] = events
    for (const fd of events) f.equal("watch", program.watch(inner, fd), 0)
    tells(f, program, outer, "the first news", `${inner} in`)
    f.equal("change", program.control(inner, Ctl.MOD, first, Ready.In | ONCE), 0)
    tells(f, program, outer, "nothing new", "")
    tells(f, program, inner, "in this order", `${first} in, ${second} in`)
    f.equal("change it again", program.control(inner, Ctl.MOD, first, Ready.In), 0)
    tells(f, program, outer, "it had told all", `${inner} in`)
    tells(f, program, inner, "in that order", `${second} in, ${first} in`)
    isGood(f, h)
  },
  [CONNECTS](f) {
    const [h, program, inner, outer] = onlyChanges(f)
    const talker = new Talker(f, h)
    talker.listener(inet(PORT))
    const client = talker.socket()
    f.equal("watch", program.watch(inner, client, Ready.Out), 0)
    tells(f, program, outer, "a new socket", `${inner} in`)
    f.equal("connect", talker.connect(client, inet(PORT)), 0)
    tells(f, program, outer, "one that is connected", `${inner} in`)
    tells(f, program, outer, "nothing new", "")
    isGood(f, h)
  },
  [MANY_WAYS](f) {
    const [h, program] = programOf()
    const event = program.eventfd(1)!
    const begin = performance.now()
    const epolls = chain(f, program, 5)
    for (let copy = 0; copy < MANY; copy++)
      f.equal("watch", program.watch(epolls[0]!, program.dup(event, 0)!), 0)
    for (let more = 0; more < MORE; more++) f.equal("add", program.add(event, 1n), 0)
    f.equal("the outermost", program.wait(epolls.at(-1)!, 0, 1), 0)
    f.equal("events", program.moved, 1)
    const ms = performance.now() - begin
    f.isTrue(`it took ${ms} ms`, ms < HANG_MS)
    isGood(f, h)
  },
  [MOST_WAYS](f) {
    const [h, program] = programOf()
    const event = program.eventfd(0)!
    const begin = performance.now()
    const epolls = chain(f, program, 5)
    const outermost = epolls.at(-1)!
    f.equal("watch the number", program.watch(epolls[0]!, event), 0)
    const asked = Array.from({ length: MOST_ASKED }, () => toRead(outermost))
    f.equal("one more around them", program.watch(program.epoll()!, outermost), -Errno.LOOP)
    f.equal("a circle", program.watch(epolls[0]!, outermost), -Errno.LOOP)
    const waits = onWaits(program, () => program.add(event, 1n))
    f.equal("a poll that asks for one of them very often", program.poll(...asked), 0)
    f.equal("times that it slept", waits(), 1)
    f.equal("what it hears", program.moved, MOST_ASKED)
    f.equal("take the number", program.take(event), 1n)
    f.equal("nothing now", program.wait(outermost, 0), 0)
    f.equal("no events", program.told, "")
    const ms = performance.now() - begin
    f.isTrue(`it took ${ms} ms`, ms < HANG_MS)
    isGood(f, h)
  },
}
/** In TypeScript the outer epoll hears of other things than on Linux, and the ways have no limit, so that two cases would take hours. */
const ONLY_IN_RUST: ReadonlySet<string> = new Set([
  LIMITED,
  NEWS_ON_NEWS,
  ASKED,
  CHANGED,
  CONNECTS,
  MANY_WAYS,
  MOST_WAYS,
])

stopClock()
const core = coreNamed(process.env.LAB_CORE)
await chooseCore(core, coreFile)
await runCases(cases, (name) => core === Core.TYPESCRIPT && ONLY_IN_RUST.has(name))
