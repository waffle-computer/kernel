import { expect, jest, setDefaultTimeout, test } from "bun:test"
import type { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { ReattachVerdict, type OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { StoragePark, type ParkableVolume } from "../vfs/ownership/storage-park.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** Long enough that only the volume's own answer ends an attempt. */
const PARK_BUDGET_MS = SUBPROCESS_TEST_MS

/** One volume that answers each attempt as the test says, and records what the park did to it. */
class ScriptedVolume {
  readonly calls: string[] = []
  closing = false
  faulted = false
  /** Why the volume answers nothing any more. */
  loss: Error | undefined
  /** How many more attempts find the volume busy. */
  busy = 0
  /** Runs when the volume's gate closes, which then waits for what it answers. */
  onGate: () => Promise<void> | void = () => {}
  /** Runs when the volume is told to let go of its files. */
  onDetach: () => void = () => {}
  /** Runs while the volume's lock is being taken back. */
  onRelock: () => void = () => {}
  /** Runs when the volume commits between two attempts. */
  onCommit: () => void = () => {}

  readonly volume: ParkableVolume = {
    workspace: "scripted",
    spec: { at: "/", type: "diskfs" },
    driver: this.driver(),
    disk: this.disk(),
    lock: { release: () => void this.calls.push("unlock") },
    close: async () => void this.calls.push("close"),
  }

  private driver(): DiskfsDriver {
    const isFaulted = () => this.faulted
    return {
      readOnlyDriver: false,
      get isFaulted() {
        return isFaulted()
      },
      sync: async () => {
        this.calls.push("commit")
        this.onCommit()
      },
      park: async (closeGate: (signal: AbortSignal) => Promise<void>, signal: AbortSignal) => {
        if (this.busy > 0) {
          this.busy -= 1
          throw new Error("busy")
        }
        await closeGate(signal)
      },
      relinquish: () => void this.calls.push("relinquish"),
    } as unknown as DiskfsDriver
  }

  private disk(): OpfsExtentDisk {
    const closing = () => this.closing
    const loss = () => this.loss
    return {
      get loss() {
        return loss()
      },
      get closing() {
        return closing()
      },
      closeGate: async () => {
        this.calls.push("gate closed")
        await this.onGate()
      },
      reopenGate: () => void this.calls.push("gate open"),
      check: async () => {},
      failGate: () => void this.calls.push("gate failed"),
      detach: async () => {
        this.calls.push("detach")
        this.onDetach()
      },
      reattach: async () => {
        this.calls.push("reattach")
        return ReattachVerdict.RESUMED
      },
    } as unknown as OpfsExtentDisk
  }
}

function parkOf(
  volumes: readonly ScriptedVolume[],
  mounting = new Set<Promise<void>>(),
  losses: OwnerLoss[] = [],
) {
  return new StoragePark({
    volumes: () => volumes.map(({ volume }) => volume),
    mounting: () => mounting,
    relock: async (volume) => {
      const scripted = volumes.find((one) => one.volume === volume)
      scripted?.onRelock()
      return () => void scripted?.calls.push("unlock")
    },
    lost: (loss) => void losses.push(loss),
    budgetMs: PARK_BUDGET_MS,
    shutdown: new AbortController().signal,
  })
}

/** A volume that stays busy, and the moment its first attempt has given up. */
function busyVolume() {
  const scripted = new ScriptedVolume()
  scripted.busy = Infinity
  const gaveUp = Promise.withResolvers<void>()
  scripted.onCommit = gaveUp.resolve
  return { scripted, gaveUpOnce: gaveUp.promise }
}

test("a park tries again after an attempt that found the volume busy", async () => {
  const scripted = new ScriptedVolume()
  scripted.busy = 2
  expect(await parkOf([scripted]).park()).toBe(true)
  const busy = ["gate open", "commit"]
  expect(scripted.calls).toEqual(busy.concat(busy, ["gate closed", "detach", "unlock"]))
})

test("a park that finds the volume free commits once, behind its gate", async () => {
  const scripted = new ScriptedVolume()
  expect(await parkOf([scripted]).park()).toBe(true)
  expect(scripted.calls).toEqual(["gate closed", "detach", "unlock"])
})

test("a page that comes back between two attempts ends the park", async () => {
  const { scripted, gaveUpOnce } = busyVolume()
  const park = parkOf([scripted])
  const parking = park.park()
  await gaveUpOnce
  const back = park.reattach()
  scripted.busy = 0
  expect(await parking).toBe(false)
  await back
  expect(park.parked).toBe(false)
  expect(scripted.calls).not.toContain("detach")
})

/** Let queued steps run until `ready`, or fail: with fake timers, nothing else ends the wait. */
async function turnsUntil(ready: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000 && !ready(); turn++) await Promise.resolve()
  expect(ready()).toBe(true)
}

test("a page that comes back between two attempts leaves no timer behind", async () => {
  jest.useFakeTimers()
  try {
    const { scripted } = busyVolume()
    const park = parkOf([scripted])
    const parking = park.park()
    await turnsUntil(() => scripted.calls.includes("gate open"))
    // The attempt's own time limit, which nothing can clear.
    const limits = jest.getTimerCount()
    await turnsUntil(() => jest.getTimerCount() > limits)
    const back = park.reattach()
    expect(await parking).toBe(false)
    await back
    expect(jest.getTimerCount()).toBe(limits)
  } finally {
    jest.useRealTimers()
  }
})

test("a page that comes back while a gate is closing ends the park", async () => {
  const scripted = new ScriptedVolume()
  const closing = Promise.withResolvers<void>()
  const drained = Promise.withResolvers<void>()
  scripted.onGate = () => {
    closing.resolve()
    return drained.promise
  }
  const park = parkOf([scripted])
  const parking = park.park()
  await closing.promise
  const back = park.reattach()
  drained.resolve()
  expect(await parking).toBe(false)
  await back
  expect(scripted.calls).toEqual(["gate closed", "gate open"])
})

test("a volume unmounted while its lock is taken back lets the lock go again", async () => {
  const scripted = new ScriptedVolume()
  scripted.onRelock = () => {
    scripted.closing = true
  }
  const park = parkOf([scripted])
  expect(await park.park()).toBe(true)
  await park.reattach()
  expect(park.parked).toBe(false)
  expect(scripted.calls).not.toContain("reattach")
  expect(scripted.calls.filter((call) => call === "unlock")).toHaveLength(2)
})

test("a volume that closes because its storage is gone costs the runtime its workspaces", async () => {
  const gone = new ScriptedVolume()
  const other = new ScriptedVolume()
  gone.onDetach = () => {
    gone.closing = true
    gone.loss = new VfsOwnerLostError("storage was cleared")
    throw gone.loss
  }
  const losses: OwnerLoss[] = []
  const parking = parkOf([gone, other], new Set(), losses).park()
  expect(await parking.catch((error: unknown) => error)).toBeInstanceOf(VfsOwnerLostError)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.Fault])
  expect(other.calls).toEqual(["gate closed", "detach", "gate failed", "relinquish", "close"])
})

test("shutdown between two attempts ends the park", async () => {
  const { scripted, gaveUpOnce } = busyVolume()
  const park = parkOf([scripted])
  const parking = park.park()
  await gaveUpOnce
  park.endWaits()
  scripted.busy = 0
  expect(await parking).toBe(false)
  expect(scripted.calls).not.toContain("detach")
  expect(scripted.calls).not.toContain("unlock")
})

test("storage lost between two attempts ends the park", async () => {
  const { scripted, gaveUpOnce } = busyVolume()
  const parking = parkOf([scripted]).park()
  await gaveUpOnce
  scripted.faulted = true
  scripted.busy = 0
  expect(await parking).toBe(false)
  expect(scripted.calls).not.toContain("detach")
})

test("a park with no volume to let go of answers at once", async () => {
  const closing = new ScriptedVolume()
  closing.closing = true
  expect(await parkOf([]).park()).toBe(false)
  expect(await parkOf([closing]).park()).toBe(false)
  expect(closing.calls).toEqual([])
})

test("a volume mounted between two attempts parks with the others", async () => {
  const first = new ScriptedVolume()
  const second = new ScriptedVolume()
  const volumes = [first]
  first.busy = 1
  first.onCommit = () => void volumes.push(second)
  expect(await parkOf(volumes).park()).toBe(true)
  expect(second.calls).toEqual(["gate closed", "detach", "unlock"])
})

test("an attempt waits for a mount under way", async () => {
  const scripted = new ScriptedVolume()
  const mount = Promise.withResolvers<void>()
  const mounting = new Set([mount.promise])
  const parking = parkOf([scripted], mounting).park()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(scripted.calls).toEqual([])
  mounting.delete(mount.promise)
  mount.resolve()
  expect(await parking).toBe(true)
  expect(scripted.calls).toEqual(["gate closed", "detach", "unlock"])
})
