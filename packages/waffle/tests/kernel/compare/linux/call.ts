/** One system call of a program on real Linux. */
import { constants } from "node:os"
import * as errnos from "../../../../core/control/errno.ts"
import { EXDEV } from "../look/results.ts"
import { type Answer, Ended } from "../program.ts"
import { type Caller, LEFT, type Sandbox, WAITS } from "./sandbox.ts"

/** No program has anything there. */
export const NOWHERE = 8
const PIECE_BYTES = 8

/** A case makes something that no program can make, so Linux can't answer it. */
export class NotOnLinux extends Error {}

const NAMES = new Map(Object.entries(constants.errno).map(([name, number]) => [number, name]))
const ALIASES: Readonly<Record<string, string>> = { EWOULDBLOCK: "EAGAIN", EOPNOTSUPP: "ENOTSUP" }
/** The same mistake by the number of WASI. */
export function errnoOf(number: number): number {
  const name = NAMES.get(number) ?? "?"
  const known: Readonly<Record<string, number>> = { ...errnos, EXDEV }
  const errno = known[ALIASES[name] ?? name]
  if (errno === undefined) throw new Error(`Linux says ${name}, which WASI doesn't have`)
  return errno
}
export class Failed extends Error {
  constructor(readonly errno: number) {
    super(`errno ${errno}`)
  }
}
/** The call doesn't return, or not yet. */
export class Unanswered extends Error {
  constructor(readonly answer: Answer) {
    super(String(answer))
  }
}

/** A piece of a list: where the program has it and where Linux sees it, if anything is there. */
export interface Piece {
  readonly at: number
  readonly to: number | undefined
  readonly length: number
}
/** One call: its arguments are pointers into the program's memory, and Linux gets them in the memory that it shares. */
export class Call {
  private next = 0
  constructor(
    private readonly sandbox: Pick<Sandbox, "addressOf" | "put" | "get" | "call">,
    private readonly caller: Caller,
    readonly memory: Uint8Array,
  ) {}
  private get view(): DataView {
    return new DataView(this.memory.buffer)
  }
  /** Throws for a mistake. */
  sys(number: number, ...args: readonly number[]): number {
    const answer = this.sandbox.call(this.caller, number, ...args)
    if (answer === WAITS) throw new Unanswered(Ended.WAITS)
    if (answer === LEFT) throw new Unanswered(Ended.LEFT)
    if (answer < 0) throw new Failed(errnoOf(Number(-answer)))
    return Number(answer)
  }
  holds(at: number, length: number): boolean {
    return at >>> 0 === at && at + length <= this.memory.length
  }
  /** Room that Linux sees. */
  private room(length: number): number {
    const at = this.next
    this.next = (at + length + 15) & ~7
    return at
  }
  private addressOf(at: number): number {
    return this.sandbox.addressOf(this.caller.process, at)
  }
  give(bytes: Uint8Array): number {
    const at = this.room(bytes.length)
    this.sandbox.put(this.caller.process, at, bytes)
    return this.addressOf(at)
  }
  /** Bytes of the program. */
  bytes(at: number, length: number): number {
    if (!this.holds(at, length)) return NOWHERE
    return this.give(this.memory.slice(at, at + length))
  }
  text(at: number, length: number): number {
    if (!this.holds(at, length)) return NOWHERE
    if (this.memory.subarray(at, at + length).includes(0)) throw new NotOnLinux("a zero in a text")
    const bytes = new Uint8Array(length + 1)
    bytes.set(this.memory.subarray(at, at + length))
    return this.give(bytes)
  }
  /** Linux answers with some results itself and writes them nowhere, so it can't say that their place is wrong. */
  needs(at: number, length: number): void {
    if (!this.holds(at, length))
      throw new NotOnLinux("a wrong place for what the call returns there")
  }
  /** Where the program has asked for a result. */
  write(at: number, bytes: Uint8Array): void {
    this.needs(at, bytes.length)
    this.memory.set(bytes, at)
  }
  word(at: number, value: number): void {
    this.write(at, new Uint8Array(Int32Array.of(value).buffer))
  }
  long(at: number, value: number): void {
    this.write(at, new Uint8Array(BigInt64Array.of(BigInt(value)).buffer))
  }
  /** What a call writes when it gets a place for `length` bytes. Without one it gets a wrong place, and Linux says what that is. */
  told(length: number, make: (at: number) => number, isThere = true): Uint8Array {
    const at = this.room(length)
    make(isThere ? this.addressOf(at) : NOWHERE)
    return this.at(at, length)
  }
  /** The same bytes for the program. */
  result(at: number, length: number, make: (at: number) => number): void {
    this.write(at, this.told(length, make, this.holds(at, length)))
  }
  /** The pieces of a list, as Linux has them, and how long they are. */
  pieces(list: number, count: number): { list: number; places: readonly Piece[] } {
    if (!this.holds(list, count * PIECE_BYTES)) return { list: NOWHERE, places: [] }
    const places = Array.from({ length: count }, (_, i) => {
      const at = this.view.getUint32(list + i * PIECE_BYTES, true)
      const length = this.view.getUint32(list + i * PIECE_BYTES + 4, true)
      if (!this.holds(at, length)) return { at, to: undefined, length }
      const to = this.room(length)
      this.sandbox.put(this.caller.process, to, this.memory.slice(at, at + length))
      return { at, to, length }
    })
    const words = places.flatMap(({ to, length }) => [
      BigInt(to === undefined ? NOWHERE : this.addressOf(to)),
      BigInt(length),
    ])
    return { list: this.give(new Uint8Array(BigInt64Array.from(words).buffer)), places }
  }
  /** What Linux has written into a piece. */
  at(at: number, length: number): Uint8Array {
    return this.sandbox.get(this.caller.process, at, length)
  }
}
