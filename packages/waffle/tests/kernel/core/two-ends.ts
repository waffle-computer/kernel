/** A pipe or a connection and who is at its two ends, for the tests of long reads and writes. */
import { comparisonKernel, setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { coreOf as pageCore } from "./page-world.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { KernelRows } from "../core.ts"
import { P } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { newWorker, OTHER, type World } from "../world.ts"
import type { Findings } from "./findings.ts"
import { BUFFER, OUT, type Piece, Program } from "./program.ts"
import { childOf } from "./relatives.ts"
import { socketsOf } from "./sockets.ts"

/** The memory of a program, in pages of 64 KiB. */
export const MEMORY = 4
/** More than one step moves over the stage, and more than a pipe holds. */
export const [LONG, MUCH] = [40_000, 3 * 65536 - BUFFER]
export const UNTOUCHED = 0xee

/** The bytes of a stream from this place on. None of them is 0 or `UNTOUCHED`. */
export const stream = (from: number, bytes: number): Uint8Array =>
  Uint8Array.from(
    { length: bytes },
    (_, index) => 1 + (((from + index) * 7 + ((from + index) >> 8)) % 200),
  )
/** Whoever makes a call is lost here. */
export class Lost extends Error {}
/** Whether somebody is lost in this. */
export function isLostIn(work: () => void): boolean {
  try {
    work()
  } catch (error) {
    if (error instanceof Lost) return true
    throw error
  }
  return false
}

/** Does `work`, and `onCopy` each time when a read has bytes in its program that are still in their pipe. Answers how often. */
export function whileLifting(
  work: () => void,
  onCopy: (copies: number) => void = () => {},
): number {
  const { lift } = RustCore.prototype
  let copies = 0
  RustCore.prototype.lift = function (this: RustCore, ...bytes: Parameters<typeof lift>) {
    lift.apply(this, bytes)
    onCopy(++copies)
  }
  try {
    work()
  } finally {
    RustCore.prototype.lift = lift
  }
  return copies
}
/** The same when a write has bytes in a block that no pipe has yet. */
export function whileLowering(
  work: () => void,
  onCopy: (copies: number) => void = () => {},
): number {
  const { lower } = RustCore.prototype
  let copies = 0
  RustCore.prototype.lower = function (this: RustCore, ...bytes: Parameters<typeof lower>) {
    lower.apply(this, bytes)
    onCopy(++copies)
  }
  try {
    work()
  } finally {
    RustCore.prototype.lower = lower
  }
  return copies
}

/** A read that is lost while it copies. */
export function isLostReading(program: Program, from: number): boolean {
  program.list([BUFFER, MUCH])
  const loses = (): void => {
    throw new Lost()
  }
  return isLostIn(() => whileLifting(() => program.read(from), loses))
}

export const Kind = { PIPE: "a pipe", SOCKET: "a socket" } as const
export type Kind = (typeof Kind)[keyof typeof Kind]
export const KINDS = Object.values(Kind)

/** The two ends of a pipe or of a connection. */
export type Ends = readonly [from: number, to: number]
export function newEnds(program: Program, kind: Kind): Ends {
  const errno =
    kind === Kind.PIPE
      ? program.pipe()
      : program.net("socketpair", Domain.UNIX, SocketType.STREAM, 0, OUT)
  if (errno !== 0) throw new Error(`no ends of ${kind}: ${errno}`)
  return [program.view.getInt32(OUT, true), program.view.getInt32(OUT + 4, true)]
}
/** It has begun a program of its own, so it isn't in the memory of its parent. */
const hasBegun = (h: Hand, { slot }: Task): void =>
  setProcessWord(h.world.kernel, slot, P.Executed, 1)
/** A system whose tables count the ends of connections too. */
export function newHand(): Hand {
  const h = new Hand(false)
  if (!h.world.kernel.core) socketsOf(comparisonKernel(h.world.kernel))
  hasBegun(h, h.task)
  return h
}
/** The Worker with the number `OTHER`, for the first time or again. */
export const newOther = ({ world: { kernel, at, tasks } }: Hand): World =>
  newWorker(kernel.memory, at, OTHER, tasks)
/** The child of the first program, in a Worker and a memory of its own. */
export function newChild(h: Hand, there = newOther(h)): Program {
  const { world } = h
  const child = new Program(h.with(there), MEMORY)
  h.with(world)
  child.by = childOf(h, h.task, OTHER)
  hasBegun(h, child.by)
  return child
}
/** The pipe whose bytes are from `tail` to `head` in its stream. */
export function pipeAt({ world: { words, at } }: Hand, tail: number, head: number): number {
  const { I, PIPE_BASE } = KernelRows
  for (let pipe = 0; pipe < at.pipes; pipe++) {
    const row = PIPE_BASE + pipe * I.WORDS
    if (words[row + I.Tail] === tail && words[row + I.Head] === head) return pipe
  }
  throw new Error(`no pipe has the bytes from ${tail} to ${head}`)
}
/** A program that reads, and its child in another Worker, which writes and may read too. */
export class Pair {
  readonly h = newHand()
  readonly one: Program
  readonly two: Program
  readonly from: number
  readonly to: number
  /** The Worker of the child. */
  readonly there: World
  /** So many bytes went in and came out so far. */
  sent = 0
  came = 0
  constructor(
    readonly f: Findings,
    readonly kind: Kind,
  ) {
    const { h } = this
    this.one = new Program(h, MEMORY)
    ;[this.from, this.to] = newEnds(this.one, kind)
    this.there = newOther(h)
    this.two = newChild(h, this.there)
  }
  /** The child writes the next bytes of the stream, and they find room. */
  sends(bytes: number): void {
    const { two, f, kind } = this
    two.bytes.set(stream(this.sent, bytes), BUFFER)
    two.list([BUFFER, bytes])
    f.equal(`${kind}: a write of ${bytes}`, two.write(this.to), 0)
    f.equal(`${kind}: a write of ${bytes}, the count`, two.moved, bytes)
    this.sent += bytes
  }
  /** The next so many bytes of the stream are in these pieces, and nobody has touched what is behind them. */
  holds(what: string, program: Program, bytes: number, pieces: readonly Piece[]): void {
    const { f, kind } = this
    const got = Buffer.concat(pieces.map(([at, length]) => program.bytes.subarray(at, at + length)))
    const isRight = Buffer.compare(got.subarray(0, bytes), stream(this.came, bytes)) === 0
    f.isTrue(`${kind}, ${what}: the bytes are those from ${this.came} on`, isRight)
    const strange = got.subarray(bytes).find((byte) => byte !== UNTOUCHED && byte !== 0)
    f.equal(`${kind}, ${what}: a byte of others behind them`, strange, undefined)
    this.came += bytes
  }
  /** `program` reads up to `most` bytes in one piece, and gets exactly `bytes`. */
  reads(what: string, bytes: number, most = MUCH, program = this.one): void {
    const { f, kind } = this
    program.fill(UNTOUCHED, most)
    program.list([BUFFER, most])
    f.equal(`${kind}, ${what}: the answer`, program.read(this.from), 0)
    f.equal(`${kind}, ${what}: the count`, program.moved, bytes)
    this.holds(what, program, program.moved ?? 0, [[BUFFER, most]])
  }
  /** A host read uses the other Worker's own stage during the guest copy. */
  readFromHost(bytes: number): void {
    const { f, kind, there, two } = this
    const reader = new PipesInRust(pageCore(there), two.by!.slot)
    const got = reader.read(this.from, bytes)
    if (!(got instanceof Uint8Array)) throw new Error(`no bytes for the host: ${got}`)
    f.equal(`${kind}: bytes read by the host`, got.length, bytes)
    f.equal(`${kind}: the stream at ${this.came}`, Buffer.compare(got, stream(this.came, bytes)), 0)
    this.came += bytes
  }
  /** It hears where the bytes are, and is lost while it copies them. */
  looks(program: Program): void {
    this.f.isTrue(`${this.kind}: it is lost`, isLostReading(program, this.from))
  }
  /** Nothing is left to read. */
  isEmpty(what: string): void {
    this.one.list([BUFFER, 1])
    this.f.equal(`${this.kind}, ${what}: a read of nothing`, this.one.read(this.from), undefined)
    this.f.isWhole(this.h)
  }
}
