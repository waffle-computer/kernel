import { expect } from "bun:test"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { restore, tablesOf } from "../compared-tables.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { NONE } from "../../../kernel/tables/layout.ts"
import { RustCore } from "../core.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { broken, clock, stopClock, type World } from "../world.ts"
import { link, rename, symlink, unlink } from "./programs.ts"
import { unmount } from "./volume-calls.ts"

const DIR = "/open/d"
const FILE = DIR + "/file"
const LONG = "x".repeat(100)
const OLD = DIR + "/old" + LONG
const NEW = DIR + "/" + LONG
const LINK = DIR + "/link"
const BYTES = new Uint8Array(0)

function counts({ store }: World): readonly number[] {
  return [store[Head.MEMORY_INODES]!, store[Head.MEMORY_SLOTS]!]
}

function prepare({ world }: Hand): void {
  const { root } = world
  root.mount(DIR)
  root.put(FILE, BYTES)
  root.put(OLD, BYTES)
  root.symlink(LONG, LINK)
  expect(counts(world)).toEqual([4, 7])
}

function remove(world: World): number {
  const { core } = world.kernel
  if (!(core instanceof RustCore)) throw new Error("no Rust core to unmount the volume")
  return unmount(core, DIR)
}

interface Change {
  readonly call: (h: Hand) => number
  readonly after: readonly [inodes: number, slots: number]
  readonly several?: boolean
}

export const changes: Readonly<Record<string, Change>> = {
  "create a long name": { call: (h) => h.open(NEW, { flags: Open.CREAT }), after: [5, 10] },
  "create a long symlink": { call: (h) => symlink(h, LONG, DIR + "/new"), after: [5, 10] },
  "add a long name": { call: (h) => link(h, FILE, NEW), after: [4, 10] },
  "replace a long name": { call: (h) => rename(h, FILE, OLD), after: [3, 6] },
  "unlink a long name": { call: (h) => unlink(h, OLD), after: [3, 4] },
  "unlink a symlink": { call: (h) => unlink(h, LINK), after: [3, 4] },
  "unmount the volume": { call: (h) => remove(h.world), after: [0, 0], several: true },
}

/** tryAll has independently recounted the live rows. Use a separate Worker and tables so its comparison still sees the interrupted state. */
function reclaim(next: World, judge: World): string[] {
  restore(tablesOf(next), tablesOf(judge))
  // A completed create can leave its descriptor with the process.
  const root = next.tasks[0]!
  if (next.kernel.file(root.slot, 0) !== NONE) {
    const closed = next.by.close(root, 0)
    if (closed !== 0) return [`close after create: ${closed}`]
  }
  // If the directory is already back on the saved volume, only the sweep remains.
  const detached = next.root.look(DIR).dev === next.root.look("/").dev
  const answer = remove(next)
  if (answer !== (detached ? -StoreErrno.INVAL : 0)) return [`unmount after recovery: ${answer}`]
  const left = counts(next)
  if (left.some(Boolean)) return [`after unmount, still charged ${left}`]
  return broken(next)
}

export function stopChange(name: string, change: Change, next: World): void {
  const saved = clock.now
  const start = stopClock()
  try {
    const { steps, bad, old } = tryAll(
      name,
      {
        prepare,
        call(h) {
          expect(change.call(h)).toBe(0)
          expect(counts(h.world)).toEqual(change.after)
        },
        several: change.several ?? false,
      },
      true,
      Fate.ENDS,
      (judge) => reclaim(next, judge),
    )
    expect(bad).toEqual([])
    expect(steps).toBeGreaterThan(0)
    expect(old).toBeGreaterThan(0)
  } finally {
    clock.now = saved
    start()
  }
}
