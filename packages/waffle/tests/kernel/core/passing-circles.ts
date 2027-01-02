/**
 * Unix sockets that are sent through each other at random, so that circles come and go. The test keeps no model of who holds whom:
 * after each step the check of the tables counts everything anew, and once all descriptors are closed nothing may be left.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll, type Stop } from "../../../../../lab/combined/core/stops.ts"
import { Message, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { ENOBUFS } from "../../../core/control/errno.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { Network, NETWORK_BASE } from "../../../kernel/tables/rows.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { countsOf } from "../audit/counts.ts"
import { Core, coreNamed } from "./builds.ts"
import { Circle, circlesIn } from "./circle-kinds.ts"
import { Dice } from "./dice.ts"
import { Channel } from "./file-channel.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { unix } from "./socket-steps.ts"
import { chooseCore } from "./version.ts"

const SEEDS = [23, 101, 887, 4099]
const STEPS = 160
/** Each step of a close is tried by itself, which takes long. So these histories are short, and there are only a few. */
const INTERRUPTED = { steps: 20, histories: 2, tried: 40, held: 4 }
/** So many descriptors at most, so that the sockets meet each other again and again. */
const MANY = 24
const MOST_FILES = 4
const NAME = unix("\0circles")
/** What a send may answer here: the other side is gone, was reset or is full, or it is a listener. */
const REFUSED: readonly number[] = [
  Errno.PIPE,
  Errno.AGAIN,
  ENOBUFS,
  NetErrno.NOTCONN,
  NetErrno.CONNRESET,
]

class Circles {
  readonly open: number[] = []
  /** How often each thing has happened, because a history in which nothing goes through shows nothing. */
  readonly seen = { sent: 0, taken: 0, peeked: 0, accepted: 0, replaced: 0 }
  readonly channel: Channel
  private readonly listener: number

  constructor(f: Findings, h: Hand) {
    this.channel = new Channel(f, h)
    this.listener = this.channel.listener(NAME, 3)
    this.open.push(this.listener)
    this.addPair()
  }

  step(dice: Dice): void {
    const kind = dice.below(10)
    if (this.open.length < 2 || (kind === 0 && this.open.length < MANY)) return this.addPair()
    if (kind === 1 && this.open.length < MANY) return this.connect()
    if (kind === 2) return this.accept(dice)
    if (kind < 6) return this.send(dice)
    if (kind < 8 && this.open.length < MANY) return this.take(dice, dice.rarely(3))
    if (kind === 8) return this.replace(dice)
    this.close(dice.of(this.open))
  }

  private addPair(): void {
    this.open.push(...this.channel.pair(TypeFlag.NONBLOCK))
  }
  private connect(): void {
    const { channel } = this
    const client = channel.socket(Domain.UNIX, SocketType.STREAM | TypeFlag.NONBLOCK)
    channel.connect(client, NAME)
    this.open.push(client)
  }
  private accept(dice: Dice): void {
    const { channel } = this
    if (this.open.length >= MANY || channel.accept(dice.of(this.open), TypeFlag.NONBLOCK) !== 0)
      return
    this.open.push(channel.told)
    this.seen.accepted++
  }
  private send(dice: Dice): void {
    const files = Array.from({ length: 1 + dice.below(MOST_FILES) }, () => dice.of(this.open))
    const length = 1 + dice.below(3)
    // Without the signal, which would end the program.
    const errno = this.channel.sendFiles(dice.of(this.open), files, length, Message.NOSIGNAL)
    if (errno === 0) this.seen.sent++
    else this.channel.f.isTrue(`send: ${errno}`, REFUSED.includes(errno!))
  }
  private take(dice: Dice, peek: boolean): void {
    const flags = Message.DONTWAIT | (peek ? Message.PEEK : 0)
    const room = dice.below(MOST_FILES + 1)
    const { files } = this.channel.tryTake(dice.of(this.open), room, 4, flags)
    this.open.push(...files)
    if (files.length > 0) this.seen[peek ? "peeked" : "taken"]++
  }
  private replace(dice: Dice): void {
    const [from, to] = [dice.of(this.open), dice.of(this.open)]
    if (from === to) return
    this.channel.f.equal("dup2", this.channel.program.dup(from, to, DupFlag.EXACT), to)
    this.seen.replaced++
  }
  close(fd: number): void {
    this.channel.close(fd)
    this.open.splice(this.open.indexOf(fd), 1)
  }
  /** Until so many are left. */
  closeDownTo(count: number): void {
    while (this.open.length > count) this.close(this.open[0]!)
  }
}

function replay(f: Findings, h: Hand, seed: number, steps: number): Circles {
  const circles = new Circles(f, h)
  const dice = new Dice(seed)
  for (let step = 1; step <= steps; step++) {
    circles.step(dice)
    const { length } = f.wrong
    f.isWhole(h, circles.channel.own)
    if (f.wrong.length > length) throw new Error(`seed ${seed}, wrong since step ${step}`)
  }
  return circles
}

/** The smallest circle of each kind. What one of them holds may not count as another. */
const MADE: Readonly<Record<Circle, (channel: Channel) => void>> = {
  [Circle.OWN_QUEUE](channel) {
    const [send, receive] = channel.pair()
    channel.f.equal("send", channel.sendFiles(send, [receive]), 0)
  },
  [Circle.RING](channel) {
    const [toFirst, first] = channel.pair()
    const [toSecond, second] = channel.pair()
    channel.f.equal("the second to the first", channel.sendFiles(toFirst, [second]), 0)
    channel.f.equal("the first to the second", channel.sendFiles(toSecond, [first]), 0)
  },
  [Circle.LISTENER](channel) {
    const listener = channel.listener(NAME, 1)
    const client = channel.socket(Domain.UNIX)
    channel.f.equal("connect", channel.connect(client, NAME), 0)
    channel.f.equal("send", channel.sendFiles(client, [listener]), 0)
  },
}
const circles: Cases = {
  "sockets sent through each other at random leave nothing behind"(f) {
    const seen: Record<string, number> = {}
    for (const seed of SEEDS) {
      const history = replay(f, new Hand(false), seed, STEPS)
      const { channel } = history
      history.closeDownTo(0)
      channel.checkCounts(0, 0)
      f.equal(`seed ${seed}, sockets left`, channel.socketCount(), 0)
      f.equal(`seed ${seed}, pipes left`, countsOf(channel.h.world.kernel).pipes, 0)
      for (const [kind, count] of Object.entries(history.seen))
        seen[kind] = (seen[kind] ?? 0) + count
    }
    for (const [kind, count] of Object.entries(seen)) f.isTrue(`nothing was ${kind}`, count > 0)
  },
  "each kind of circle is told from the others"(f) {
    for (const [kind, make] of Object.entries(MADE)) {
      const h = new Hand(false)
      make(new Channel(f, h))
      f.equal("what is there", Array.from(circlesIn(h.world.kernel.words)).join(), kind)
    }
  },
}

/** A history up to its last descriptor. */
function upToTheLast(f: Findings, h: Hand, seed: number): number {
  const history = replay(f, h, seed, INTERRUPTED.steps)
  history.closeDownTo(1)
  return history.open[0]!
}
/**
 * Seeds with which the last descriptor holds files in messages, so that its close has more to do than its own socket. Files in a plain
 * chain would do for that, and nobody would have to look for circles. So together these histories have every kind of them.
 */
function worthwhile(f: Findings): readonly number[] {
  const found: number[] = []
  const circles = new Set<Circle>()
  for (let seed = 1; seed <= INTERRUPTED.tried && found.length < INTERRUPTED.histories; seed++) {
    const h = new Hand(false)
    upToTheLast(f, h, seed)
    const { words } = h.world.kernel
    if (words[NETWORK_BASE + Network.Passed]! < INTERRUPTED.held) continue
    found.push(seed)
    for (const circle of circlesIn(words)) circles.add(circle)
  }
  f.equal("histories whose last descriptor holds files", found.length, INTERRUPTED.histories)
  for (const circle of Object.values(Circle))
    f.isTrue(`no last descriptor holds ${circle}`, circles.has(circle))
  return found
}
/** Only the checked build stops at each store. */
const interruptedCircles: Cases = {
  "the last close of random circles goes on after an interruption"(f) {
    for (const seed of worthwhile(f)) {
      let last = -1
      const stop: Stop = {
        prepare: (h) => void (last = upToTheLast(f, h, seed)),
        call: (h) => new Channel(f, h).close(last),
        several: true,
      }
      for (const fate of Object.values(Fate)) {
        const name = `seed ${seed}, ${fate}`
        const tried = tryAll(name, stop, false, fate)
        f.isTrue(`${name} was never interrupted`, tried.steps > 0)
        f.equal(name, tried.bad.join("\n"), "")
      }
    }
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
await runCases(
  chosen === Core.CHECKED ? { ...circles, ...interruptedCircles } : circles,
  () => false,
)
