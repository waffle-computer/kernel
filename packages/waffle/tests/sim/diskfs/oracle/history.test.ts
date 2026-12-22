import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../../../../core/node-kinds.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../../../../vfs/errno.js"
import { MutationKind, type PreparedMutation } from "../../../../vfs/types.js"
import { checkCrashImage, checkLiveVolume } from "./checker.js"
import { DiskFaultKind, DiskStepKind, IMMEDIATE_STEPS, type DiskSteps } from "./disk-steps.js"
import { nameOf, TestVolume } from "./harness.js"
import { DiskHistory } from "./history.js"
import { OperationKind, type DiskOperation, type OperationReply } from "./operations.js"
import { DiskProperty } from "./properties.js"
import { StepDisk } from "./step-disk.js"

const ROOT = 1n
const FILE = 2n
const BYTES = new Uint8Array(300).fill(1)
const OWNER = { uid: 0, gid: 0 }

const mutation = (tx: PreparedMutation): DiskOperation => ({ kind: OperationKind.MUTATION, tx })
const write = (bytes: Uint8Array) =>
  mutation({ kind: MutationKind.WRITE, inode: FILE, offset: 0n, bytes, append: false })
const unlink = (name: string) =>
  mutation({ kind: MutationKind.UNLINK, parent: ROOT, name: nameOf(name) })
const create = (name: string, exclusive = false) =>
  mutation({
    kind: MutationKind.CREATE,
    parent: ROOT,
    name: nameOf(name),
    nodeKind: NodeKinds.FILE,
    mode: 0o644,
    exclusive,
    ...OWNER,
  })
const rename = (from: string, to: string, options = {}) =>
  mutation({
    kind: MutationKind.RENAME,
    fromParent: ROOT,
    fromName: nameOf(from),
    toParent: ROOT,
    toName: nameOf(to),
    noReplace: false,
    exchange: false,
    ...options,
  })
const link = (name: string) =>
  mutation({ kind: MutationKind.LINK, parent: ROOT, name: nameOf(name), targetIno: FILE })
const install = (bytes: Uint8Array): DiskOperation => ({
  kind: OperationKind.INSTALL_FILE,
  parent: ROOT,
  name: nameOf("b"),
  opId: "op-1",
  isConditional: false,
  bytes,
  mode: 0o644,
  sealed: false,
  ...OWNER,
})

/** A volume with the file "a", inode 2, made by change 1. */
function withFile(): DiskHistory {
  const history = new DiskHistory()
  history.answer(history.request(create("a")), { mutationSeq: 1n, ino: FILE })
  return history
}

function brokenBy(history: DiskHistory): readonly string[] {
  return history.violations.map(({ property }) => property)
}

describe("history.replies: a change that is answered as if there was nothing to change", () => {
  const unchanged = { mutationSeq: 1n, unchanged: true }
  const LOST: readonly (readonly [string, DiskOperation, OperationReply])[] = [
    ["a write", write(BYTES), { ...unchanged, ino: FILE, bytesWritten: BYTES.byteLength }],
    ["a new file", create("b"), { ...unchanged, ino: 3n }],
    ["an exclusive creation", create("a", true), { ...unchanged, ino: FILE }],
    ["another file than the one there", create("a"), { ...unchanged, ino: 3n }],
    ["an unlink", unlink("a"), unchanged],
    ["an unlink, with an older change", unlink("a"), { mutationSeq: 0n, unchanged: true }],
    ["a rename", rename("a", "b"), { ...unchanged, ino: FILE }],
    ["a publication without a receipt", install(BYTES), { ...unchanged, ino: 3n }],
  ]
  test.each(LOST)("%s", (_, operation, reply) => {
    const history = withFile()
    history.answer(history.request(operation), reply)
    expect(brokenBy(history)).toEqual([DiskProperty.REPLIES])
  })

  const NOTHING_TO_DO: readonly (readonly [string, DiskOperation, OperationReply])[] = [
    ["an empty write", write(new Uint8Array()), { ...unchanged, ino: FILE, bytesWritten: 0 }],
    ["a file that exists", create("a"), { ...unchanged, ino: FILE }],
    ["an unlink of nothing", unlink("b"), unchanged],
    ["a rename to itself", rename("a", "a"), { ...unchanged, ino: FILE }],
  ]
  test.each(NOTHING_TO_DO)("clean: %s", (_, operation, reply) => {
    const history = withFile()
    history.answer(history.request(operation), reply)
    expect(brokenBy(history)).toEqual([])
  })

  test("a receipt stands for one request only", () => {
    const history = withFile()
    const first = { mutationSeq: 2n, ino: 3n }
    history.answer(history.request(install(BYTES)), first)
    history.answer(history.request(install(BYTES)), { ...first, unchanged: true })
    expect(brokenBy(history)).toEqual([])
    history.answer(history.request(install(BYTES.subarray(1))), { ...first, unchanged: true })
    expect(brokenBy(history)).toEqual([DiskProperty.REPLIES])
  })
})

test("history.replies: a write that stored less than it was given", () => {
  const history = withFile()
  history.answer(history.request(write(BYTES)), { mutationSeq: 2n, ino: FILE, bytesWritten: 299 })
  expect(brokenBy(history)).toEqual([DiskProperty.REPLIES])
})

describe("history.refusals", () => {
  const refuse = (history: DiskHistory, operation: DiskOperation, errno: ErrnoCode) => {
    history.refuse(history.request(operation), new VfsErrnoError(errno, "refused"))
    return brokenBy(history)
  }

  test("an I/O error needs a disk that failed since the request", () => {
    expect(refuse(withFile(), write(BYTES), Errno.EIO)).toEqual([DiskProperty.REFUSALS])
    const history = withFile()
    const request = history.request(write(BYTES))
    history.diskEvents.onFault!(DiskFaultKind.REFUSED)
    history.refuse(request, new VfsErrnoError(Errno.EIO, "refused"))
    expect(brokenBy(history)).toEqual([])
    // More changes have to wait until those before them are saved.
    expect(refuse(history, write(BYTES), Errno.EIO)).toEqual([])
    history.diskEvents.onLanded!({ commitSequence: 1n, mutationSeq: 1n })
    expect(refuse(history, write(BYTES), Errno.EIO)).toEqual([DiskProperty.REFUSALS])
  })

  test("a sync tries again after each fault", async () => {
    const { volume, driver, history } = await TestVolume.format()
    history.diskEvents.onFault!(DiskFaultKind.REFUSED)
    driver.sync = () => Promise.reject(new VfsErrnoError(Errno.EIO, "refused"))
    await expect(volume.sync()).rejects.toThrow("refused")
    expect(brokenBy(history)).toEqual([DiskProperty.REFUSALS])
  })

  test("a volume that lost a root saves nothing more", () => {
    const history = withFile()
    history.diskEvents.onRootFailed!()
    expect(refuse(history, write(BYTES), Errno.EIO)).toEqual([])
  })

  test("the error of a later mount has another class", () => {
    const errorOf = (errno: ErrnoCode) => Object.assign(new Error("refused"), { errno })
    const history = withFile()
    history.refuse(history.request(rename("b", "a")), errorOf(Errno.ENOENT))
    expect(brokenBy(history)).toEqual([])
    history.refuse(history.request(rename("a", "b")), errorOf(Errno.ENOENT))
    history.blameDisk(errorOf(Errno.EIO), "a sync", 0)
    expect(brokenBy(history)).toEqual([DiskProperty.REFUSALS, DiskProperty.REFUSALS])
  })

  test("a volume that breaks down did not refuse anything", () => {
    const history = withFile()
    history.refuse(history.request(write(BYTES)), new TypeError("not a function"))
    expect(brokenBy(history)).toEqual([DiskProperty.REFUSALS])
  })

  test("a full disk needs a limit", () => {
    expect(refuse(withFile(), write(BYTES), Errno.ENOSPC)).toEqual([DiskProperty.REFUSALS])
    const history = withFile()
    history.opened(0n, true)
    expect(refuse(history, write(BYTES), Errno.ENOSPC)).toEqual([])
  })

  test("the first change of a small volume fits", () => {
    const history = new DiskHistory()
    history.opened(0n, true)
    expect(refuse(history, create("a"), Errno.ENOSPC)).toEqual([DiskProperty.REFUSALS])
  })

  test("only the disk stands in the way of a mount or a sync", () => {
    const history = withFile()
    history.diskEvents.onFault!(DiskFaultKind.REFUSED)
    history.blameDisk(new VfsErrnoError(Errno.EIO, "refused"), "a sync", 0)
    expect(brokenBy(history)).toEqual([])
    history.blameDisk(new VfsErrnoError(Errno.EINVAL, "refused"), "a sync", 0)
    history.blameDisk(new VfsErrnoError(Errno.ENOSPC, "refused"), "a sync", 0)
    expect(brokenBy(history)).toEqual([DiskProperty.REFUSALS, DiskProperty.REFUSALS])
  })

  test("a request under way is a reason only when its change is one", () => {
    const history = withFile()
    const [saving, creating] = [install(BYTES), create("c")].map((each) => history.request(each))
    history.refuse(creating!, new VfsErrnoError(Errno.ENOENT, "refused"))
    history.answer(saving!, { mutationSeq: 2n, ino: 3n })
    expect(brokenBy(history)).toEqual([DiskProperty.REFUSALS])
  })

  test("a request that was overtaken by the change of another", () => {
    const history = withFile()
    const [removing, renaming] = [unlink("a"), rename("a", "b")].map((op) => history.request(op))
    history.refuse(renaming!, new VfsErrnoError(Errno.ENOENT, "refused"))
    history.answer(removing!, { mutationSeq: 2n, ino: FILE })
    expect(brokenBy(history)).toEqual([])
  })

  test("any other error needs a reason in the volume", () => {
    expect(refuse(withFile(), create("b", true), Errno.EEXIST)).toEqual([DiskProperty.REFUSALS])
    expect(refuse(withFile(), create("a", true), Errno.EEXIST)).toEqual([])
    expect(refuse(withFile(), rename("a", "b"), Errno.ENOENT)).toEqual([DiskProperty.REFUSALS])
    expect(refuse(withFile(), rename("b", "a"), Errno.ENOENT)).toEqual([])
  })

  test("a name that has to stay is a reason even for an exchange", () => {
    const exchange = rename("a", "a", { exchange: true, noReplace: true })
    expect(refuse(withFile(), exchange, Errno.EEXIST)).toEqual([])
  })

  test("a file without a name cannot get a new one", () => {
    expect(refuse(withFile(), link("b"), Errno.ENOENT)).toEqual([DiskProperty.REFUSALS])
    const history = withFile()
    history.answer(history.request(unlink("a")), { mutationSeq: 2n, ino: FILE })
    expect(refuse(history, link("b"), Errno.ENOENT)).toEqual([])
  })
})

describe("what the history found while the volume ran", () => {
  const STALE = { commit: 1n, throughMutation: 0n }

  test("a clean volume and its crash show nothing", async () => {
    const volume = await TestVolume.format()
    await volume.create("a")
    await volume.volume.sync()
    expect(await checkLiveVolume(volume.driver, volume.history)).toEqual([])
    expect(await volume.brokenByCrash()).toEqual([])
  })

  test("history.replies: a running volume that dropped a change", async () => {
    const volume = await TestVolume.format()
    await volume.create("a")
    const { history } = volume
    history.answer(history.request(create("b")), { mutationSeq: 2n, ino: 3n })
    const found = await checkLiveVolume(volume.driver, history)
    expect(found.map(({ property }) => property)).toEqual([DiskProperty.REPLIES])
  })

  test("a volume goes back to the last root that landed only after it lost one", async () => {
    let isBroken = false
    const steps: DiskSteps = {
      ...IMMEDIATE_STEPS,
      before: async ({ kind }) =>
        isBroken && kind === DiskStepKind.PUBLISH ? DiskFaultKind.META_WRITE : undefined,
    }
    const volume = await TestVolume.format(steps)
    await volume.create("a")
    await volume.volume.sync()
    await volume.create("b")
    isBroken = true
    await expect(volume.volume.sync()).rejects.toThrow()
    expect(volume.driver.currentMutationSeq()).toBe(1n)
    expect(await checkLiveVolume(volume.driver, volume.history)).toEqual([])
    const sizes = Array.from(volume.history.statesSince(2n), (state) => state.tree().size)
    expect(sizes).toEqual([3, 2])
  })

  test("history.replies: a caller hears of a lost root before the volume says it went back", () => {
    for (const isTold of [true, false]) {
      const history = withFile()
      const asked = history.now()
      history.diskEvents.onRootFailed!()
      if (isTold) history.wentBack()
      history.failedToSave(asked)
      expect(brokenBy(history)).toEqual(isTold ? [] : [DiskProperty.REPLIES])
    }
  })

  test("sync.coverage: a receipt names a commit of an earlier mount that ends before it", () => {
    const history = withFile()
    const landed = history.diskEvents.onLanded!
    landed({ commitSequence: 1n, mutationSeq: 1n })
    history.answer(history.request(create("b")), { mutationSeq: 2n, ino: 3n })
    const root = { commitSequence: 2n, mutationSeq: 2n }
    landed(root)
    const next = history.recovered(history.expectedAt(2n).candidates[0]!, root)
    const receipt = { kind: "durable", volume: "any", throughMutation: 2n }
    next.checkReceipt({ ...receipt, commit: 2n })
    expect(brokenBy(next)).toEqual([])
    next.checkReceipt({ ...receipt, commit: 1n })
    expect(brokenBy(next)).toEqual([DiskProperty.SYNC_COVERAGE])
  })

  test("sync.coverage: a stale receipt also fails the crash after it", async () => {
    const volume = await TestVolume.format()
    await volume.create("a")
    await volume.driver.sync(0n)
    // The disk keeps every change, so nothing but the receipt is wrong.
    volume.history.acknowledge(STALE, 1n)
    expect(await volume.brokenByCrash()).toEqual([DiskProperty.SYNC_COVERAGE])
  })

  test("history.replies: a wrong answer also fails a crash before the first root", async () => {
    const history = withFile()
    const request = history.request(write(BYTES))
    history.answer(request, { mutationSeq: 2n, ino: FILE, bytesWritten: 1 })
    const nothing = await new StepDisk(IMMEDIATE_STEPS).crashImage()
    const { violations } = await checkCrashImage(history, nothing)
    expect(violations.map(({ property }) => property)).toEqual([DiskProperty.REPLIES])
  })
})
