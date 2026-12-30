/**
 * Unix sockets that are sent through each other at random, so that circles come and go. The test keeps no model of who holds whom:
 * after each step the check of the tables counts everything anew, and once all descriptors are closed nothing may be left.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll, type Stop } from "../../../../../lab/combined/core/stops.ts"
import { OTHER } from "../../../../../lab/combined/core/world.ts"
import { Message, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { ENOBUFS } from "../../../core/control/errno.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { countsOf } from "../audit/counts.ts"
import { orphansOf } from "../audit/handles.ts"
import { Dice } from "./dice.ts"
import { Channel } from "./file-channel.ts"
import type { Cases, Findings } from "./findings.ts"
import { unix } from "./socket-steps.ts"

const SEEDS = [23, 101, 887, 4099]
const STEPS = 160
/** Each step of a close is tried by itself there, which takes long. */
const INTERRUPTED = SEEDS.slice(0, 2)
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
  // `tryAll` has opened one for another Worker, which goes on.
  const own = orphansOf(h.world.files, OTHER)
  for (let step = 1; step <= steps; step++) {
    circles.step(dice)
    const { length } = f.wrong
    f.isWhole(h, own)
    if (f.wrong.length > length) throw new Error(`seed ${seed}, wrong since step ${step}`)
  }
  return circles
}

export const circles: Cases = {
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
}

/** Only the checked build stops at each store. */
export const interruptedCircles: Cases = {
  "the last close of random circles goes on after an interruption"(f) {
    for (const seed of INTERRUPTED) {
      let last = -1
      const stop: Stop = {
        prepare(h) {
          const history = replay(f, h, seed, STEPS / 4)
          history.closeDownTo(1)
          last = history.open[0]!
        },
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
