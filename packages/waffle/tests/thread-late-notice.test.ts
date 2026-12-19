import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test"
import {
  ATTACHMENT_DRAIN_MS,
  AttachmentJoins,
} from "../browser/process-broker/spawn-attachments.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { AttachmentPortType } from "../proc/owner/attachment.js"
import { WaitIdOptions, WaitIdType } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  awaitWord,
  bytes,
  DONE,
  GO,
  iovec,
  keep,
  loaded,
  MAIN_COUNT,
  MAIN_IOV,
  PATHS,
  PIPE,
  READ_BUFFER,
  READY,
  ROOT_FD,
  SiblingGuests,
  spawnThread,
  THREAD_COUNT,
  THREAD_IOV,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// The page hears of a guest's pipe on the attachment port of the image that made it. A busy page can
// read that notice long after the image is over. The pipe belongs to the process all the same.

const TEXT = "ready"
/** The first descriptors after the root preopen, which the pipe's ends take. */
const READ_END = ROOT_FD + 1
const WRITE_END = ROOT_FD + 2

const makePipe = [
  `(drop (call $pipe (i32.const ${PIPE})))`,
  iovec(THREAD_IOV, PATHS, TEXT.length),
  keep(
    0,
    `(call $fd_write ${loaded(PIPE + 4)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
  ),
].join("\n")
/** Read the text, close the write end, then read the end of the pipe. */
const readPipe = [
  iovec(MAIN_IOV, READ_BUFFER, 2 * TEXT.length),
  keep(
    1,
    `(call $fd_read (i32.const ${READ_END}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
  ),
  keep(2, `(call $fd_close (i32.const ${WRITE_END}))`),
  keep(
    3,
    `(call $fd_read (i32.const ${READ_END}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
  ),
].join("\n")

let guests: SiblingGuests
let errors: Mock<typeof console.error>
beforeEach(() => {
  guests = new SiblingGuests()
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  await guests.dispose()
  errors.mockRestore()
})
useGlobalWorkerRestore(afterEach)

/** Holds the thread's pipe notice until its stop has waited twice the limit of a process's stop. */
function lateNotice() {
  const channel = new MessageChannel()
  const held = Promise.withResolvers<void>()
  const { drain } = AttachmentJoins.prototype
  const drains = spyOn(AttachmentJoins.prototype, "drain").mockImplementation(function (
    this: AttachmentJoins,
    ...stop
  ) {
    const draining = drain.apply(this, stop)
    // Timers run in the order they are due, so this one always follows the limit's own.
    if (draining) setTimeout(held.resolve, 2 * ATTACHMENT_DRAIN_MS)
    return draining
  })
  // A Worker that outlives its thread is not drained, so the thread's own end counts too.
  const { endThread } = WorkerImage.prototype
  const ends = spyOn(WorkerImage.prototype, "endThread").mockImplementation(function (
    this: WorkerImage,
  ) {
    setTimeout(held.resolve, 2 * ATTACHMENT_DRAIN_MS)
    return endThread.call(this)
  })
  const intercept = (port: MessagePort): MessagePort => {
    let before = Promise.resolve()
    channel.port1.onmessage = ({ data }) => {
      if (data.type === AttachmentPortType.PIPE) before = before.then(() => held.promise)
      void before.then(() => port.postMessage(data))
    }
    return channel.port2
  }
  const restore = () => {
    drains.mockRestore()
    ends.mockRestore()
    channel.port1.close()
  }
  return { intercept, restore }
}

/** Keeps the thread's proof of its end from the page for good. */
function neverEnded(message: unknown) {
  const { type } = message as { type?: unknown }
  return type === WorkerMessageType.THREAD_ENDED ? new Promise<void>(() => {}) : undefined
}

/** What main saw of the pipe, and what the page reported. */
const outcome = () => ({
  answers: guests.answers(4),
  text: guests.textAt(READ_BUFFER, guests.word(MAIN_COUNT)),
  after: guests.word(THREAD_COUNT),
  reports: errors.mock.calls.map(String),
})

test.each([
  { name: "proves its end", proves: true },
  { name: "does not prove its end in time", proves: false },
])(
  "a pipe whose notice arrives late outlives the thread that made it, which $name",
  async ({ proves }) => {
    const notice = lateNotice()
    try {
      const main = [bytes(PATHS, TEXT), awaitWord(GO), spawnThread(), awaitWord(DONE), readPipe]
      const command = await guests.start(await threaded(main.join("\n"), makePipe))
      guests.workers.interceptAttachments = notice.intercept
      if (!proves) guests.workers.hold = neverEnded
      await eventually(() => guests.workers.memories.size, 1)
      guests.workers.signal(GO)
      expect((await guests.program.settled(command)).exit).toMatchObject({ code: 0 })
      expect(outcome()).toEqual({ answers: [0, 0, 0, 0], text: TEXT, after: 0, reports: [] })
    } finally {
      notice.restore()
    }
  },
  TEST_CAP_MS,
)

test(
  "a notice that never arrives is given up when the Worker stops, also for an earlier thread",
  async () => {
    const opened = spyOn(AttachmentJoins.prototype, "open")
    try {
      const clear = `(i32.atomic.store (i32.const ${DONE}) (i32.const 0))`
      const main = [bytes(PATHS, TEXT), awaitWord(GO)].concat(
        [spawnThread(), awaitWord(DONE), clear, awaitWord(READY)],
        [spawnThread(), awaitWord(DONE)],
      )
      const command = await guests.start(await threaded(main.join("\n"), makePipe))
      // The lost messages: nothing of this port reaches the page.
      guests.workers.interceptAttachments = () => new MessageChannel().port2
      await eventually(() => guests.workers.memories.size, 1)
      guests.workers.signal(GO)
      const service = await guests.program.runtime.processes()
      await eventually(() => guests.workers.launches.length, 1)
      const { worker } = guests.workers.launches[0]!
      await eventually(() => service.isIdleWorker(worker), true)
      guests.workers.signal(READY)
      expect((await guests.program.settled(command)).exit).toMatchObject({ code: 0 })
      expect(guests.workers.launches.map((launch) => launch.worker)).toEqual([worker, worker])
      const joins = opened.mock.contexts[0] as AttachmentJoins
      await eventually(() => joins.size, 0)
    } finally {
      opened.mockRestore()
    }
  },
  TEST_CAP_MS,
)

const CHILD = "/bin/child"
const REQUEST = 512
const WAITED = 256
const CANNOT_SPAWN = 10
const CANNOT_WAIT = 11

/** Starts the child, and collects it as soon as it exited. */
async function collectingParent() {
  const fds = [{ parent: 1, child: 1 }]
  const request = { executable: CHILD, argv: [CHILD], env: {}, cwd: "/", job: -1, pgroup: 0, fds }
  const json = JSON.stringify(request)
  return compileWat(
    "collecting-parent",
    `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start") (local $child i32)
        ${bytes(REQUEST, json)}
        (local.set $child (call $spawn (i32.const ${REQUEST}) (i32.const ${json.length})))
        (if (i32.le_s (local.get $child) (i32.const 0))
          (then (call $proc_exit (i32.const ${CANNOT_SPAWN}))))
        (if (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $child)
              (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${WAITED}))
          (then (call $proc_exit (i32.const ${CANNOT_WAIT}))))))`,
  )
}

test(
  "a process whose parent collects it ends its thread's wait for a notice that never comes",
  async () => {
    const source = await threaded(
      [awaitWord(GO), spawnThread(), awaitWord(DONE)].join("\n"),
      makePipe,
    )
    const child = { path: CHILD, source: async () => source }
    const command = await guests.start(await collectingParent(), [child])
    // Nothing of this port reaches the page.
    guests.workers.interceptAttachments = () => new MessageChannel().port2
    await eventually(() => guests.workers.memories.size, 1)
    guests.workers.signal(GO)
    expect((await guests.program.settled(command)).exit).toMatchObject({ code: 0 })
    expect(errors.mock.calls.map(String)).toEqual([])
  },
  TEST_CAP_MS,
)
