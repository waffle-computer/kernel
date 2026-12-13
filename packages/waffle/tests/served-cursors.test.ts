import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { PipeController } from "../proc/pipes.js"
import { CellKind } from "../core/relay/description-cell.js"
import { afterEach, expect, test } from "bun:test"
import type { NoticeWaitsHost } from "../browser/process-broker/notice-waits.js"
import { ServedCells } from "../browser/process-broker/served-cells.js"
import {
  ATTACHMENT_DRAIN_MS,
  AttachmentJoins,
} from "../browser/process-broker/spawn-attachments.js"
import { OwnerAttachmentPort, type AttachmentPortMessage } from "../proc/owner/attachment.js"
import { eventually } from "./fixtures/relay-lanes.js"

const HANG = Symbol("hang")
/** Generous: it only turns a hang into a failure. */
const HANG_CAP_MS = 5_000

function settled<T>(promise: Promise<T>): Promise<T | typeof HANG> {
  return Promise.race([
    promise,
    new Promise<typeof HANG>((r) => setTimeout(() => r(HANG), HANG_CAP_MS)),
  ])
}

// The page keeps the synthetic-file offset cells guests post on their images' attachment ports,
// and serves them to the fs kernel by id until the kernel says their descriptions are gone.

const ROOT = 1
const OTHER_ROOT = 2
/** The fs contexts that installed descriptions, one in each root. */
const INSTALLER = 11
const OTHER_INSTALLER = 12
const ROOTS = new Map([
  [INSTALLER, ROOT],
  [OTHER_INSTALLER, OTHER_ROOT],
])
const cell = () => new SharedArrayBuffer(8)

/** The page's cells, with every root's images still owing notices unless `host` says otherwise. */
function offset<T extends ArrayBufferLike>(buffer: T) {
  return { kind: CellKind.OFFSET, buffer }
}

function servedCursors(host: Partial<NoticeWaitsHost> = {}): ServedCells {
  return new ServedCells({
    rootOf: (contextKey) => ROOTS.get(contextKey),
    noticesArrived: () => false,
    ...host,
  })
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

test("a posted cell is served by its id, and the first post of an id wins", async () => {
  const cursors = servedCursors()
  const first = cell()
  cursors.post(ROOT, "a", offset(first))
  cursors.post(OTHER_ROOT, "a", offset(cell()))
  expect(await cursors.cell("a", INSTALLER)).toBe(first)
  expect(cursors.size).toBe(1)
})

test("the page refuses a post that is not one offset cell", () => {
  const cursors = servedCursors()
  cursors.post(ROOT, "plain", offset(new ArrayBuffer(8)))
  cursors.post(ROOT, "wide", offset(new SharedArrayBuffer(16)))
  cursors.post(ROOT, 7, offset(cell()))
  cursors.post(ROOT, "flags", { kind: CellKind.PIPE_FLAGS, buffer: cell() })
  cursors.post(ROOT, "kind", { kind: "unknown", buffer: new SharedArrayBuffer(4) })
  cursors.post(ROOT, "offset", offset(new SharedArrayBuffer(4)))
  expect(cursors.size).toBe(0)
})

test("a request before the post waits for it, and a release answers a waiting request", async () => {
  const cursors = servedCursors()
  const posted = cell()
  const early = cursors.cell("late", INSTALLER)
  cursors.post(ROOT, "late", offset(posted))
  expect(await early).toBe(posted)

  const never = cursors.cell("gone", INSTALLER)
  cursors.released("gone")
  expect(await never).toBeUndefined()
  cursors.released("late")
  expect(cursors.size).toBe(0)
})

test("a root's retirement drops only the cells its guests posted", async () => {
  const cursors = servedCursors()
  const kept = cell()
  cursors.post(ROOT, "mine", offset(cell()))
  cursors.post(OTHER_ROOT, "theirs", offset(kept))
  cursors.rootRetired(ROOT)
  expect(cursors.size).toBe(1)
  expect(await cursors.cell("theirs", OTHER_INSTALLER)).toBe(kept)
})

test("a guest's cursor post on its attachment port reaches the page under the image's root", async () => {
  const cursors = servedCursors()
  let rootLive = true
  let noticed = false
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => rootLive,
    postCell: (rootPid, cellId, posted) => cursors.post(rootPid, cellId, posted),
    forward() {},
    announced: () => 0,
    attached: () => 0,
    published: () => 0,
    settlePorts() {},
    receivedPipe: () => {
      noticed = true
    },
    report: (error) => {
      throw error
    },
  })
  const channel = new MessageChannel()
  cleanups.push(() => {
    joins.releaseAll(new Error("test over"))
    channel.port2.close()
  })
  joins.open(7, ROOT, channel.port1)
  const guest = new OwnerAttachmentPort(
    { postMessage: (message: AttachmentPortMessage) => channel.port2.postMessage(message) },
    () => {},
  )
  const posted = cell()
  const id = guest.cells.post(offset(posted))
  const other = guest.cells.post(offset(cell()))
  expect(id).not.toBe(other)
  // The page serves the same memory the guest's cell is.
  const served = await cursors.cell(id, INSTALLER)
  new BigInt64Array(posted)[0] = 42n
  expect(new BigInt64Array(served!)[0]).toBe(42n)
  await eventually(() => cursors.size, 2)
  cursors.rootRetired(ROOT)
  expect(cursors.size).toBe(0)

  // Once the image's root is released, a post is not kept. The pipe notice after it orders the
  // check: the join handles the port's messages in order.
  rootLive = false
  guest.cells.post(offset(cell()))
  channel.port2.postMessage({ type: "pipe", handle: {} } satisfies AttachmentPortMessage)
  await eventually(() => noticed, true)
  expect(cursors.size).toBe(0)
})

test("a post that arrives after its description's release is dropped on arrival", async () => {
  const cursors = servedCursors()
  cursors.released("late")
  expect(cursors.releasedEarly).toBe(1)
  cursors.post(ROOT, "late", offset(cell()))
  expect(cursors.size).toBe(0)
  expect(cursors.releasedEarly).toBe(0)
})

test("a request for a cell its root retired with is answered by the description's release", async () => {
  const cursors = servedCursors()
  cursors.post(ROOT, "mine", offset(cell()))
  cursors.rootRetired(ROOT)
  expect(cursors.size).toBe(0)
  const late = cursors.cell("mine", INSTALLER)
  cursors.released("mine")
  expect(await settled(late)).toBeUndefined()
  // The id is remembered only until the next root retires.
  cursors.rootRetired(OTHER_ROOT)
  expect(cursors.releasedEarly).toBe(0)
})

test("a refused install's withdrawal drops its cell", () => {
  const cursors = servedCursors()
  cursors.post(ROOT, "refused", offset(cell()))
  cursors.withdrawn("refused")
  cursors.withdrawn(7)
  expect(cursors.size).toBe(0)
  expect(cursors.releasedEarly).toBe(0)
})

test("a cell another root posted is not served for a description this root installed", async () => {
  const cursors = servedCursors()
  cursors.post(OTHER_ROOT, "theirs", offset(cell()))
  expect(await settled(cursors.cell("theirs", INSTALLER))).toBeUndefined()
})

test("a waiting request refuses a cell another root posts for its id", async () => {
  const cursors = servedCursors()
  const request = cursors.cell("forged", INSTALLER)
  cursors.post(OTHER_ROOT, "forged", offset(cell()))
  expect(await settled(request)).toBeUndefined()
  // The cell stays the other root's: a request of that root is served it.
  expect(await settled(cursors.cell("forged", OTHER_INSTALLER))).toBeInstanceOf(SharedArrayBuffer)
})

test("a posted cell still serves once the process that installed it is gone", async () => {
  const cursors = servedCursors({ rootOf: () => undefined })
  const posted = cell()
  cursors.post(ROOT, "mine", offset(posted))
  expect(await settled(cursors.cell("mine", INSTALLER))).toBe(posted)
})

test("with its installer gone, a request waits until no root's image owes a notice", async () => {
  let arrived = false
  const asked: (number | undefined)[] = []
  const cursors = servedCursors({
    rootOf: () => undefined,
    noticesArrived: (rootPid) => {
      asked.push(rootPid)
      return arrived
    },
  })
  const request = cursors.cell("unknown", INSTALLER)
  arrived = true
  cursors.noticed(OTHER_ROOT)
  expect(await settled(request)).toBeUndefined()
  expect(new Set(asked)).toEqual(new Set([undefined]))
})

const KEY = 7
const SIBLING_KEY = 8
const DRAIN_CAP_MS = 5_000

interface Image {
  readonly guest: OwnerAttachmentPort
  /** Hold the image's messages back from the page, as a page busy past the drain cap does. */
  hold(): void
  /** Hand the held messages to the page. */
  deliver(): void
}

interface Images {
  readonly joins: AttachmentJoins
  readonly cursors: ServedCells
  readonly forwarded: number[]
  readonly withdrawn: unknown[]
  /** Image `key` of root `rootPid`, whose guest counts its notices on its lane. */
  open(key: number, rootPid?: number): Image
}

/** The page's join for the root's images, wired to its cells as the process broker wires them. */
function images(): Images {
  const announced = new Map<number, number>()
  const forwarded: number[] = []
  const withdrawn: unknown[] = []
  // The cells ask the joins only once an image is open.
  const cursors = servedCursors({ noticesArrived: (rootPid) => joins.noticesArrived(rootPid) })
  const joins = new AttachmentJoins({
    attachPipe: () => "accepted",
    rootLive: () => true,
    postCell: (rootPid, cellId, posted) => cursors.post(rootPid, cellId, posted),
    withdrawCell: (cellId) => {
      withdrawn.push(cellId)
      cursors.withdrawn(cellId)
    },
    noticed: (rootPid) => cursors.noticed(rootPid),
    forward: (_image, seq) => forwarded.push(seq),
    announced: (key) => announced.get(key) ?? 0,
    attached: () => 0,
    published: () => 0,
    settlePorts() {},
    report: (error) => {
      throw error
    },
  })
  cleanups.push(() => joins.releaseAll(new Error("test over")))
  const open = (key: number, rootPid = ROOT): Image => {
    const channel = new MessageChannel()
    cleanups.push(() => channel.port2.close())
    joins.open(key, rootPid, channel.port1)
    let held: AttachmentPortMessage[] | undefined
    const send = (message: AttachmentPortMessage) => {
      if (held) held.push(message)
      else channel.port2.postMessage(message)
    }
    const guest = new OwnerAttachmentPort({ postMessage: send }, () =>
      announced.set(key, (announced.get(key) ?? 0) + 1),
    )
    const hold = () => {
      held = []
    }
    const deliver = () => {
      const messages = held ?? []
      held = undefined
      for (const message of messages) channel.port2.postMessage(message)
    }
    return { guest, hold, deliver }
  }
  return { joins, cursors, forwarded, withdrawn, open }
}

/** The image stopped: its Worker ended, and the owner and the stop both settled. */
function stopped(joins: AttachmentJoins, key: number): void {
  joins.terminated(key)
  joins.stopSettled(key)
  joins.ownerSettled(key)
}

test("an image's stop or exec waits for the cursor post it counted, so the post is not lost", async () => {
  // Exec and stop both drain the image's counted notices before its Worker is terminated.
  const { joins, cursors, forwarded, open } = images()
  const { guest } = open(KEY)
  const posted = cell()
  const id = guest.cells.post(offset(posted))
  const drain = joins.drain(KEY, DRAIN_CAP_MS)
  expect(drain).toBeDefined()
  expect(await settled(drain!)).toBeUndefined()
  joins.terminated(KEY)
  const served = await settled(cursors.cell(id, INSTALLER))
  // The page serves the memory the guest's cell is.
  new BigInt64Array(posted)[0] = 9n
  expect(new BigInt64Array(served as SharedArrayBuffer)[0]).toBe(9n)
  // The owner's pipe fence sees every counted notice dispatched.
  expect(forwarded).toEqual([1])
})

test("a refused install's withdrawal is counted and drained as its post was", async () => {
  const { joins, cursors, forwarded, withdrawn, open } = images()
  const { guest } = open(KEY)
  const id = guest.cells.post(offset(cell()))
  guest.cells.withdraw(id)
  const drain = joins.drain(KEY, DRAIN_CAP_MS)
  expect(drain).toBeDefined()
  await settled(drain!)
  expect(withdrawn).toEqual([id])
  expect(forwarded).toEqual([1, 2])
  expect(cursors.size).toBe(0)
})

test("a lane killed between its post and its install leaves nothing once its root retires", async () => {
  const { joins, cursors, open } = images()
  const { guest } = open(KEY)
  // The post went out; the lane was killed before it installed the slot, so the kernel never
  // learns the id and never releases it. A release of another description arrived early too.
  const id = guest.cells.post(offset(cell()))
  cursors.released("early")
  const drain = joins.drain(KEY, DRAIN_CAP_MS)
  await settled(drain!)
  joins.terminated(KEY)
  expect(cursors.size).toBe(1)
  cursors.rootRetired(ROOT)
  expect(cursors.size).toBe(0)
  expect(cursors.releasedEarly).toBe(0)
  // Nothing of it is served again, and nothing waits for it.
  expect(await settled(cursors.cell(id, INSTALLER))).toBeUndefined()
})

test("a post lost when its image's capped drain gave up fails its requests instead of hanging", async () => {
  const { joins, cursors, open } = images()
  const image = open(KEY)
  image.hold()
  const id = image.guest.cells.post(offset(cell()))
  // A relayed operation asks for the cell while the post is in flight: it waits.
  const early = cursors.cell(id, INSTALLER)
  // The production cap passes with the post still held, and the join releases without it.
  await joins.drain(KEY, ATTACHMENT_DRAIN_MS)
  stopped(joins, KEY)
  expect(joins.has(KEY)).toBe(false)
  expect(await settled(early)).toBeUndefined()
  // Nothing of the root is in flight now, so a later request is answered at once.
  expect(await settled(cursors.cell(id, INSTALLER))).toBeUndefined()
  // The post went with its join's port.
  image.deliver()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(cursors.size).toBe(0)
})

test("a sibling image's post in flight serves after another image of its root lost its posts", async () => {
  const { joins, cursors, open } = images()
  const lost = open(KEY)
  const sibling = open(SIBLING_KEY)
  lost.hold()
  sibling.hold()
  lost.guest.cells.post(offset(cell()))
  const posted = cell()
  const id = sibling.guest.cells.post(offset(posted))
  const early = cursors.cell(id, INSTALLER)
  await joins.drain(KEY, ATTACHMENT_DRAIN_MS)
  stopped(joins, KEY)
  expect(joins.has(KEY)).toBe(false)
  // The sibling still owes its post, so a request made now waits for it too.
  const later = cursors.cell(id, INSTALLER)
  sibling.deliver()
  const served = [await settled(early), await settled(later)]
  // Each answer is the memory the guest's cell is.
  new BigInt64Array(posted)[0] = 5n
  for (const answer of served) {
    expect(new BigInt64Array(answer as SharedArrayBuffer)[0]).toBe(5n)
  }
})

test("a request for a lost post ends once its root's last image in flight delivers", async () => {
  const { joins, cursors, open } = images()
  const lost = open(KEY)
  const sibling = open(SIBLING_KEY)
  lost.hold()
  sibling.hold()
  const id = lost.guest.cells.post(offset(cell()))
  sibling.guest.cells.post(offset(cell()))
  const request = cursors.cell(id, INSTALLER)
  await joins.drain(KEY, ATTACHMENT_DRAIN_MS)
  stopped(joins, KEY)
  // The sibling's notice arrives while it lives on: nothing of the root is in flight after it.
  sibling.deliver()
  expect(await settled(request)).toBeUndefined()
  expect(joins.has(SIBLING_KEY)).toBe(true)
})

test("another root's notices in flight do not hold a request whose post was lost", async () => {
  const { joins, cursors, open } = images()
  const lost = open(KEY)
  const other = open(SIBLING_KEY, OTHER_ROOT)
  lost.hold()
  other.hold()
  const id = lost.guest.cells.post(offset(cell()))
  other.guest.cells.post(offset(cell()))
  await joins.drain(KEY, ATTACHMENT_DRAIN_MS)
  stopped(joins, KEY)
  expect(await settled(cursors.cell(id, INSTALLER))).toBeUndefined()
  other.deliver()
})

test("a guest pipe pair publishes two status words in one notice, a host pipe publishes none", async () => {
  const { open, cursors, forwarded, joins } = images()
  const { guest } = open(KEY)
  const pipe = new PipeController({ relay: "manual" })
  const read = pipe.retain(ROOT, "read")
  const write = pipe.retain(ROOT, "write")
  try {
    guest.postPipe(read.handle())
    await settled(joins.drain(KEY, DRAIN_CAP_MS)!)
    expect(cursors.size).toBe(0)
    guest.postPipePair(read, write)
    await settled(joins.drain(KEY, DRAIN_CAP_MS)!)
    expect(forwarded).toEqual([1, 2])
    expect(cursors.size).toBe(2)
    const reader = read.kernelEndpoint.pipeFlags!.posted!
    const writer = write.kernelEndpoint.pipeFlags!.posted!
    expect(reader).not.toBe(writer)
    read.fdflags = FDFLAG_NONBLOCK
    expect(new Int32Array((await cursors.cell(reader, INSTALLER))!)[0]).toBe(FDFLAG_NONBLOCK)
    expect(new Int32Array((await cursors.cell(writer, INSTALLER))!)[0]).toBe(0)
    cursors.released(reader)
    expect(cursors.size).toBe(1)
    cursors.rootRetired(ROOT)
    expect(cursors.size).toBe(0)
  } finally {
    read.close()
    write.close()
    pipe.dispose()
  }
})
