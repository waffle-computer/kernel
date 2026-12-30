import { Head, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import type { PageLoader, SharedStore } from "../../../kernel/core.ts"
import { Errno } from "../../../../kernel/tables/files.ts"
import { isLetGo } from "../../../../store/disk/disk-hold.ts"
import { type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import { FixedCheck } from "./checks.ts"
import { DISK, type Mounted, mounted } from "./mounted.ts"
import { fails } from "./referee.ts"

/** `performance.now()` is 0 in no Worker that has started. */
export const STARTED_AT = 1000
/** No history looks at the clock so often. Whoever waits there for something that never comes would keep this thread busy for ever. */
const LOOKS_MOST = 100_000
/** Each value is how many milliseconds pass before the programs go on. */
type Programs = (tab: Mounted) => Generator<number, void>
/** The programs are over, and with them the tab. */
class Over extends Error {}

class Clock {
  ms = STARTED_AT
  private looks = 0
  look(): number {
    if (++this.looks > LOOKS_MOST) fails(FixedCheck.SOON, "somebody waits without end")
    return this.ms
  }
}

/** A tab with the disk Worker's own loop. The programs run while it sleeps, and only then the clock moves. */
export async function live(file: OpenFile, sizes: StoreSizes, programs: Programs): Promise<void> {
  const { now } = performance
  const clock = new Clock()
  performance.now = () => clock.look()
  try {
    await run(clock, file, mounted(file, sizes), programs)
  } catch (error) {
    if (!(error instanceof Over)) throw error
  } finally {
    performance.now = now
  }
}
function run(clock: Clock, file: OpenFile, tab: Mounted, programs: Programs): Promise<never> {
  const { w, at } = tab.store
  let goesOnAt = clock.ms
  let isAsleep = false
  // While the disk Worker is at work, or has to give its file away, others wait for it. Here such a call ends instead.
  const ask = (work: () => number): number =>
    isAsleep && !file.isLost && !isLetGo(w) ? work() : -Errno.AGAIN
  const { load, names, room } = tab.disk.loader as Required<PageLoader>
  tab.store.onSync = () => ask(() => tab.disk.commit())
  tab.store.loader = {
    load: (ino, first, count) => ask(() => load(ino, first, count)),
    names: (directory) => ask(() => names(directory)),
    room: (pages) => ask(() => room(pages)),
  }
  const steps = programs(tab)
  const goOn = (): void => {
    isAsleep = true
    const { value, done } = steps.next()
    isAsleep = false
    if (done) throw new Over()
    goesOnAt = clock.look() + value
  }
  const sleep = (wake: number, limitMs: number): void => {
    const end = clock.ms + limitMs
    while (Atomics.load(w, Head.DISK_WAKE) === wake) {
      clock.ms = Math.max(clock.ms, Math.min(end, goesOnAt))
      if (clock.ms >= end) return
      goOn()
    }
  }
  const nothing = (): Promise<void> => Promise.resolve()
  return runDisk({
    w,
    at,
    owner: DISK,
    disk: tab.disk,
    file,
    sleep,
    takeLock: nothing,
    giveLockBack: nothing,
  })
}

/** `fsync`: 0, or why not everything is saved. */
export function* synced(store: SharedStore): Generator<number, number> {
  const ticket = store.askSync()
  while (Atomics.load(store.w, Head.SYNC_DONE) - ticket < 0) yield 1
  return store.waitSync(ticket)
}
