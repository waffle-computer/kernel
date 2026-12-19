import { expect, test } from "bun:test"
import { ServedPipes } from "../browser/process-broker/pipes/served.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js"
import { PipeController } from "../proc/pipes.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import type { EndpointRetirement } from "../vfs/kernel/endpoint-holds.js"
import { FsContextTable, SharedSlotTableWriter, slotTableByteLength } from "../vfs/kernel/index.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import {
  KernelRequestType,
  PipeRingEventType,
  type KernelWorkerNotification,
  type PageAnswer,
} from "../vfs/worker/protocol.js"
import { SocketTransfers } from "../vfs/worker/socket-transfers.js"

// The kernel asks the page to map a pipe for a copy or to release a reference directly.
// Only a reply that the pipe is absent means there is nothing to hold or release.
// Each request depends on its own answer, even if a previous request failed.

const PARENT = 10
/** A retired context's key is not used again, so each child has its own. */
const CHILD = { contextKey: 11, pid: 77 }
const SECOND = { contextKey: 12, pid: 78 }
const RECEIVER = { contextKey: 13, pid: 79 }
const SLOT_CAPACITY = 16
const BATCH = "batch"

const FAILED: PageAnswer = { ok: false, error: { message: "no memory", errno: Errno.ENOMEM } }
const GONE: PageAnswer = { ok: true, value: undefined }

/** Holds whose releases a test can wait for, since an ordinary close does not. */
class AwaitedHolds extends KernelEndpointHolds {
  private releases: Promise<void>[] = []

  override retire(retirement: EndpointRetirement): Promise<void> {
    const release = super.retire(retirement)
    this.releases.push(release)
    return release
  }

  /** How each release so far ended. */
  settled(): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled(this.releases.splice(0))
  }
}

const slotTable = () =>
  new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(SLOT_CAPACITY)))

/** A parent with both ends of a real pipe, and a page that gives `answers` before it serves it. */
async function parentWithPipe(answers: PageAnswer[]) {
  const controller = new PipeController({ capacity: 8 })
  const handle = controller.sharedHandle()
  const pipe = new SharedPipe(handle)
  const faults: string[] = []
  const emit = () => (event: KernelWorkerNotification) => {
    if (event.type === PipeRingEventType.FAULT) faults.push(event.message)
    if (event.type !== PipeRingEventType.REQUEST && event.type !== PipeRingEventType.RELEASE_END)
      return
    const answer = answers.shift()
    if (!answer && event.type === PipeRingEventType.RELEASE_END) pipe.release(event.reservation)
    const value = event.type === PipeRingEventType.REQUEST ? handle : true
    queueMicrotask(() => page.answered(event.request, answer ?? { ok: true, value }))
  }
  const page = new PageRequests(emit)
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" })
  const holds = new AwaitedHolds(emit, () => true, page)
  holds.serve()
  const table = new FsContextTable(engine, { endpointHolds: holds })
  const parent = table.createProcess({
    contextKey: PARENT,
    caller: ROOT_CALLER,
    task: { taskPid: PARENT },
    slotTable: slotTable(),
  })
  const held = (direction: PipeDirection) => {
    const { pipeId, pid, slot, incarnation } = pipe.reserve(PARENT, direction)
    return { ring: { pipeId, pid, slot, incarnation, directoryWake: false }, installer: PARENT }
  }
  const fds = parent.fds.installPipe({
    cloexec: false,
    readBase: RIGHT_FD_READ,
    writeBase: RIGHT_FD_WRITE,
    rings: [held(PipeDirection.READ), held(PipeDirection.WRITE)],
  })
  const fork = ({ contextKey, pid }: typeof CHILD) =>
    table.stageContext({
      parentContextKey: PARENT,
      childContextKey: contextKey,
      task: { taskPid: pid },
      dropCloexec: false,
      forkSnapshot: true,
      port: 0,
    })
  /** Whether `pid` holds the read end and the write end. */
  const ends = (pid: number) =>
    [PipeDirection.READ, PipeDirection.WRITE].map((mode) => pipe.holderPresent(pid, mode))
  /** Close both ends of the parent, and wait for their releases. */
  const closeParent = () => {
    for (const fd of fds) parent.fds.close(fd)
    return holds.settled()
  }
  return { controller, engine, holds, table, parent, fds, fork, ends, closeParent, faults }
}

type Fixture = Awaited<ReturnType<typeof parentWithPipe>>

const BOTH = [true, true]
const NEITHER = [false, false]
const RELEASED = { status: "fulfilled", value: undefined } as const

/** Closing the parent's ends releases them, whatever the page answered before. */
async function expectParentReleases({ ends, closeParent, faults }: Fixture) {
  expect(ends(PARENT)).toEqual(BOTH)
  expect(await closeParent()).toEqual([RELEASED, RELEASED])
  expect(ends(PARENT)).toEqual(NEITHER)
  expect(faults).toEqual([])
}

/** The page serves the pipe by now, so a new copy holds both ends and releases them. */
async function expectCopyOfBothEnds({ table, holds, fork, ends }: Fixture) {
  const copy = await fork(SECOND)
  expect(copy.forkSlots).toHaveLength(2)
  expect(ends(SECOND.pid)).toEqual(BOTH)
  await table.retireContext(SECOND.contextKey)
  await holds.settled()
  expect(ends(SECOND.pid)).toEqual(NEITHER)
}

/** Send both of the parent's ends to another process, as `SCM_RIGHTS` does, and end it. */
async function expectTransferOfBothEnds({ engine, holds, table, parent, fds, ends }: Fixture) {
  const receiver = table.createProcess({
    contextKey: RECEIVER.contextKey,
    caller: { ...ROOT_CALLER, contextKey: RECEIVER.contextKey },
    task: { taskPid: RECEIVER.pid },
    slotTable: slotTable(),
  })
  const transfers = new SocketTransfers(table, holds, {} as never, {} as never, engine)
  await transfers.dispatch({
    type: KernelRequestType.RETAIN_TRANSFER_FDS,
    id: 1,
    params: {
      token: BATCH,
      source: {
        context: { contextKey: PARENT, contextIncarnation: parent.incarnation },
        slots: fds.map((fd) => ({
          fd,
          slotIncarnation: parent.fds.require(fd).slotIncarnation,
        })),
      },
    },
  })
  await transfers.dispatch({
    type: KernelRequestType.INSTALL_RECEIVED_FDS,
    id: 2,
    params: {
      token: BATCH,
      transaction: "receive",
      capacity: 2,
      cloexec: false,
      context: { contextKey: RECEIVER.contextKey, contextIncarnation: receiver.incarnation },
    },
  })
  await transfers.dispatch({
    type: KernelRequestType.RELEASE_TRANSFER_FDS,
    id: 3,
    params: BATCH,
  })
  expect(receiver.fds.listEntries()).toHaveLength(2)
  expect(ends(KERNEL_FIFO_HOLDER_PID)).toEqual(BOTH)
  await table.retireContext(RECEIVER.contextKey)
  await holds.settled()
  expect(ends(KERNEL_FIFO_HOLDER_PID)).toEqual(NEITHER)
}

test("a page that cannot map a pipe fails the copy, and a later copy holds both ends", async () => {
  // The first end that fails stops the copy, so the kernel does not ask for the other one.
  const answers = [FAILED]
  const fixture = await parentWithPipe(answers)
  const { controller, table, fork, ends } = fixture
  try {
    await expect(fork(CHILD)).rejects.toMatchObject({ errno: Errno.ENOMEM })
    expect(answers).toEqual([])
    expect(table.getProcess(CHILD.contextKey)).toBeUndefined()
    expect(ends(CHILD.pid)).toEqual(NEITHER)
    await expectCopyOfBothEnds(fixture)
    await expectParentReleases(fixture)
  } finally {
    controller.dispose()
  }
})

// A refusal is not kept, so the kernel asks once for each end.
test.each([
  ["copy", expectCopyOfBothEnds],
  ["transfer", expectTransferOfBothEnds],
])("after a copy without a pipe the page did not have, a %s holds both ends", async (_, next) => {
  const answers = [GONE, GONE]
  const fixture = await parentWithPipe(answers)
  const { controller, table, fork, ends } = fixture
  try {
    const copy = await fork(CHILD)
    expect(answers).toEqual([])
    expect(copy.forkSlots).toEqual([])
    expect(table.getProcess(CHILD.contextKey)!.fds.listEntries()).toEqual([])
    expect(ends(CHILD.pid)).toEqual(NEITHER)
    await table.retireContext(CHILD.contextKey)
    await next(fixture)
    await expectParentReleases(fixture)
  } finally {
    controller.dispose()
  }
})

test("a copy that gets only one end of a pipe leaves the parent both to release", async () => {
  const answers = [GONE]
  const fixture = await parentWithPipe(answers)
  const { controller, table, holds, fork, ends } = fixture
  try {
    const copy = await fork(CHILD)
    expect(answers).toEqual([])
    expect(copy.forkSlots).toHaveLength(1)
    expect(ends(CHILD.pid)).toEqual([false, true])
    await table.retireContext(CHILD.contextKey)
    await holds.settled()
    expect(ends(CHILD.pid)).toEqual(NEITHER)
    await expectParentReleases(fixture)
  } finally {
    controller.dispose()
  }
})

test("closing the ends of a pipe the page never has releases nothing and is no fault", async () => {
  // Each end takes its own lookup during the copy and its own release at close.
  const answers = [GONE, GONE, GONE, GONE]
  const { controller, holds, fork, closeParent, faults } = await parentWithPipe(answers)
  try {
    expect((await fork(CHILD)).forkSlots).toEqual([])
    expect(await closeParent()).toEqual([RELEASED, RELEASED])
    expect(answers).toEqual([])
    expect((await holds.server()).mapped).toBe(0)
    expect(faults).toEqual([])
  } finally {
    controller.dispose()
  }
})

test.each([
  { errno: Errno.ENOMEM, message: "no memory" },
  { errno: Errno.ENOTSUP, message: "The pipe belongs to another root" },
])("a rejected release reports %p and the other end still goes", async (error) => {
  const answers: PageAnswer[] = [{ ok: false, error }]
  const { controller, fds, parent, holds, ends, faults } = await parentWithPipe(answers)
  try {
    const [read, write] = fds
    parent.fds.close(read)
    const [failed] = await holds.settled()
    expect(failed).toMatchObject({
      status: "rejected",
      reason: { name: "PipeRingFault", cause: error },
    })
    expect(faults).toHaveLength(1)
    expect(faults[0]).toContain(`leaked: ${error.message}`)
    parent.fds.close(write)
    expect(await holds.settled()).toEqual([RELEASED])
    expect(ends(PARENT)).toEqual([true, false])
    expect(faults).toHaveLength(1)
  } finally {
    controller.dispose()
  }
})

test("the page tells a pipe of another root from one it does not have", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    const handle = controller.sharedHandle()
    const served = new ServedPipes(
      {
        sharedHandle: (id) => (id === handle.id ? handle : undefined),
        rootOf: (id) => (id === handle.id ? PARENT : undefined),
        release: (reservation) => controller.release(reservation),
      },
      { rootOf: (context) => context, noticesArrived: () => true },
    )
    expect(await served.sharedHandle(handle.id, PARENT)).toBe(handle)
    expect(await served.sharedHandle("gone", PARENT)).toBeUndefined()
    await expect(served.sharedHandle(handle.id, CHILD.contextKey)).rejects.toMatchObject({
      errno: Errno.ENOTSUP,
    })
  } finally {
    controller.dispose()
  }
})
