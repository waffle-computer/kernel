/** Ends the Worker of a resize at every store of the kernel, and between an answer and what the host does for it. Then somebody else
 * uses the file. */
import { CheckedCore } from "../checked.ts"
import { copyOf, restore, tablesOf } from "../../compared-tables.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { MemoryPart } from "../../../../kernel/tables/regions.ts"
import type { Findings } from "../findings.ts"
import { partAt } from "../mapping-fixture.ts"
import { type Home, Host, Lost, PART, PIECE } from "./host.ts"
import { filled, NEW, OLD, type Scene } from "./scene.ts"

const BOTH = 2 * PART
type Regrow = (s: Scene, host: Host) => void

interface Change {
  readonly name: string
  /** The length that it asks for. */
  readonly size: number
  readonly act: (s: Scene, host: Host) => number
  readonly answer: number
  /** It takes several edits, and each one leaves a length in between. */
  readonly isLong?: boolean
}
/** Of a file with more places than one edit can look at. */
export const longCut: Change = {
  name: "a long shrink",
  size: PIECE,
  act: (s, host) => host.resize(s.fd, PIECE),
  answer: 0,
  isLong: true,
}
const changes: readonly Change[] = [
  { name: "grow", size: BOTH, act: (s, host) => host.resize(s.fd, BOTH), answer: 0 },
  { name: "give up", size: BOTH, act: (s, host) => host.givenUp(s.fd, BOTH), answer: 0 },
  { name: "shrink", size: PIECE, act: (s, host) => host.resize(s.fd, PIECE), answer: 0 },
  {
    name: "a write far behind the end",
    size: BOTH + PIECE,
    act: (s, host) => host.write(s.fd, BOTH + PIECE - 1, filled(1, 0)),
    answer: 1,
  },
]

/** What a new try begins from: the tables and the homes. */
export class Before {
  private readonly tables: ReturnType<typeof tablesOf>
  private readonly copy: ReturnType<typeof copyOf>
  private readonly homes: readonly (readonly [Home, Uint8Array])[]
  constructor(s: Scene) {
    this.tables = tablesOf(s.h.world)
    this.copy = copyOf(this.tables)
    this.homes = s.homes.map((home) => [home, new Uint8Array(home.buffer).slice()])
  }
  again(): void {
    restore(this.tables, this.copy)
    for (const [{ buffer }, bytes] of this.homes) new Uint8Array(buffer).set(bytes)
  }
}

/** No old byte is behind the shortest length that the file has had, whoever makes it longer. */
function look(
  s: Scene,
  what: string,
  old: number,
  { size, isLong }: Change,
  peer: Host,
  regrow: Regrow,
): void {
  const { f } = s
  const now = s.size
  const isBetween = isLong === true && now < old && now > size
  f.isTrue(`${what}: length ${now}`, now === old || now === size || isBetween)
  const kept = Math.min(old, now)
  s.shows(`${what}: the bytes`, 0, Math.min(kept, BOTH), OLD)
  s.shows(`${what}: the new bytes`, kept, now, 0)
  // Then all the rest is gone, and it is long again.
  f.equal(`${what}: cut`, peer.resize(s.fd, PIECE), 0)
  regrow(s, peer)
  s.shows(`${what}: what is left`, 0, PIECE, OLD)
  s.shows(`${what}: behind it`, PIECE, BOTH, 0)
}

export function everyStop(
  f: Findings,
  regrowths: Readonly<Record<string, Regrow>>,
  make: () => Scene,
  which = changes,
): void {
  for (const change of which) stopsOf(f, change, Object.entries(regrowths), make())
}
function stopsOf(
  f: Findings,
  change: Change,
  regrowths: readonly (readonly [string, Regrow])[],
  s: Scene,
): void {
  const { world, task } = s.h
  const peer = s.peer()
  const old = s.size
  for (const { bytes, from } of s.homes) bytes.fill(NEW, Math.min(Math.max(old - from, 0), PART))
  let left = Infinity
  const step = (): void => {
    if (left-- === 0) throw new Lost()
  }
  const { core } = s.host
  if (!(core instanceof CheckedCore)) throw new Error("this build has no steps")
  const doomed = new CheckedCore(core.modules, world.kernel, step)
  const host = new Host(doomed, task.slot, s.mapped.homes)
  host.beforeTransfer = step
  const before = new Before(s)
  for (let stop = 0; ; stop++) {
    before.again()
    left = stop
    const isLost = lost(f, change, s, host)
    left = Infinity
    if (isLost) {
      doomed.abandon()
      release(s, doomed.worker)
      f.equal("the lock", world.store[Head.LOCK], 0)
    }
    const [name, regrow] = regrowths[stop % regrowths.length]!
    look(s, `${change.name}, step ${stop}, then ${name}`, old, change, peer, regrow)
    if (f.wrong.length > 0) return
    if (isLost) continue
    console.log(`${change.name}: ${stop} places to stop`)
    f.isTrue("it has steps", stop > 100)
    s.finish()
    return
  }
}
/** As the page does for a Worker that is gone: others can have its part. */
export function release({ h, homes }: Scene, worker: number): void {
  const { words } = h.world
  for (const { part } of homes) {
    const busy = partAt(part) + MemoryPart.Busy
    if (words[busy] === worker + 1) words[busy] = 0
  }
}
function lost(f: Findings, { name, act, answer }: Change, s: Scene, host: Host): boolean {
  try {
    f.equal(name, act(s, host), answer)
    return false
  } catch (error) {
    if (error instanceof Lost) return true
    throw error
  }
}
