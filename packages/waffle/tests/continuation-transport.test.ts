import { expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import type { Reservation } from "../proc/owner/continuation/attempt.js"
import { RestoreTransport } from "../proc/owner/continuation/transport.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { RestoreStep } from "../proc/owner/message-types.js"
import type {
  MainRegistration,
  RestorePageMessage,
  RestoreRegistration,
} from "../proc/owner/service-messages.js"
import type { OwnerImage, OwnerLaunchTransport } from "../proc/owner/spawn.js"
import type { SpawnRequest } from "../proc/types.js"
import { ROOT_CALLER } from "../vfs/types.js"

const attempt: Reservation = {
  root: 1,
  rootPid: 1,
  sourceImage: 3,
  generation: 1,
  parentPid: 2,
  pid: 3,
  contextKey: 5,
  id: 1,
  attachment: true,
}

function startRollback(reason: unknown) {
  const sent: RestorePageMessage[] = []
  const transport = new RestoreTransport((event) => sent.push(event))
  const ticket = transport.begin(attempt, () => {
    throw new Error("unexpected abort")
  })
  const release = ticket.rollback(reason)
  return { sent, transport, release }
}

class Unreadable extends Error {
  override get message(): string {
    throw new Error("unreadable message")
  }
}

test("an unreadable initiating error cannot skip rollback or its matching release", async () => {
  const { sent, transport, release } = startRollback(new Unreadable())
  expect(sent).toMatchObject([
    { kind: RestoreStep.BEGIN, attempt },
    { kind: RestoreStep.ROLLBACK, attempt, message: expect.stringContaining("Error") },
  ])
  // An affirmative acknowledgement for another generation must not release this call.
  transport.receive({
    kind: RestoreStep.RELEASED,
    attempt: { ...attempt, generation: 2 },
    ok: true,
  })
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: false, error: "release refused" })
  await expect(release).rejects.toThrow("release refused")
})

test("a throwing string conversion still sends a rollback and joins proved cleanup", async () => {
  const { sent, transport, release } = startRollback({
    toString() {
      throw new Error("cannot print")
    },
  })
  expect(sent[1]).toMatchObject({
    kind: RestoreStep.ROLLBACK,
    message: expect.stringContaining("without a string form"),
  })
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await release
})

test("only explicit success proves release and initiating text is redacted", async () => {
  const { sent, transport, release } = startRollback(
    new Error("https://user:key@example.com/path?token=secret"),
  )
  const rollback = sent[1]
  if (rollback?.kind !== RestoreStep.ROLLBACK) throw new Error("missing rollback")
  expect(rollback.message).toContain("example.com")
  expect(rollback.message).not.toContain("user:key")
  expect(rollback.message).not.toContain("secret")
  const malformed = JSON.parse(JSON.stringify({ kind: RestoreStep.RELEASED, attempt }))
  transport.receive(malformed)
  await expect(release).rejects.toThrow("unproved page release")
})

test("private ADMITTED resolves on receipt and settles cleanly on rollback", async () => {
  const sent: RestorePageMessage[] = []
  const transport = new RestoreTransport((event) => sent.push(event))
  const first = transport.begin(attempt, () => {
    throw new Error("unexpected abort")
  })
  let admitted = false
  const waiting = first.admitted.then(() => {
    admitted = true
  })
  await Promise.resolve()
  expect(admitted).toBe(false)
  transport.receive({ kind: RestoreStep.ADMITTED, attempt })
  await waiting
  expect(admitted).toBe(true)
  const releaseFirst = first.rollback(new Error("done"))
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await releaseFirst

  const second = transport.begin(attempt, () => {
    throw new Error("unexpected abort")
  })
  const releaseSecond = second.rollback(new Error("cancelled before admitted"))
  await second.admitted
  transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await releaseSecond
})

const failUnexpected = () => {
  throw new Error("unexpected abort")
}

const prepareTransport = {} as OwnerLaunchTransport
const prepareRequest: SpawnRequest = {
  executable: "/sh",
  argv: ["sh"],
  env: {},
  cwd: "/",
  job: 1,
  fds: [],
}
const prepareParent = {
  contextKey: 2,
  caller: { ...ROOT_CALLER, contextKey: 2 },
} as OwnerImage

function restoreAttachment(): { image: MainRegistration; restore: RestoreRegistration } {
  const image: MainRegistration = {
    ...allocateOwnerRequestArea(),
    key: 40,
    root: attempt.root,
    directory: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
    slot: 1,
    pid: attempt.pid,
    generation: attempt.generation,
    contextKey: attempt.contextKey,
    vfsLaneId: 7,
    caller: { ...ROOT_CALLER, contextKey: attempt.contextKey },
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  }
  const restore: RestoreRegistration = {
    attempt,
    control: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  }
  return { image, restore }
}

function trackUnhandledRejections() {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on("unhandledRejection", onUnhandled)
  return {
    async finish() {
      try {
        await Promise.resolve()
        await Bun.sleep(0)
        return unhandled
      } finally {
        process.off("unhandledRejection", onUnhandled)
      }
    },
  }
}

test("failed PREPARE send leaves no parent state or unhandled rejection on rollback", async () => {
  const tracker = trackUnhandledRejections()
  try {
    const sent: RestorePageMessage[] = []
    const sendFailure = new Error("prepare FIFO send failed")
    const transport = new RestoreTransport((event) => {
      if (event.kind === RestoreStep.PREPARE) throw sendFailure
      sent.push(event)
    })
    const ticket = transport.begin(attempt, failUnexpected)
    expect(() => ticket.prepare(prepareTransport, prepareRequest, prepareParent)).toThrow(
      sendFailure,
    )
    const { image, restore } = restoreAttachment()
    expect(transport.attach(image, restore)).toBe(false)
    const release = ticket.rollback(sendFailure)
    transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
    await release
    expect(sent).toMatchObject([
      { kind: RestoreStep.BEGIN, attempt },
      {
        kind: RestoreStep.ROLLBACK,
        attempt,
        message: expect.stringContaining(sendFailure.message),
      },
    ])
  } finally {
    expect(await tracker.finish()).toEqual([])
  }
})

test("failed PREPARE and ROLLBACK sends drop pending state cleanly", async () => {
  const tracker = trackUnhandledRejections()
  try {
    const prepareFailure = new Error("prepare FIFO faulted")
    const rollbackFailure = new Error("rollback FIFO faulted")
    const failures: unknown[] = []
    const transport = new RestoreTransport((event) => {
      if (event.kind === RestoreStep.PREPARE) throw prepareFailure
      if (event.kind === RestoreStep.ROLLBACK) throw rollbackFailure
    })
    const ticket = transport.begin(attempt, (error) => failures.push(error))
    expect(() => ticket.prepare(prepareTransport, prepareRequest, prepareParent)).toThrow(
      prepareFailure,
    )
    await expect(ticket.rollback(prepareFailure)).rejects.toBe(rollbackFailure)
    // Pending entry was dropped in finally; late control messages are ignored.
    transport.receive({
      kind: RestoreStep.FAILED,
      attempt,
      errno: EAGAIN,
      message: "late failure",
    })
    expect(failures).toEqual([])
  } finally {
    expect(await tracker.finish()).toEqual([])
  }
})

test("rollback after successful PREPARE rejects the returned promise cleanly", async () => {
  const tracker = trackUnhandledRejections()
  try {
    const sent: RestorePageMessage[] = []
    const transport = new RestoreTransport((event) => sent.push(event))
    const ticket = transport.begin(attempt, failUnexpected)
    const pending = ticket.prepare(prepareTransport, prepareRequest, prepareParent)
    const abortReason = new Error("aborted while attaching")
    const release = ticket.rollback(abortReason)
    await expect(pending).rejects.toBe(abortReason)
    transport.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
    await release
    expect(sent.map((event) => event.kind)).toEqual([
      RestoreStep.BEGIN,
      RestoreStep.PREPARE,
      RestoreStep.ROLLBACK,
    ])
  } finally {
    expect(await tracker.finish()).toEqual([])
  }
})

test("failed BEGIN or RESTORE send leaves no leaked transport state", async () => {
  const beginFailure = new Error("begin FIFO failed")
  const beginFailures: unknown[] = []
  const failingBegin = new RestoreTransport((event) => {
    if (event.kind === RestoreStep.BEGIN) throw beginFailure
  })
  expect(() => failingBegin.begin(attempt, (error) => beginFailures.push(error))).toThrow(
    beginFailure,
  )
  failingBegin.receive({
    kind: RestoreStep.FAILED,
    attempt,
    errno: EAGAIN,
    message: "must be ignored",
  })
  expect(beginFailures).toEqual([])

  const restoreFailure = new Error("restore FIFO failed")
  const sent: RestorePageMessage[] = []
  const failingRestore = new RestoreTransport((event) => {
    if (event.kind === RestoreStep.RESTORE) throw restoreFailure
    sent.push(event)
  })
  const ticket = failingRestore.begin(attempt, failUnexpected)
  let readyCalls = 0
  let expireCalls = 0
  const onReady = () => {
    readyCalls++
  }
  const onExpire = () => {
    expireCalls++
  }
  expect(() => ticket.restore(onReady, onExpire)).toThrow(restoreFailure)
  failingRestore.receive({ kind: RestoreStep.READY, attempt })
  failingRestore.receive({ kind: RestoreStep.EXPIRE, attempt })
  expect(readyCalls).toBe(0)
  expect(expireCalls).toBe(0)
  const release = ticket.rollback(restoreFailure)
  failingRestore.receive({ kind: RestoreStep.RELEASED, attempt, ok: true })
  await release
  expect(sent.map((event) => event.kind)).toEqual([RestoreStep.BEGIN, RestoreStep.ROLLBACK])
})
