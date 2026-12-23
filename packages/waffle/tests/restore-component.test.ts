import { expect, test } from "bun:test"
import { RestoreComponent } from "../browser/process-broker/continuation/component.js"
import type { RestoreLauncher } from "../browser/process-broker/continuation/launch.js"
import { CapturedMemoryKind, type CapturedImage } from "../browser/worker/contracts.js"
import type { Reservation } from "../proc/owner/continuation/attempt.js"
import { RestoreStep } from "../proc/owner/message-types.js"
import type { RestoreControlMessage, RestoreLaunchMessage } from "../proc/owner/service-messages.js"
import { ProcessErrno } from "../proc/types.js"

const attemptOf = (sourceImage: number): Reservation => ({
  root: 1,
  rootPid: 1,
  sourceImage,
  generation: 1,
  parentPid: 2,
  pid: sourceImage + 10,
  contextKey: 5,
  id: 1,
  attachment: false,
})
const begin = (attempt: Reservation) => ({ kind: RestoreStep.BEGIN, attempt }) as const
const rollback = (attempt: Reservation) =>
  ({ kind: RestoreStep.ROLLBACK, attempt, message: "refused", observedFailure: false }) as const

/** Let every queued continuation run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A component whose loads settle when the test says so. */
function component() {
  const loads: PromiseWithResolvers<RestoreLauncher>[] = []
  const sent: RestoreControlMessage[] = []
  const reports: unknown[] = []
  const launched: RestoreLaunchMessage[] = []
  let disposals = 0
  const launcher = {
    receive: (event: RestoreLaunchMessage) => void launched.push(event),
    captured: () => {},
    dispose: async () => void disposals++,
  } as unknown as RestoreLauncher
  const restores = new RestoreComponent({
    load: () => {
      const load = Promise.withResolvers<RestoreLauncher>()
      loads.push(load)
      return load.promise
    },
    send: (event) => sent.push(event),
    report: (error) => reports.push(error),
  })
  return { restores, launcher, loads, sent, reports, launched, disposals: () => disposals }
}

test("a failed load fails every fork that waited, is reported once, and is not kept", async () => {
  const f = component()
  const failure = new TypeError("Failed to fetch dynamically imported module")
  const [first, second, later] = [attemptOf(1), attemptOf(2), attemptOf(3)]
  f.restores.receive(begin(first))
  f.restores.receive(begin(second))
  expect(f.loads).toHaveLength(1)
  f.loads[0]!.reject(failure)
  await settle()
  expect(f.reports).toEqual([failure])
  expect(f.sent).toMatchObject([
    { kind: RestoreStep.FAILED, attempt: first, errno: ProcessErrno.IO },
    { kind: RestoreStep.FAILED, attempt: second, errno: ProcessErrno.IO },
  ])
  f.sent.length = 0

  // The owner always asks for the rollback. It must not start a load.
  f.restores.receive(rollback(first))
  expect(f.sent).toEqual([{ kind: RestoreStep.RELEASED, attempt: first, ok: true }])
  expect(f.loads).toHaveLength(1)

  f.restores.receive(begin(later))
  expect(f.loads).toHaveLength(2)
  f.loads[1]!.resolve(f.launcher)
  await settle()
  expect(f.launched).toEqual([begin(later)])
  // The launcher that loaded since never knew the refused fork, so it cannot answer for it.
  f.restores.receive(rollback(second))
  await settle()
  expect(f.sent.at(-1)).toEqual({ kind: RestoreStep.RELEASED, attempt: second, ok: true })
  expect(f.launched).toEqual([begin(later)])
})

test("a fork rolled back while the code loads is released when the load fails", async () => {
  const f = component()
  const attempt = attemptOf(1)
  f.restores.receive(begin(attempt))
  f.restores.receive(rollback(attempt))
  f.loads[0]!.reject(new Error("gone"))
  await settle()
  expect(f.sent.map(({ kind }) => kind)).toEqual([RestoreStep.FAILED, RestoreStep.RELEASED])
  // Its image may fork again: that attempt is the launcher's.
  f.restores.receive(begin(attempt))
  f.loads[1]!.resolve(f.launcher)
  await settle()
  f.restores.receive(rollback(attempt))
  await settle()
  expect(f.launched).toEqual([begin(attempt), rollback(attempt)])
})

test("a capture and a disposal that wait for a failing load leave nothing unhandled", async () => {
  const f = component()
  const snapshot: CapturedImage = {
    id: 1,
    generation: 1,
    arena: 0,
    memory: { kind: CapturedMemoryKind.DENSE, totalBytes: 0, data: new ArrayBuffer(0) },
  } as unknown as CapturedImage
  f.restores.receive(begin(attemptOf(1)))
  f.restores.captured(1, snapshot)
  const disposed = f.restores.dispose()
  f.loads[0]!.reject(new Error("gone"))
  await disposed
  expect(f.restores.active).toBe(false)
  expect(f.disposals()).toBe(0)
})
