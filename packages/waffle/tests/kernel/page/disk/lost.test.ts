/** A page whose disk Worker says that it is over, in a browser that keeps the Worker's Web Lock for ever. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import type { DiskSetup, FromDisk } from "../../../../kernel/page/disk-messages.ts"
import type { OwnerLoss } from "../../../../vfs/runtime-error.ts"
import { System } from "../../../../kernel/page/system.ts"
import { lifeLock } from "../../../../store/disk/disk-watch.ts"
import { Durable, Head, PAGE } from "../../../../kernel/tables/store.ts"
import { formatFiles } from "../../core.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "../played.ts"
import { besideOf, chosenCore } from "../systems.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const HANG_MS = 30_000
/** Of the files. One that has half of them needs a disk Worker, also without a volume. */
const PAGES = 512

class ToldWorker extends PlayedWorker {
  readonly told: unknown[] = []
  override postMessage(message?: unknown): void {
    this.told.push(message)
  }
  says(data: FromDisk | { readonly ready: true }): void {
    this.onmessage?.({ data })
  }
}
/** The next Worker that the page makes. */
class Maker {
  private readonly next = Promise.withResolvers<ToldWorker>()
  readonly made = this.next.promise
  readonly make = (): Worker => {
    const worker = new ToldWorker()
    this.next.resolve(worker)
    return worker as unknown as Worker
  }
}
/** What it is told first comes a moment after it was made. */
async function setupOf(worker: ToldWorker): Promise<DiskSetup> {
  while (worker.told.length === 0) await Bun.sleep(1)
  return worker.told[0] as DiskSetup
}

let restore: () => void
beforeEach(() => {
  restore = playNoPrograms()
})
afterEach(() => restore())

test(
  "a page hears that its volume is lost once the Worker is ended, although its lock is never free",
  async () => {
    const locks = new PlayedLocks()
    const [disks, programs] = [new Maker(), new Maker()]
    const lost = Promise.withResolvers<{ loss: OwnerLoss; isEnded: boolean; mark: number }>()
    const booting = System.boot({
      ...chosenCore,
      volume: "one",
      locks,
      sources: { program: programs.make, disk: disks.make },
      saveLimitMs: 20,
      onLost: (loss) =>
        lost.resolve({ loss, isEnded: disk.isEnded, mark: system.files.w[Head.DISK_GONE]! }),
    })
    const disk = await disks.made
    const { memory, at, life } = await setupOf(disk)
    void locks.request(lifeLock(life), {}, () => new Promise(() => {}))
    disk.says({ here: true, lockName: lifeLock(life) })
    formatFiles(memory, at, Durable.NO)
    disk.says({ ready: 1, lostSince: undefined })
    ;(await programs.made).says({ ready: true })
    const system = await booting
    expect(system.files.w[Head.DISK_GONE]).toBe(0)

    disk.says({ trouble: { code: "OWNER_LOST", message: "the site was cleared" } })
    const { loss, isEnded, mark } = await lost.promise
    expect(loss.message).toBe("the site was cleared")
    expect(isEnded).toBe(true)
    // What the page calls in the same moment finds the volume gone.
    expect(mark).toBe(1)
    await system.diskLost
    await system.stop()
  },
  HANG_MS,
)

test(
  "a page without a volume hears the same of the Worker that has its files",
  async () => {
    const locks = new PlayedLocks()
    const [disks, programs] = [new Maker(), new Maker()]
    const told: unknown[] = []
    const booting = System.boot({
      ...chosenCore,
      locks,
      pages: PAGES,
      sources: { program: programs.make, disk: disks.make },
      onError: (error) => told.push(error),
    })
    ;(await programs.made).says({ ready: true })
    const system = await booting
    besideOf(system).root.put("/large", new Uint8Array((PAGES / 2) * PAGE))
    const disk = await disks.made
    const { life } = await setupOf(disk)
    void locks.request(lifeLock(life), {}, () => new Promise(() => {}))
    disk.says({ here: true, lockName: lifeLock(life) })
    disk.says({ ready: 0, lostSince: undefined })
    // So that the page has heard it.
    await Bun.sleep(1)

    disk.says({ trouble: { code: "OWNER_LOST", message: "there is no memory left" } })
    await system.diskLost
    expect(disk.isEnded).toBe(true)
    expect(told.map(String).join()).toContain("there is no memory left")
    expect(system.files.w[Head.DISK_GONE]).toBe(1)
    await system.stop()
  },
  HANG_MS,
)
