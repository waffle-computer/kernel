/**
 * What a system begins with, when no row is free for one more file or one more name. A disk Worker makes room, and then the same order
 * is made. Where files are only in memory nobody can, so the order is refused. For `making.ts`.
 */
import { makePart } from "../../../kernel/core/making-in-rust.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Making, type Order, partsOf } from "../../../kernel/core/making.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { HOME } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { LOAD_ROOM, LoadField, LoadState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { SharedStore } from "../../../kernel/core-ts/files/src/shared/shared-store.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Head, StoreErrno } from "../core.ts"
import { NearDisk } from "../late/near-disk.ts"
import { broken, type World, worldOn } from "../world.ts"
import { treeOf } from "./whole-tree.ts"

/** There are twice as many rows for names. */
const SIZES = { rows: 256, pages: 128 }
/** More orders than any of the tables has rows. */
const MOST_ORDERS = 4 * SIZES.rows
/** An order needs the disk only a few times. */
const MOST_TRIES = 10
/** This text takes several of the rows for names, and the file none of the others. */
const LONG_TEXT = "a/".repeat(100)

const device = (path: string): Order => ({ kind: Making.DEVICE, path, device: 0, mode: 0o666 })
const link = (path: string): Order => ({ kind: Making.LINK, path, target: LONG_TEXT })
type OrderFor = (path: string) => Order
/** What fills a table, one after the other. Each is made until it no longer fits. */
const FILLS: Readonly<Record<string, readonly OrderFor[]>> = {
  "rows for files": [device],
  "rows for names": [link, device],
}
const ONE_MORE: Readonly<Record<string, OrderFor>> = {
  directory: (path) => ({ kind: Making.DIRECTORY, path }),
  device,
}

interface AsksDisk {
  ask_disk(caller: number, asked: number): bigint
}
const coreOf = ({ kernel }: World): RustCore => kernel.core as RustCore
const make = (world: World, order: Order): number =>
  makePart(coreOf(world), partsOf([order])[0]!).answer
/** Makes such files until there is no room for another. Tells what the last one was answered. */
function fill(world: World, orderFor: OrderFor, name: string): number {
  for (let i = 0; i < MOST_ORDERS; i++) {
    const answer = make(world, orderFor(`/open/d/${name}${i}`))
    if (answer !== 0) return answer
  }
  return 0
}
/** For what the disk Worker is asked now, see `LoadField.FIRST`. */
function questionsIn({ store, at }: World): readonly number[] {
  const asked: number[] = []
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
    if (store[row + LoadField.STATE] === LoadState.ASKED) asked.push(store[row + LoadField.FIRST]!)
  return asked
}
/** Makes it with the help of the disk. Tells the last answer, and for what it asked first. */
function makeBeside(world: World, disk: SharedDisk, order: Order): readonly [number, string] {
  const core = coreOf(world)
  const { ask_disk: ask } = core.kernel as unknown as AsksDisk
  let first = ""
  for (let tries = 0; tries < MOST_TRIES; tries++) {
    const answer = make(world, order)
    if (answer !== Answer.NEEDS) return [answer, first]
    ask(core.caller(HOME), tries)
    first ||= String(questionsIn(world))
    disk.serveLoads()
  }
  return [Answer.NEEDS, first]
}

/** What is wrong when `fills` have left no room for `one`. */
function tryOne(fills: readonly OrderFor[], one: OrderFor, isOnDisk: boolean): readonly string[] {
  let near: NearDisk | undefined
  const world = worldOn((memory, at) => {
    if (!isOnDisk) return SharedStore.format(memory, at, false)
    near = new NearDisk(memory, at, false, new MemoryFile())
  }, SIZES)
  const wrong: string[] = []
  const equal = (what: string, got: unknown, want: unknown): void => {
    if (got !== want) wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
  }
  const refusal = near ? Answer.NEEDS : -StoreErrno.NOSPC
  for (const [i, orderFor] of fills.entries())
    equal(`fill ${i}`, fill(world, orderFor, `${i}-`), refusal)
  const path = "/open/d/more"
  equal("one more", make(world, one(path)), refusal)
  if (near) {
    // Names that made room for it may have to come back.
    const [answer, first] = makeBeside(world, near.disk, one(path))
    equal("one more with the disk", answer, 0)
    equal("for what it asked first", first, String(LOAD_ROOM))
  }
  const files = treeOf(world, new Map(), isOnDisk ? () => void near?.disk.serveLoads() : undefined)
  const isThere = files.some((line) => line.startsWith(`${path}: `))
  equal("it is there", isThere, isOnDisk)
  near?.end()
  return wrong.concat(broken(world))
}
/** Every kind of file without room in each table, with a disk and without one. */
export function whenFull(): readonly string[] {
  const wrong: string[] = []
  for (const [table, fills] of Object.entries(FILLS))
    for (const [what, one] of Object.entries(ONE_MORE))
      for (const isOnDisk of [false, true]) {
        const about = `a ${what} without ${table}${isOnDisk ? " (on disk)" : ""}`
        wrong.push(...tryOne(fills, one, isOnDisk).map((text) => `${about}: ${text}`))
      }
  return wrong
}
