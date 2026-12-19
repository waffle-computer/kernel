import { expect, test } from "bun:test"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController } from "../proc/pipes.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { FsContextTable, SharedSlotTableWriter, slotTableByteLength } from "../vfs/kernel/index.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import {
  PipeRingEventType,
  type KernelWorkerNotification,
  type PageAnswer,
} from "../vfs/worker/protocol.js"

// A child's references on its parent's pipe ends need the pipe's memory, which the kernel asks the
// page for. The page can fail to answer, or answer that it has no such pipe. Only the second means
// that the pipe is gone, so only then may a child go without the end.

const PARENT = 10
/** A retired context's key is not used again, so a second child has its own. */
const CHILD = { contextKey: 11, pid: 77 }
const SECOND = { contextKey: 12, pid: 78 }
const SLOT_CAPACITY = 16
const RELEASE_HANG_CAP_MS = 4_000

const FAILED: PageAnswer = { ok: false, error: { message: "no memory", errno: Errno.ENOMEM } }
const GONE: PageAnswer = { ok: true, value: undefined }

/** A parent with both ends of a real pipe, and a page that gives `answers` before it serves it. */
async function parentWithPipe(answers: PageAnswer[]) {
  const controller = new PipeController({ capacity: 8 })
  const handle = controller.sharedHandle()
  const pipe = new SharedPipe(handle)
  const faults: string[] = []
  const emit = () => (event: KernelWorkerNotification) => {
    if (event.type === PipeRingEventType.FAULT) faults.push(event.message)
    if (event.type !== PipeRingEventType.REQUEST) return
    const answer = answers.shift() ?? { ok: true, value: handle }
    queueMicrotask(() => page.answered(event.request, answer))
  }
  const page = new PageRequests(emit)
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o755 }), type: "tmpfs" })
  const endpointHolds = new KernelEndpointHolds(emit, () => true, page)
  endpointHolds.serve()
  const table = new FsContextTable(engine, { endpointHolds })
  const parent = table.createProcess({
    contextKey: PARENT,
    caller: ROOT_CALLER,
    task: { taskPid: PARENT },
    slotTable: new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(SLOT_CAPACITY))),
  })
  const held = (direction: PipeDirection) => {
    const { pipeId, pid, slot, incarnation } = pipe.reserve(PARENT, direction)
    return { ring: { pipeId, pid, slot, incarnation, directoryWake: false }, installer: PARENT }
  }
  parent.fds.installPipe({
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
  return { controller, pipe, table, fork, faults }
}

function ends(pipe: SharedPipe, pid: number): boolean[] {
  return [PipeDirection.READ, PipeDirection.WRITE].map((mode) => pipe.holderPresent(pid, mode))
}

/**
 * Closes release a process's references without waiting for them, since the kernel first maps the
 * pipe again. Returns what is still held once nothing is, or at the cap.
 */
async function endsAfterRelease(pipe: SharedPipe, pid: number): Promise<boolean[]> {
  const cap = Date.now() + RELEASE_HANG_CAP_MS
  while (ends(pipe, pid).includes(true) && Date.now() < cap) await Bun.sleep(1)
  return ends(pipe, pid)
}

/** The page serves the pipe by now, so a new copy and the parent itself hold and release it. */
async function expectBothEndsInLaterCopy({
  pipe,
  table,
  fork,
  faults,
}: Awaited<ReturnType<typeof parentWithPipe>>) {
  const copy = await fork(SECOND)
  expect(copy.forkSlots).toHaveLength(2)
  expect(ends(pipe, SECOND.pid)).toEqual([true, true])
  await table.retireContext(SECOND.contextKey)
  expect(await endsAfterRelease(pipe, SECOND.pid)).toEqual([false, false])
  expect(ends(pipe, PARENT)).toEqual([true, true])
  const parent = table.getProcess(PARENT)!
  for (const { fd } of parent.fds.listEntries()) parent.fds.close(fd)
  expect(await endsAfterRelease(pipe, PARENT)).toEqual([false, false])
  expect(faults).toEqual([])
}

test("a page that cannot map a pipe fails the copy, and a later copy holds both ends", async () => {
  // The first end that fails stops the copy, so the kernel does not ask for the other one.
  const answers = [FAILED]
  const fixture = await parentWithPipe(answers)
  const { controller, pipe, table, fork } = fixture
  try {
    await expect(fork(CHILD)).rejects.toMatchObject({ errno: Errno.ENOMEM })
    expect(answers).toEqual([])
    expect(table.getProcess(CHILD.contextKey)).toBeUndefined()
    expect(ends(pipe, CHILD.pid)).toEqual([false, false])
    expect(ends(pipe, PARENT)).toEqual([true, true])
    await expectBothEndsInLaterCopy(fixture)
  } finally {
    controller.dispose()
  }
})

test("a copy goes without a pipe the page does not have, and a later copy holds both ends", async () => {
  // A refusal is not kept, so the kernel asks once for each end.
  const answers = [GONE, GONE]
  const fixture = await parentWithPipe(answers)
  const { controller, pipe, table, fork } = fixture
  try {
    const copy = await fork(CHILD)
    expect(answers).toEqual([])
    expect(copy.forkSlots).toEqual([])
    expect(table.getProcess(CHILD.contextKey)!.fds.listEntries()).toEqual([])
    expect(ends(pipe, CHILD.pid)).toEqual([false, false])
    expect(ends(pipe, PARENT)).toEqual([true, true])
    await table.retireContext(CHILD.contextKey)
    await expectBothEndsInLaterCopy(fixture)
  } finally {
    controller.dispose()
  }
})
