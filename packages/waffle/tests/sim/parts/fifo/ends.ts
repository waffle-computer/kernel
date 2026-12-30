/** One stream per live inode. A visit remembers everybody it met, including those who have closed since. */
import { Access, Errno } from "../../../../kernel/tables/layout.ts"
import type { Note, Rules } from "../../threads.ts"
import { BOTH, BYTES, N, type Visit } from "./plan.ts"
import { FifoMoment as Moment, FifoProperty as Property } from "./properties.ts"

interface Stream {
  readonly pipe: number
  /** The first byte of each pair, in order. */
  readonly pairs: number[]
}

interface End {
  readonly inode: number
  readonly stream: Stream
  readonly visit: Visit
  met: boolean
}
interface Transfer {
  readonly writes: boolean
  readonly first: number
  /** What the call could have answered while it had the lock. */
  readonly answers: Set<number>
  moved?: number
}

export class Ends {
  private readonly held = new Map<number, End>()
  private readonly transfers = new Map<number, Transfer>()

  constructor(private readonly rules: Rules) {}

  of(actor: number): End | undefined {
    return this.held.get(actor)
  }
  has(inode: number, access: Access): boolean {
    for (const end of this.held.values())
      if (inode === end.inode && end.visit.access & access) return true
    return false
  }
  hasOther(end: End): boolean {
    const other = end.visit.access === Access.Read ? Access.Write : Access.Read
    return this.has(end.inode, other)
  }

  /** Linux fifo(7) allows O_RDWR to meet itself. Linux fs/pipe.c waits for a visit, even a brief one. */
  hold({ a: actor, b: inode, d: pipe, step }: Note, named: number, visit: Visit): void {
    const previous = this.held.get(actor)
    const expected = previous?.inode ?? named
    this.rules.always(
      Property.NAME,
      inode === expected && inode !== 0 && (!previous || previous.stream.pipe === pipe),
      "an open followed the wrong name or changed pipes",
      `actor ${actor} has inode ${inode}, expected ${expected} at step ${step}`,
    )
    if (previous) return
    if (visit.nonblock && visit.access === Access.Write)
      this.rules.always(
        Property.TRY,
        this.has(inode, Access.Read),
        "a nonblocking writer got in without a reader",
        `actor ${actor} at step ${step}`,
      )
    let stream: Stream = { pipe, pairs: [] }
    const end = { inode, visit, met: visit.access === BOTH }
    for (const other of this.held.values()) {
      const same = other.inode === inode
      this.rules.always(
        Property.NAME,
        same === (other.stream.pipe === pipe),
        "different FIFOs share a pipe or one FIFO has two pipes",
        `actor ${actor} at step ${step}`,
      )
      if (!same) continue
      stream = other.stream
      if ((visit.access | other.visit.access) === BOTH) end.met = other.met = true
    }
    this.held.set(actor, { ...end, stream })
  }
  free(actor: number): void {
    this.held.delete(actor)
  }

  begin({ actor, kind, a }: Note): void {
    this.transfers.set(actor, { writes: kind === N.WRITES, first: a, answers: new Set() })
  }

  /** Linux pipe(7). An empty pipe gives EOF only without a writer. With SIGPIPE ignored a writer gets EPIPE. */
  looked(actor: number): void {
    const call = this.transfers.get(actor)
    const end = this.held.get(actor)
    if (!call || !end || call.moved !== undefined) return
    if (call.writes) {
      if (!this.has(end.inode, Access.Read)) call.answers.add(-Errno.PIPE)
      return
    }
    if (end.stream.pairs.length) return
    if (!this.has(end.inode, Access.Write)) call.answers.add(0)
    else if (end.visit.nonblock) call.answers.add(-Errno.AGAIN)
  }

  move({ actor, a: pipe, b: bytes, step }: Note, writes: boolean): void {
    const end = this.held.get(actor)
    const call = this.transfers.get(actor)
    const property = writes ? Property.WRITE : Property.READ
    const right =
      call && end && call.writes === writes && bytes === BYTES && end.stream.pipe === pipe
    this.rules.always(
      property,
      Boolean(right),
      "a transfer missed its pipe",
      `actor ${actor} at step ${step}`,
    )
    if (!call || !end) return
    const { pairs } = end.stream
    if (writes) {
      this.rules.always(
        Property.WRITE,
        this.has(end.inode, Access.Read),
        "a write went in without a reader",
        `actor ${actor} at step ${step}`,
      )
      pairs.push(call.first)
      call.moved = call.first
      return
    }
    const first = pairs.shift()
    this.rules.always(
      Property.READ,
      first !== undefined,
      "a read took bytes nobody wrote",
      `actor ${actor} at step ${step}`,
    )
    call.moved = first!
  }

  answer({ actor, a: answer, b, d, step }: Note): void {
    const { writes, moved, answers } = this.transfers.get(actor)!
    this.transfers.delete(actor)
    const right =
      moved === undefined
        ? answers.has(answer)
        : answer === BYTES && (writes || (b === moved && d === moved + 1))
    const property = writes ? Property.WRITE : Property.READ
    this.rules.always(
      property,
      right,
      "a call gave the wrong answer at a FIFO",
      `actor ${actor} got ${answer} (${b}, ${d}) at step ${step}, first byte ${moved}, other answers ${Array.from(answers)}`,
    )
    if (answer === -Errno.PIPE) this.rules.sometimes(Moment.BROKEN)
    if (!writes && answer === 0) this.rules.sometimes(Moment.EOF)
    if (!writes && answer === BYTES) this.rules.sometimes(Moment.DATA)
  }
}
