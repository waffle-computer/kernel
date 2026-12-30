/**
 * Programs that lock one file or open one FIFO: what each of them must have, going by the answers that it got, beside what the
 * tables say. An answer that a call may not give then shows here, and so does a program that waits for nobody.
 */
import { Access, ENXIO } from "../../../kernel/abi/wire.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { LockErrno, LockKind, LockMode } from "../../../kernel/tables/file-locks.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { Errno, F, FILE_ACCESS, NONE, P, ProcState } from "../../../kernel/tables/layout.ts"
import { ModuleRows } from "../core.ts"
import type { World } from "../world.ts"
import { Rights } from "./programs.ts"

const { Lock, LOCK_BASE, MAX_LOCKS } = ModuleRows
/** Of the locked file. The last byte stands for all that come after it too. */
const BYTES = 16
const HIGH_WORD = 2 ** 32
type Kernel = World["kernel"]
type Bytes = (LockMode | undefined)[]

export interface LockAsk {
  readonly kind: LockKind
  readonly mode: LockMode
  readonly start: number
  /** 0 for all that comes. */
  readonly length: number
  readonly waits: boolean
}
export interface OpenAsk {
  readonly rights: Rights
  readonly waits: boolean
}
export type Ask = LockAsk | OpenAsk
const isOpen = (ask: Ask | undefined): ask is OpenAsk => ask !== undefined && "rights" in ask

/** What a program has. */
interface Has {
  readonly locks: Readonly<Record<LockKind, Bytes>>
  /** What it asks for, from the beginning of a call until its answer. When a call runs inside another one, the inner one's. */
  asks: Ask | undefined
  /** Its call runs, or its end does, so it may have something else by now than its last answers say. */
  isCalling: boolean
  /** Its only descriptor. */
  descriptor: number | undefined
  /** What it has the FIFO open for. */
  rights: Rights | undefined
  /** Somebody else has had the other end of the FIFO since it began to open its own. */
  hasMet: boolean
  hasLeft: boolean
}
const copyOf = (has: Has): Has => ({
  ...has,
  locks: {
    [LockKind.FLOCK]: has.locks[LockKind.FLOCK].slice(),
    [LockKind.PROCESS]: has.locks[LockKind.PROCESS].slice(),
    [LockKind.FILE]: has.locks[LockKind.FILE].slice(),
  },
})
const nothing = (): Bytes => Array.from({ length: BYTES }, () => undefined)

export class Holder {
  has: Has = {
    locks: {
      [LockKind.FLOCK]: nothing(),
      [LockKind.PROCESS]: nothing(),
      [LockKind.FILE]: nothing(),
    },
    asks: undefined,
    isCalling: false,
    descriptor: undefined,
    rights: undefined,
    hasMet: false,
    hasLeft: false,
  }
  constructor(
    readonly name: string,
    readonly kernel: Kernel,
    readonly task: Task,
  ) {}

  /** Gives back what it has now, as often as that is called. Its last question is still the same one then. */
  keep(): () => void {
    const kept = copyOf(this.has)
    return () => void (this.has = copyOf(kept))
  }
  asks(ask: Ask): void {
    this.has.asks = ask
    if (isOpen(ask)) this.has.hasMet = false
  }
  /** As on Linux, `flock` gives up another lock that it has before it waits, and whatever comes of it. */
  waits(ask = this.has.asks): void {
    if (ask === undefined || isOpen(ask) || ask.kind !== LockKind.FLOCK) return
    const bytes = this.has.locks[LockKind.FLOCK]
    if (bytes[0] !== ask.mode) bytes.fill(undefined)
  }
  gets(ask: Ask, answer: number, descriptor: number | undefined): void {
    this.waits(ask)
    if (this.has.asks === ask) this.has.asks = undefined
    if (answer !== 0) return
    if (isOpen(ask)) {
      this.has.descriptor = descriptor
      this.has.rights = ask.rights
      return
    }
    const mode = ask.mode === LockMode.NONE ? undefined : ask.mode
    const bytes = this.has.locks[ask.kind]
    for (const byte of bytes.keys()) if (isMeant(ask, byte)) bytes[byte] = mode
  }
  /** With its only descriptor of the file go all of its locks there. */
  closes(): void {
    for (const bytes of Object.values(this.has.locks)) bytes.fill(undefined)
    this.has.descriptor = this.has.rights = undefined
  }
  ends(): void {
    this.closes()
    this.has.asks = undefined
    this.has.hasLeft = true
  }
}

// Locks

const isMeant = ({ start, length }: LockAsk, byte: number): boolean =>
  byte >= start && (length === 0 || byte < start + length)
/** `flock` knows only its own kind, and the other two know each other. */
const knows = (one: LockKind, other: LockKind): boolean =>
  (one === LockKind.FLOCK) === (other === LockKind.FLOCK)
function excludes(one: LockMode | undefined, other: LockMode): boolean {
  if (one === undefined || one === LockMode.NONE || other === LockMode.NONE) return false
  return one === LockMode.WRITE || other === LockMode.WRITE
}
const kindsOf = ({ has }: Holder): (readonly [LockKind, Bytes])[] =>
  Object.entries(has.locks).map(([kind, bytes]) => [Number(kind), bytes])

function isInTheWay(other: Holder, ask: LockAsk): boolean {
  return kindsOf(other).some(
    ([kind, bytes]) =>
      knows(kind, ask.kind) &&
      bytes.some((mode, byte) => isMeant(ask, byte) && excludes(mode, ask.mode)),
  )
}
/** It is about to get a lock that is in the way, or has it already. */
function mayGetInTheWay({ has: { asks, isCalling } }: Holder, ask: LockAsk): boolean {
  if (!isCalling || asks === undefined || isOpen(asks) || !knows(asks.kind, ask.kind)) return false
  const wanted = asks
  return (
    excludes(wanted.mode, ask.mode) &&
    nothing().some((_, byte) => isMeant(wanted, byte) && isMeant(ask, byte))
  )
}
const inTheWayOf = (holder: Holder, ask: LockAsk, all: readonly Holder[]): readonly Holder[] =>
  all.filter((other) => other !== holder && isInTheWay(other, ask))
const mayKeepOut = (holder: Holder, ask: LockAsk, all: readonly Holder[]): readonly Holder[] =>
  all.filter((other) => other !== holder && (isInTheWay(other, ask) || mayGetInTheWay(other, ask)))

/** Whether `from` would wait for `goal`, straight or through others that wait. */
function waitsFor(
  from: Holder,
  ask: LockAsk,
  goal: Holder,
  all: readonly Holder[],
  seen = new Set<Holder>(),
): boolean {
  return mayKeepOut(from, ask, all).some((next) => {
    if (next === goal) return true
    const { asks } = next.has
    if (seen.has(next) || asks === undefined || isOpen(asks) || !asks.waits) return false
    seen.add(next)
    return waitsFor(next, asks, goal, all, seen)
  })
}

function mayLock(holder: Holder, ask: LockAsk, answer: number, all: readonly Holder[]): boolean {
  if (answer === 0) return inTheWayOf(holder, ask, all).every(({ has }) => has.isCalling)
  if (answer === LockErrno.AGAIN) return !ask.waits && mayKeepOut(holder, ask, all).length > 0
  if (answer === LockErrno.DEADLK) return ask.waits && waitsFor(holder, ask, holder, all)
  return false
}

// FIFOs

const ACCESS: Readonly<Record<Rights.READ | Rights.WRITE | Rights.BOTH, number>> = {
  [Rights.READ]: Access.READ,
  [Rights.WRITE]: Access.WRITE,
  [Rights.BOTH]: Access.READ | Access.WRITE,
}
const accessOf = (rights: Rights | undefined): number => ACCESS[rights as keyof typeof ACCESS]
const accessTo = (kernel: Kernel, file: number): number =>
  (kernel.fileWord(file, F.Flags) >> FILE_ACCESS) & (Access.READ | Access.WRITE)
const isFifo = (kernel: Kernel, file: number): boolean =>
  file !== NONE && kernel.fileWord(file, F.Kind) === Number(Kind.FIFO)
/** The file that a call keeps while it isn't over. */
const keptBy = ({ kernel, task }: Holder): number => kernel.proc(task.slot, P.Uses) - 1

/** Those of a FIFO. */
function descriptorsOf({ kernel, task }: Holder): readonly number[] {
  const found: number[] = []
  for (let fd = 0; fd < kernel.fdHigh(task.slot); fd++)
    if (isFifo(kernel, kernel.file(task.slot, fd))) found.push(fd)
  return found
}
/** The ends of the FIFO that the tables say it has, by a descriptor or because its `open` waits. */
function endsOf(holder: Holder): number {
  const { has, kernel, task } = holder
  if (has.hasLeft) return 0
  const kept = keptBy(holder)
  let ends = isFifo(kernel, kept) ? accessTo(kernel, kept) : 0
  for (const fd of descriptorsOf(holder)) ends |= accessTo(kernel, kernel.file(task.slot, fd))
  return ends
}
/** Whoever has an end of the FIFO now has met everybody who has the other one. Call it before anything changes. */
export function noteMeetings(all: readonly Holder[]): void {
  const ends = all.map(endsOf)
  const isThere = (access: Access, but: number): boolean =>
    ends.some((others, i) => i !== but && (others & access) !== 0)
  for (const [i, own] of ends.entries()) {
    const meetsWriter = (own & Access.READ) !== 0 && isThere(Access.WRITE, i)
    const meetsReader = (own & Access.WRITE) !== 0 && isThere(Access.READ, i)
    if (meetsWriter || meetsReader) all[i]!.has.hasMet = true
  }
}
function mayOpen(holder: Holder, ask: OpenAsk, answer: number, all: readonly Holder[]): boolean {
  const isRead = all.some((other) => other !== holder && (endsOf(other) & Access.READ) !== 0)
  if (answer === ENXIO) return !ask.waits && ask.rights === Rights.WRITE && !isRead
  if (answer !== 0) return false
  if (ask.rights === Rights.BOTH) return true
  if (ask.waits) return holder.has.hasMet
  return ask.rights === Rights.READ || isRead
}

// Both

/** Whether the call may end with this. `hasHandled` when a handler ran since it began. */
export function mayAnswer(
  holder: Holder,
  ask: Ask,
  answer: number,
  all: readonly Holder[],
  hasHandled: boolean,
): boolean {
  if (answer === Errno.INTR) return ask.waits && hasHandled
  return isOpen(ask) ? mayOpen(holder, ask, answer, all) : mayLock(holder, ask, answer, all)
}

const LETTERS: Readonly<Record<LockMode, string>> = {
  [LockMode.READ]: "r",
  [LockMode.WRITE]: "w",
  [LockMode.NONE]: "?",
}
const textOf = (bytes: Bytes): string =>
  bytes.map((mode) => (mode === undefined ? "-" : (LETTERS[mode] ?? "?"))).join("")
const NOTHING = textOf(nothing())
const keyOf = (kind: LockKind, owner: number): string => `${LockKind[kind]} of ${owner}`

/** The locks in the table, for each kind and owner. */
function locksIn({ words }: Kernel): Map<string, Bytes> {
  const found = new Map<string, Bytes>()
  const long = (at: number): number => (words[at]! >>> 0) + (words[at + 1]! >>> 0) * HIGH_WORD
  for (let row = LOCK_BASE; row < LOCK_BASE + MAX_LOCKS * Lock.WORDS; row += Lock.WORDS) {
    const kind = words[row + Lock.Kind]!
    if (kind === 0) continue
    const key = keyOf(kind, words[row + Lock.Owner]!)
    const bytes = found.get(key) ?? nothing()
    found.set(key, bytes)
    const [start, end] = [long(row + Lock.Start), long(row + Lock.End)]
    bytes.fill(words[row + Lock.Mode], start, end + 1)
  }
  return found
}
function wrongLocks(all: readonly Holder[]): readonly string[] {
  const wrong: string[] = []
  const found = locksIn(all[0]!.kernel)
  for (const holder of all)
    for (const [kind, bytes] of kindsOf(holder)) {
      const { kernel, name, task } = holder
      const owner = kind === LockKind.PROCESS ? task.pid : kernel.file(task.slot, 0)
      const key = keyOf(kind, owner)
      const got = textOf(found.get(key) ?? nothing())
      if (got !== textOf(bytes)) wrong.push(`${name} has ${got} of ${textOf(bytes)}`)
      found.delete(key)
    }
  for (const [key, bytes] of found)
    if (textOf(bytes) !== NOTHING) wrong.push(`a lock ${textOf(bytes)}, ${key}`)
  return wrong
}
/** Its row in the table: the file that a call keeps, and the descriptors. */
function wrongFiles(holder: Holder): string | undefined {
  const { has, kernel, name, task } = holder
  const kept = keptBy(holder)
  const fds = descriptorsOf(holder)
  if (isOpen(has.asks)) {
    const keepsEnd = isFifo(kernel, kept) && accessTo(kernel, kept) === accessOf(has.asks.rights)
    if (!keepsEnd) return `${name} waits, and its thread keeps no such end of the FIFO`
    return fds.length > 0 ? `${name} waits, and has the descriptor ${fds[0]}` : undefined
  }
  if (has.asks === undefined && kept !== NONE)
    return `the call of ${name} is over, and keeps a file`
  if (has.rights === undefined)
    return fds.length > 0 ? `${name} has a FIFO at ${fds.join()}` : undefined
  if (fds.join() !== String(has.descriptor))
    return `${name} has a FIFO at ${fds.join() || "no place"} instead of ${has.descriptor}`
  const access = accessTo(kernel, kernel.file(task.slot, has.descriptor!))
  return access === accessOf(has.rights) ? undefined : `${name} has the FIFO for ${access}`
}
function waitsForNobody(holder: Holder, all: readonly Holder[]): boolean {
  const { asks, hasMet } = holder.has
  if (asks === undefined) return false
  return isOpen(asks) ? hasMet : inTheWayOf(holder, asks, all).length === 0
}
/** What is wrong when no call runs and nobody goes on any more. */
export function wrongAtRest(all: readonly Holder[]): readonly string[] {
  const wrong = Array.from(wrongLocks(all))
  for (const holder of all) {
    const { has, kernel, name, task } = holder
    if (has.hasLeft) {
      if (kernel.proc(task.slot, P.State) === Number(ProcState.Running))
        wrong.push(`${name} has ended, and runs`)
      continue
    }
    const files = wrongFiles(holder)
    if (files) wrong.push(files)
    if (waitsForNobody(holder, all)) wrong.push(`${name} waits for nobody`)
  }
  return wrong
}
