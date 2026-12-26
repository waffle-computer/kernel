/**
 * Steps for code in WebAssembly. Its module was changed after it was built: before each access to shared memory it calls one of
 * the functions here, and for waits and wakes it calls them instead. `crates/kernel/pauses` makes such modules.
 *
 * What it can't do: nobody else runs in the middle of `memory.copy` or `memory.fill`, and an actor that ends there has done all of
 * it or nothing.
 */
import { C } from "./control.ts"
import { Op, type Realm } from "./realm.ts"
import type { WasmAlone } from "./subject.ts"

/** An instruction that touches the memory, as the list beside a module has it. A call from the module names it by its place there. */
export interface Site {
  readonly kind: "load" | "store" | "atomic" | "bulk"
  /** The name of the instruction, such as `I32AtomicRmw8AddU`. */
  readonly op: string
}
export interface WasmCode {
  readonly module: WebAssembly.Module
  /** For each site what it does, see `accessOf`. */
  readonly accesses: Uint16Array
  /** The same code as it was built, whose accesses are no steps. It is for whoever has the memory alone. */
  readonly plain: WebAssembly.Module
}
/** The first memory under test is one of WebAssembly then, with so many bytes. */
export interface WasmParts {
  readonly bytes: number
  readonly codes: Readonly<Record<string, WasmCode>>
  /** What else the program has to know about this build. */
  readonly numbers: Readonly<Record<string, number>>
  /** The same for the same modules, wherever they were built. */
  readonly fingerprint: string
}

/** Beside the numbers of `Op`: it keeps the order of others and touches nothing. */
const FENCE = 15
const OP_BITS = 4
const BITS_IN_BYTE = 8
const TYPE_BYTES: Readonly<Record<string, number>> = { I32: 4, F32: 4, I64: 8, F64: 8, V128: 16 }

function opOf({ kind, op }: Site): number {
  if (kind === "load") return Op.READ
  if (kind === "store") return Op.WRITE
  if (kind === "bulk") return Op.WRITE_MANY
  if (op === "AtomicFence") return FENCE
  if (op.includes("AtomicLoad")) return Op.LOAD
  if (op.includes("AtomicStore")) return Op.STORE
  if (op.includes("AtomicRmw")) return Op.CHANGE
  // These don't come to `pause`.
  if (op.includes("AtomicNotify")) return Op.NOTIFY
  if (op.includes("AtomicWait")) return Op.WAIT
  throw new Error(`the simulator doesn't know the instruction ${op}`)
}
/** How many bytes it touches at the most. A number behind the name of the access says that it is fewer than its type has. */
function bytesOf({ op }: Site): number {
  const [type = ""] = /^[A-Z]\d+/.exec(op) ?? []
  const [, bits, lanes = 1] = /(?:Load|Store|Rmw)(\d+)(?:x(\d+))?/.exec(op) ?? []
  if (bits === undefined) return TYPE_BYTES[type] ?? 0
  return (Number(bits) * Number(lanes)) / BITS_IN_BYTE
}
/** In one number: what it does, and how many bytes it touches. */
const accessOf = (site: Site): number => opOf(site) | (bytesOf(site) << OP_BITS)
export const accessesOf = (sites: readonly Site[]): Uint16Array => Uint16Array.from(sites, accessOf)

/** An access of 16 bytes that isn't aligned touches so many words. */
const MOST_WORDS = 5
const isAtomic = (op: number): boolean => op === Op.LOAD || op === Op.STORE || op === Op.CHANGE
const wordAt = (address: number): number => address >>> 2

/** What an access left is only seen after it, so whatever comes next asks for that first. */
class Steps {
  private op = Op.READ
  private at = 0
  private count = 0
  /** What the words said before. */
  private old: Int32Array = new Int32Array(0)
  private readonly few = new Int32Array(MOST_WORDS)
  constructor(
    private readonly realm: Realm,
    /** The number of the memory, from 1. */
    private readonly id: number,
    private readonly words: Int32Array,
    private readonly accesses: Uint16Array,
  ) {}
  /** The words from byte `from` up to byte `to` are about to be touched. */
  private expect(op: Op, from: number, to: number): void {
    const { few, words, realm } = this
    const at = wordAt(from)
    const count = Math.max(wordAt(to - 1) - at + 1, 1)
    this.op = op
    this.at = at
    this.count = count
    this.old = count > few.length ? words.slice(at, at + count) : few
    if (count <= few.length) for (let i = 0; i < count; i++) few[i] = words[at + i]!
    realm.baton.pending = this.settle
  }
  private readonly settle = (): void => {
    const { realm, id, op, at, count, old, words } = this
    for (let i = 0; i < count; i++) {
      const now = words[at + i]!
      if (isAtomic(op)) realm.changed(id, at + i, old[i]!, now)
      else realm.stored(id, at + i, old[i]!, now)
    }
    realm.saw(op, id, at, this.valueSeen())
    if (op === Op.LOAD) realm.loaded(id, at, words[at]!)
  }
  /** As `views.ts` has it: the old value for a swap, and for many words how many they are. */
  private valueSeen(): number {
    const { op, count, old, words, at } = this
    if (op === Op.WRITE_MANY || op === Op.READ_MANY) return count
    return op === Op.CHANGE ? old[0]! : words[at]!
  }
  readonly pause = (site: number, address: number): void => {
    const { realm, id, accesses } = this
    const access = accesses[site]!
    const op = access & ((1 << OP_BITS) - 1)
    if (op === FENCE) return realm.baton.step(C.ATOMIC_ODDS)
    const from = address >>> 0
    if (!isAtomic(op) && realm.isQuiet(id, wordAt(from))) return
    if (isAtomic(op)) realm.baton.step(C.ATOMIC_ODDS, op !== Op.LOAD)
    else realm.baton.step(C.PLAIN_ODDS)
    this.expect(op, from, from + (access >>> OP_BITS))
  }
  /** One step, whatever it is long. */
  readonly copy = (_site: number, to: number, from: number, bytes: number): void => {
    const { realm, id } = this
    const [target, source, count] = [to >>> 0, from >>> 0, bytes >>> 0]
    if (count === 0) return
    const isWatched = !realm.isQuiet(id, wordAt(target))
    if (!isWatched && realm.isQuiet(id, wordAt(source))) return
    realm.baton.step(C.PLAIN_ODDS)
    if (isWatched) this.expect(Op.WRITE_MANY, target, target + count)
    else this.expect(Op.READ_MANY, source, source + count)
  }
  readonly fill = (_site: number, to: number, _value: number, bytes: number): void => {
    const { realm, id } = this
    const [target, count] = [to >>> 0, bytes >>> 0]
    if (count === 0 || realm.isQuiet(id, wordAt(target))) return
    realm.baton.step(C.PLAIN_ODDS)
    this.expect(Op.WRITE_MANY, target, target + count)
  }
  /** Instead of the instruction. A count below 0 is all of them. */
  readonly notify = (_site: number, address: number, count: number): number =>
    this.realm.wake(this.id, wordAt(address), count < 0 ? Infinity : count)
  /** The code under test leaves waiting to JavaScript, where the scheduler knows of it. */
  readonly wait = (): never => {
    const error = new Error("a module waits by itself, which the simulator doesn't know")
    this.realm.fail(error)
    throw error
  }
}
/** What the module imports as `sim`. */
export type StepImports = Readonly<Record<string, WebAssembly.ImportValue>>
export function stepsFor(
  realm: Realm,
  id: number,
  memory: WebAssembly.Memory,
  { accesses }: WasmCode,
): StepImports {
  const steps = new Steps(realm, id, new Int32Array(memory.buffer), accesses)
  const { pause, copy, fill, notify, wait } = steps
  return { pause, copy, fill, notify, wait, wait64: wait } as unknown as StepImports
}
const PAGE_BYTES = 65_536
export function aloneOf({ bytes, codes }: WasmParts): WasmAlone {
  const pages = Math.ceil(bytes / PAGE_BYTES)
  return {
    memory: new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }),
    modules: Object.fromEntries(Object.entries(codes).map(([name, { plain }]) => [name, plain])),
  }
}
