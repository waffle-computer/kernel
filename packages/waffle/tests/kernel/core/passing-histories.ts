/** Independently count each holder while a program sends copies of the same few descriptions. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll, type Stop } from "../../../../../lab/combined/core/stops.ts"
import { OTHER } from "../../../../../lab/combined/core/world.ts"
import { orphansOf } from "../audit/handles.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { F } from "../../../kernel/tables/layout.ts"
import { Dice } from "./dice.ts"
import { Channel } from "./file-channel.ts"
import type { Case, Findings } from "./findings.ts"
import { BUFFER } from "./program.ts"
import { FLAGS } from "./socket-steps.ts"

const SEEDS = [17, 79, 307]
const STEPS = 40
const FILES = ["/open/a", "/etc/passwd", "/etc"]
const MOST = 3
interface Batch {
  readonly tag: number
  readonly files: readonly number[]
}

class History {
  readonly channel: Channel
  readonly originals: number[]
  readonly copies = new Map<number, number>()
  readonly queue: Batch[] = []
  readonly sender: number
  readonly receiver: number

  constructor(f: Findings, h: Hand) {
    this.channel = new Channel(f, h)
    const [sender, receiver] = this.channel.pair()
    this.sender = sender
    this.receiver = receiver
    this.originals = FILES.map((path) => h.open(path))
    if (this.originals.some((fd) => fd < 0)) throw new Error("failed to open a source file")
  }

  send(dice: Dice, tag: number): void {
    const { channel, originals, copies } = this
    const sources = originals.concat(Array.from(copies.keys()))
    const files = Array.from({ length: 1 + dice.below(MOST) }, () => dice.of(sources))
    channel.program.fill(tag, 1)
    channel.f.equal("send batch", channel.sendFiles(this.sender, files), 0)
    channel.f.equal("sent one byte", channel.told, 1)
    this.queue.push({ tag, files: files.map((fd) => copies.get(fd) ?? fd) })
  }

  take(c: Channel, peek: boolean, room: number): void {
    const batch = this.queue[0]
    if (!batch) throw new Error("no batch to receive")
    const got = c.take(this.receiver, room, 1, peek ? Message.PEEK : 0)
    const expected = batch.files.slice(0, room)
    const flags = room < batch.files.length ? Message.CTRUNC : 0
    c.f.equal("control flags", c.program.view.getUint32(FLAGS, true), flags)
    c.f.equal("one data byte", c.told, 1)
    c.f.equal("queue order", c.program.bytes[BUFFER], batch.tag)
    c.f.equal("number delivered", got.length, expected.length)
    const file = (fd: number): number => c.h.world.kernel.file(c.h.task.slot, fd)
    for (const [i, fd] of got.entries()) {
      const source = expected[i]
      if (source === undefined) throw new Error("unexpected descriptor")
      c.f.equal("open description", file(fd), file(source))
      c.f.isTrue("not a new descriptor", !this.copies.has(fd) && !this.originals.includes(fd))
      this.copies.set(fd, source)
    }
    if (!peek) this.queue.shift()
  }

  step(dice: Dice, tag: number): void {
    if (this.copies.size && dice.rarely(4)) {
      const fd = dice.of(Array.from(this.copies.keys()))
      this.channel.close(fd)
      this.copies.delete(fd)
      return
    }
    if (this.queue.length === 0 || dice.rarely(3)) return this.send(dice, tag)
    this.take(this.channel, dice.rarely(3), dice.below(MOST + 1))
  }

  check(tag: number): void {
    const { f, h } = this.channel
    const holders = this.queue
      .flatMap((batch) => batch.files)
      .concat(Array.from(this.copies.values()))
    for (const fd of this.originals) {
      const expected = 1 + holders.filter((source) => source === fd).length
      f.equal(`step ${tag}, references to ${fd}`, h.row(fd, F.Refs), expected)
    }
  }
}

function replay(h: Hand, f: Findings, seed: number): History {
  const history = new History(f, h)
  const dice = new Dice(seed)
  for (let tag = 1; tag <= STEPS; tag++) {
    history.step(dice, tag)
    history.check(tag)
  }
  if (!history.queue.length) history.send(dice, STEPS + 1)
  history.channel.checkCounts(
    history.queue.reduce((n, batch) => n + batch.files.length, 0),
    0,
    // `tryAll` has opened one for another Worker, which goes on.
    orphansOf(h.world.files, OTHER),
  )
  return history
}

export const histories: Case = (f) => {
  for (const seed of SEEDS) {
    const history = replay(new Hand(false), f, seed)
    const { channel } = history
    for (const fd of history.copies.keys()) channel.close(fd)
    channel.close(history.receiver)
    channel.checkCounts(0, 0)
    for (const fd of history.originals)
      f.equal(`seed ${seed}, last holder`, channel.h.row(fd, F.Refs), 1)
  }
}

export const interruptedHistories: Case = (f) => {
  for (const [index, seed] of SEEDS.entries()) {
    let receiver: number
    const stop: Stop = {
      prepare: (h) => {
        receiver = replay(h, f, seed).receiver
      },
      // Keep the model fixed across all cuts of this one call. tryAll compares each
      // recovered table with both the prefix above and the complete call.
      call: (h) => new Channel(f, h).take(receiver, MOST, 1, index % 2 ? Message.PEEK : 0),
    }
    for (const fate of Object.values(Fate)) {
      const name = `seed ${seed}, ${fate}`
      const tried = tryAll(name, stop, false, fate)
      f.isTrue(`${name} was never interrupted`, tried.steps > 0)
      f.equal(name, tried.bad.join("\n"), "")
      f.equal("only the states before and after", tried.old + tried.done, tried.steps)
    }
  }
}
