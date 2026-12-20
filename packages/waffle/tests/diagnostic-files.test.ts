import { expect, onTestFinished, test } from "bun:test"
import { VfsEngine } from "../vfs/engine.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsWatchManager } from "../vfs/watch.js"
import { DiagnosticBusy, type VfsOpenFile } from "../vfs/ofd.js"
import { MutationKind } from "../vfs/types.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { LANE_PAYLOAD_BYTES } from "../vfs/transport/lane-layout.js"
import { drainWithin } from "../browser/diagnostic.js"
import { DiagnosticDeadline } from "../core/control/diagnostic.js"
import { ProcessErrno, ProcessError } from "../proc/types.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { runDiagnosticLaneSync } from "../vfs/transport/diagnostic-wait.js"
import { LaneUse } from "../vfs/transport/lane-use.js"
import { LaneReleaseSection } from "../vfs/transport/release-section.js"
import { isLaneCloseError } from "../vfs/wasi/adapter-helpers.js"

class Writes extends TmpfsDriver {
  attempts = 0
  short = false
  failSync = false
  override async apply(...args: Parameters<TmpfsDriver["apply"]>) {
    const [caller, tx] = args
    if (tx.kind !== MutationKind.WRITE) return super.apply(caller, tx)
    this.attempts++
    if (!this.short) return super.apply(caller, tx)
    return super.apply(caller, { ...tx, bytes: tx.bytes.subarray(0, 2) })
  }
  override async sync(seq: bigint) {
    if (this.failSync) throw new VfsErrnoError(Errno.EAGAIN, "late sync")
    return super.sync(seq)
  }
}
class Watches extends VfsWatchManager {
  fail = false
  override async emitMutation(...args: Parameters<VfsWatchManager["emitMutation"]>) {
    if (this.fail) throw new VfsErrnoError(Errno.EAGAIN, "late watch")
    await super.emitMutation(...args)
  }
}
async function setup(sync = false) {
  const watches = new Watches()
  const engine = new VfsEngine({ watches })
  const driver = new Writes({ budget: engine.tmpfsBudget })
  const mount = await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const file = await root.open("out", { create: true, access: "readwrite", append: true, sync })
  const other = await root.open("out", { access: "readwrite", append: true })
  onTestFinished(async () => {
    watches.fail = false
    driver.failSync = false
    await other.close()
    await file.close()
    await root.close()
    await engine.unmount(mount.id)
  })
  return { file, other, watches, driver }
}
async function diagnostic(
  file: VfsOpenFile,
  n: number,
  chunks: Uint8Array[],
  signal = new AbortController().signal,
) {
  return file.writeFramed(async () => chunks.shift(), {
    diagnostic: true,
    stageBuffer: new Uint8Array(n),
    signal,
  })
}
const chunk = Uint8Array.of(1, 2, 3, 4)

test("diagnostic assembly refuses an incomplete or cancelled prefix before placement", async () => {
  const { file, driver } = await setup()
  await expect(diagnostic(file, 5, [chunk])).rejects.toThrow("incomplete")
  await expect(diagnostic(file, 4, [chunk], AbortSignal.abort())).rejects.toThrow("incomplete")
  expect(driver.attempts).toBe(0)
  expect((await file.stat()).size).toBe(0n)
  expect(await file.seek(0n, "current")).toBe(0n)
})

test("cursor and inode contention both refuse before consuming a diagnostic", async () => {
  const { file, other, driver } = await setup()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<Uint8Array>()
  const pending = file.writeFramed(
    async () => {
      started.resolve()
      return release.promise
    },
    { stageBuffer: new Uint8Array(4) },
  )
  try {
    await started.promise
    for (const handle of [file, other]) {
      const chunks = [chunk]
      await expect(diagnostic(handle, 4, chunks)).rejects.toBeInstanceOf(DiagnosticBusy)
      expect(chunks).toHaveLength(1)
    }
    expect(driver.attempts).toBe(0)
  } finally {
    release.resolve(chunk)
    await pending
  }
  expect(await diagnostic(other, 4, [chunk])).toBe(4)
  expect(await other.seek(0n, "current")).toBe(8n)
  expect(driver.attempts).toBe(2)
})

test("multi-frame append places once and advances a short result by the accepted bytes", async () => {
  const { file, other, driver } = await setup()
  await other.write(chunk)
  const frame = new Uint8Array(LANE_PAYLOAD_BYTES).fill(7)
  expect(await diagnostic(file, frame.length + 4, [frame, chunk])).toBe(frame.length + 4)
  expect(driver.attempts).toBe(2)
  const end = BigInt(frame.length + 8)
  expect(await file.seek(0n, "current")).toBe(end)
  driver.short = true
  expect(await diagnostic(file, 4, [chunk])).toBe(2)
  expect(await file.seek(0n, "current")).toBe(end + 2n)
  expect(driver.attempts).toBe(3)
  const bytes = new Uint8Array(6)
  expect(await other.read(bytes, { offset: end - 4n })).toBe(6)
  expect(bytes).toEqual(Uint8Array.of(1, 2, 3, 4, 1, 2))
})

test.each(["watch", "durability"])(
  "late %s EAGAIN leaves the mutation in place and the normal cursor policy intact",
  async (failure) => {
    const { file, driver, watches, other } = await setup(failure === "durability")
    driver.failSync = failure === "durability"
    watches.fail = failure === "watch"
    await expect(diagnostic(file, 4, [chunk])).rejects.toThrow("late")
    expect(driver.attempts).toBe(1)
    const bytes = new Uint8Array(4)
    expect(await other.read(bytes)).toBe(4)
    expect(bytes).toEqual(chunk)
    expect(await file.seek(0n, "current")).toBe(failure === "watch" ? 4n : 0n)
  },
)

test("only the proven suffix is retried, even on a late EAGAIN", () => {
  const budget = new DiagnosticDeadline(() => true)
  const offered: number[] = []
  expect(() =>
    drainWithin(
      new Uint8Array(13),
      (bytes) => {
        offered.push(bytes.length)
        budget.submitting(5)
        if (offered.length === 1) return 3
        throw new VfsErrnoError(Errno.EAGAIN, "after apply")
      },
      budget,
    ),
  ).toThrow("3 confirmed, 5 unconfirmed, 5 never submitted")
  expect(offered).toEqual([13, 10])
})

test("poisoned Error[Symbol.hasInstance] and String cannot bypass diagnostic quarantine or classification", () => {
  const originalString = globalThis.String
  const restore = () => {
    Reflect.deleteProperty(Error, Symbol.hasInstance)
    globalThis.String = originalString
  }
  const capture = (fn: () => unknown): unknown => {
    try {
      fn()
      return undefined
    } catch (error) {
      return error
    }
  }
  let lostThrown: unknown
  let processThrown: unknown
  let valueThrown: unknown
  let errnoThrown: unknown
  let closeLost = false
  let closeEbadf = false
  let closeEio = true
  const lostBudget = new DiagnosticDeadline(() => true)
  const errnoBudget = new DiagnosticDeadline(() => true)
  const laneUse = new LaneUse(new LaneReleaseSection(undefined))
  try {
    Object.defineProperty(Error, Symbol.hasInstance, {
      configurable: true,
      value: () => false,
    })
    globalThis.String = (() => {
      throw new Error("global String should not be called")
    }) as unknown as StringConstructor

    lostThrown = capture(() =>
      runDiagnosticLaneSync(
        lostBudget,
        laneUse,
        () => laneUse.begin(),
        () => {},
        () => {
          throw new VfsOwnerLostError("lost")
        },
        () => {},
      ),
    )
    processThrown = capture(() =>
      drainWithin(
        new Uint8Array(4),
        () => {
          throw new ProcessError(ProcessErrno.BADF, "bad descriptor")
        },
        new DiagnosticDeadline(() => true),
      ),
    )
    valueThrown = capture(() =>
      drainWithin(
        new Uint8Array(4),
        () => {
          throw 42
        },
        new DiagnosticDeadline(() => true),
      ),
    )
    closeLost = isLaneCloseError(new VfsOwnerLostError("lost"))
    closeEbadf = isLaneCloseError(new VfsErrnoError(Errno.EBADF, "closed"))

    Object.defineProperty(Error, Symbol.hasInstance, {
      configurable: true,
      value: () => true,
    })
    errnoThrown = capture(() =>
      runDiagnosticLaneSync(
        errnoBudget,
        laneUse,
        () => laneUse.begin(),
        () => {},
        () => {
          throw new VfsErrnoError(Errno.EBADF, "closed")
        },
        () => {},
      ),
    )
    closeEio = isLaneCloseError(new VfsErrnoError(Errno.EIO, "io"))
  } finally {
    restore()
  }
  expect(lostThrown).toBeInstanceOf(ProcessError)
  expect((lostThrown as ProcessError).message).toBe("diagnostic attachment lost")
  expect(lostBudget.unresolved).toBe(lostThrown as ProcessError)
  expect(processThrown).toBeInstanceOf(ProcessError)
  expect((processThrown as ProcessError).errno).toBe(ProcessErrno.BADF)
  expect((processThrown as ProcessError).message).toContain("bad descriptor")
  expect(valueThrown).toBeInstanceOf(ProcessError)
  expect((valueThrown as ProcessError).message).toContain("diagnostic write threw (42)")
  expect(closeLost).toBe(true)
  expect(closeEbadf).toBe(true)
  expect(errnoThrown).toBeInstanceOf(VfsErrnoError)
  expect(errnoBudget.unresolved).toBeUndefined()
  expect(closeEio).toBe(false)
})
