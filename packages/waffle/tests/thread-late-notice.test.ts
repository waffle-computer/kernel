import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test"
import {
  ATTACHMENT_DRAIN_MS,
  AttachmentJoins,
} from "../browser/process-broker/spawn-attachments.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { AttachmentPortType } from "../proc/owner/attachment.js"
import type { PackageProgram } from "../programs/index.js"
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
  NEVER,
  PATHS,
  PIPE,
  READ_BUFFER,
  READY,
  ROOT_FD,
  set,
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
const AFTER = "/bin/after"
const REQUEST = 3072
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

const exec = JSON.stringify({
  executable: AFTER,
  argv: [AFTER],
  env: {},
  cwd: "/",
  exactDescriptors: true,
})
const replaceProcess = [
  bytes(REQUEST, exec),
  `(call $proc_exit (call $exec (i32.const ${REQUEST}) (i32.const ${exec.length})))`,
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

/** Holds an image's pipe notice until its stop has waited twice the limit of a process's stop. */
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

function expectWholePipe() {
  expect(guests.answers(4)).toEqual([0, 0, 0, 0])
  expect(guests.textAt(READ_BUFFER, guests.word(MAIN_COUNT))).toBe(TEXT)
  expect(guests.word(THREAD_COUNT)).toBe(0)
  expect(errors.mock.calls).toEqual([])
}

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
      expectWholePipe()
    } finally {
      notice.restore()
    }
  },
  TEST_CAP_MS,
)

/** The successor reports through its exit code: its memory is its own. */
const REFUSED = 90
const successor = async (): Promise<PackageProgram> => {
  const source = await threaded(
    [
      iovec(MAIN_IOV, READ_BUFFER, 2 * TEXT.length),
      `(if (call $fd_read (i32.const ${READ_END}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))
        (then (call $proc_exit (i32.const ${REFUSED}))))`,
      `(call $proc_exit ${loaded(MAIN_COUNT)})`,
    ].join("\n"),
    "",
  )
  return { path: AFTER, source: async () => source }
}

test.each([
  {
    name: "a thread",
    main: [bytes(PATHS, TEXT), awaitWord(GO), spawnThread(), awaitWord(READY), replaceProcess],
    thread: [makePipe, set(READY), awaitWord(NEVER)],
    mainMakes: false,
  },
  {
    name: "the main thread",
    main: [bytes(PATHS, TEXT), awaitWord(GO), makePipe, spawnThread(), awaitWord(NEVER)],
    thread: [replaceProcess],
    mainMakes: true,
  },
])(
  "a pipe whose notice arrives late outlives $name that made it when another one calls exec",
  async ({ main, thread, mainMakes }) => {
    const notice = lateNotice()
    try {
      const source = await threaded(main.join("\n"), thread.join("\n"))
      const starting = guests.start(source, [await successor()])
      if (mainMakes) guests.workers.interceptMainAttachments = notice.intercept
      else guests.workers.interceptAttachments = notice.intercept
      const command = await starting
      await eventually(() => guests.workers.memories.size, 1)
      guests.workers.signal(GO)
      expect((await guests.program.settled(command)).exit).toMatchObject({ code: TEXT.length })
      expect(errors.mock.calls).toEqual([])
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
