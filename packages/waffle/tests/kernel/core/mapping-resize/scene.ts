/** A file with parts that are mapped, in a volume with a limit, and what can be seen of it from outside. */
import { strict as assert } from "node:assert"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Open, Whence } from "../../../../kernel/abi/wire.ts"
import { Memfd } from "../../../../kernel/tables/regions.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { Head, PAGE } from "../../../../kernel/tables/store.ts"
import { OTHER, type World } from "../../world.ts"
import type { Findings } from "../findings.ts"
import { close, open, truncate } from "../programs.ts"
import { type Home, Host, Mapped, PART } from "./host.ts"

export const PATH = "/open/mapped"
const PLAIN = "/open/plain"
export const PAGES_OF_PART = PART / PAGE
/** Of the tables, for a file with more pages than one change can free. */
export const MANY_PAGES = 1024
/** What the file has at first, and what somebody stores or leaves behind its end. */
export const [OLD, STALE, NEW] = [0x55, 0x77, 0x33] as const
export const filled = (length: number, value: number): Uint8Array =>
  new Uint8Array(length).fill(value)

interface Setup {
  /** Bytes that the file has, all of them `OLD`. */
  readonly bytes?: number
  /** Its length, when that is more than those. */
  readonly size?: number
  /** Where a writable part begins. */
  readonly parts?: readonly number[]
  readonly limit?: number
  readonly world?: World
  readonly isSealable?: boolean
  readonly path?: string
  /** Another file of the same program is mapped below this place. */
  readonly place?: number
  /** Runs before the file is made. */
  readonly before?: (h: Hand) => void
}

/** Somebody has stored behind the end, or a Worker has died before it cleared that. */
export function leaveBehindEnd({ homes }: Scene, end: number): void {
  for (const { bytes, from } of homes) bytes.fill(STALE, Math.min(Math.max(end - from, 0), PART))
}

function memfd(world: World): number {
  const { calls, caller } = Host.of(world, new Map())
  return calls.memfd_create(caller, 0, Memfd.ALLOW_SEALING)
}

export class Scene {
  readonly h: Hand
  readonly fd: number
  readonly mapped: Mapped
  readonly host: Host
  readonly homes: Home[]
  readonly path: string
  constructor(
    readonly f: Findings,
    setup: Setup = {},
  ) {
    const { bytes = 0, size = bytes, parts = [0, PART], limit, world, isSealable, before } = setup
    this.path = setup.path ?? PATH
    const h = new Hand(false)
    this.h = world ? h.with(world) : h
    if (limit !== undefined) this.h.world.root.mount("/open", limit, 0o777)
    before?.(this.h)
    this.fd = isSealable ? memfd(this.h.world) : open(this.h, this.path, Open.CREAT)
    assert.ok(this.fd >= 0, `open: ${this.fd}`)
    this.mapped = new Mapped(this.h.world, this.fd, setup.place)
    this.host = this.mapped.host
    this.host.writeAll(this.fd, 0, filled(bytes, OLD))
    f.equal("first length", this.host.resize(this.fd, size), 0)
    this.homes = parts.map((from) => this.mapped.map(from))
  }
  peer(): Host {
    return this.mapped.peer(OTHER)
  }
  resize(size: number, host = this.host): number {
    return host.resize(this.fd, size)
  }
  get size(): number {
    const { calls, caller } = this.host
    return Number(calls.seek(caller, this.fd, 0n, Whence.END))
  }
  /** Pages that files can still have. */
  get left(): number {
    return this.h.head(Head.PAGES_LEFT)
  }
  /** Every byte in this range is `value`, for a program that reads and in each home. */
  shows(what: string, from: number, end: number, value: number): void {
    const { f, host, fd, homes } = this
    const read = host.read(fd, from, end - from)
    f.equal(`${what}: count`, read.length, end - from)
    f.equal(
      `${what}: a read shows something else`,
      read.findIndex((byte) => byte !== value),
      -1,
    )
    for (const home of homes) {
      const [low, high] = [from - home.from, end - home.from].map((at) =>
        Math.min(Math.max(at, 0), PART),
      )
      const wrong = home.bytes.subarray(low, high).findIndex((byte) => byte !== value)
      f.equal(`${what}: the home at ${home.from} has something else`, wrong, -1)
    }
  }
  /** The mappings hold the file too, which the check of the tables would find. */
  finish(): void {
    this.close()
    this.f.isWhole(this.h)
  }
  close(): void {
    const { calls, caller } = this.host
    // As at the end of a call. A Worker that is gone may have left something in the row of the thread.
    this.f.equal("let go", calls.let_go(caller), 0)
    this.mapped.unmap()
    this.f.equal("close", close(this.h, this.fd), 0)
  }
}

/** An allocation that stops before its last batch has charged pages behind the end, or behind `from` when there are some already. */
export function reserveBehind(s: Scene, pages: number, from = s.size, host = s.host): void {
  const { f, fd, left: before } = s
  const { calls, caller, core } = host
  const slots = new BigUint64Array(core.stage.buffer, core.stage.byteOffset, 6)
  const length = BigInt(Math.max(PART, from) + pages * PAGE)
  let [needed, contents, , , losses, available] = new BigUint64Array(6)
  let [cursor, how]: number[] = [0, Step.MORE]
  while (s.left > before - pages) {
    const given = [cursor!, how!, needed!, contents!, Number(losses), available!] as const
    const reply = calls.allocate(caller, fd, 0n, length, ...given)
    cursor = valueOf(reply)
    if (answerOf(reply) !== 0 || cursor === 0) throw new Error("the allocation is over")
    how = Step.MORE | Step.LATER
    ;[needed, contents, , , losses, available] = slots.slice()
  }
  f.equal("let go", calls.let_go(caller), 0)
}

/** Another file, which nobody has mapped, gets its length by its path. */
export function makesPlain({ h }: Scene): number {
  const fd = open(h, PLAIN, Open.CREAT)
  if (fd < 0) return fd
  return close(h, fd) || truncate(h, PLAIN, PAGE)
}
