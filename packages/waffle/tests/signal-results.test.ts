import { afterEach, beforeEach, expect, test } from "bun:test"
import { claimOutcome } from "../proc/outcome.js"
import { ProcessErrno, ProcessExitKind, Signal } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  workerProcessDirectoryId,
  workerProcessState,
} from "../proc/worker-client.js"
import { signalResults } from "./fixtures/signal-results.js"

const pid = 11
const other = 12
const signal = Signal.SIGUSR1
const refusal = new Error("failed to revoke")
const wakeError = new Error("optional wake refused")
let fixture: ReturnType<typeof signalResults>
let directoryId: string

beforeEach(() => {
  const root = createWorkerProcessTransport({ pid, capacity: 4 })
  directoryId = workerProcessDirectoryId(root)
  fixture = signalResults(root)
  const { signals, job } = workerProcessState(root)
  fixture.supervisor.createRoot({ pid, job, observation: root, ...signals })
})
afterEach(() => fixture.dispose())

test("plain roots refuse job control through the supervisor and broker", async () => {
  const { dispatch, supervisor } = fixture
  const plain = supervisor.createRoot({ pid: other })
  const unsupported = { errno: ProcessErrno.NOTSUP }
  expect(() => supervisor.kill(plain, Signal.SIGCONT)).toThrow(expect.objectContaining(unsupported))
  await expect(dispatch.kill(plain, Signal.SIGSTOP)).rejects.toMatchObject(unsupported)
  expect(supervisor.get(plain)?.result).toBeNull()
})

test("a plain job member refuses job control before owner delivery and releases the hold", async () => {
  const { dispatch, hooks, job, supervisor, observations } = fixture
  supervisor.createRoot({ pid: other, job })
  const published: number[] = []
  hooks.publish = async (root) => {
    published.push(root)
    throw new Error("unexpected owner publication")
  }
  await expect(dispatch.killJob(job, Signal.SIGTSTP)).rejects.toMatchObject({
    errno: ProcessErrno.NOTSUP,
  })
  expect(hooks.holds).toBe(1)
  expect(hooks.held).toBe(false)
  expect(published).toEqual([])
  expect(observations).toEqual([])
})

test("a missing target and a failed optional wake cannot mask required notice failures", () => {
  const { dispatch, hooks, wakes, attempted, failures, observations } = fixture
  const second = new Error("second refusal")
  hooks.revoke = (target) => {
    throw target === other ? refusal : second
  }
  hooks.wake = (target) => {
    if (target === other) throw wakeError
  }
  hooks.report = () => {
    throw new Error("reporter threw")
  }
  const fatal = [other, other + 1]
  let error: unknown
  try {
    dispatch.handleOwnerNotice(directoryId, [other, pid], fatal, signal)
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toEqual([refusal, second])
  expect(attempted).toEqual(fatal)
  expect(failures).toEqual([wakeError])
  expect(observations).toEqual([pid])
  expect(wakes).toEqual([
    [other, directoryId],
    [pid, directoryId],
  ])
  dispatch.handleOwnerNotice(undefined, [pid], [], signal)
  expect(wakes).toHaveLength(2)
})

test("PID and command publications retain the admitted directory and the original refusal", async () => {
  const { dispatch, hooks, roots, supervisor, wakes, observations } = fixture
  const data = supervisor.get(pid)!
  const original = roots.get(pid)!
  const replacement = createWorkerProcessTransport({ pid, capacity: 4 })
  hooks.publish = async () => {
    roots.set(pid, replacement)
    return { found: true, delivered: true, pids: [pid], fatalPids: [other] }
  }
  hooks.revoke = () => {
    throw refusal
  }
  await expect(dispatch.kill(pid, signal)).rejects.toBe(refusal)
  roots.set(pid, original)
  await expect(dispatch.publishProcessSignal(pid, signal, data)).rejects.toBe(refusal)
  expect(wakes).toEqual([
    [pid, directoryId],
    [pid, directoryId],
  ])
  expect(observations).toEqual([pid, pid])
})

test("a managed PID sends one wake even when the wake and its reporter throw", async () => {
  const { dispatch, hooks, wakes, failures } = fixture
  const received = Promise.withResolvers<void>()
  hooks.wake = () => {
    received.resolve()
    throw wakeError
  }
  hooks.report = () => {
    throw new Error("reporter threw")
  }
  dispatch.deliverManaged(pid, signal)
  await received.promise
  expect(wakes).toEqual([[pid, directoryId]])
  expect(failures).toEqual([wakeError])
  expect(await dispatch.publishProcessSignal(pid, signal, fixture.supervisor.get(pid)!)).toBe(true)
})

test("a rejected root does not release the job hold or lose a sibling's committed delivery", async () => {
  const { hooks, job, dispatch, roots, wakes, attempted, observations } = fixture
  roots.set(other, createWorkerProcessTransport({ pid: other, job, capacity: 4 }))
  const admitted = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  hooks.publish = async (root) => {
    if (root === pid) throw refusal
    admitted.resolve()
    await finish.promise
    return { found: true, delivered: true, pids: [pid], fatalPids: [other] }
  }
  const directory = workerProcessDirectoryId(roots.get(other)!)
  const result = dispatch.killJob(job, signal)
  await admitted.promise
  expect(hooks.held).toBe(true)
  expect(attempted).toEqual([])
  expect(wakes).toEqual([])
  finish.resolve()
  await expect(result).rejects.toBe(refusal)
  expect(hooks.held).toBe(false)
  expect(attempted).toEqual([other])
  expect(observations).toEqual([pid])
  expect(wakes).toEqual([[pid, directory]])
})

for (const removed of [false, true]) {
  test(`only guest acknowledgement forwards a retirement hook failure (removed=${removed})`, async () => {
    const { dispatch, supervisor, hooks, job, failures, wakes } = fixture
    const record = supervisor.get(pid)!
    const hookError = new Error("retirement hook failed")
    supervisor.registerRevocation(pid, () => {
      throw hookError
    })
    claimOutcome(record.outcome, { kind: ProcessExitKind.SIGNALED, code: signal })
    supervisor.observeSignal(pid, signal)
    expect(failures).toEqual([hookError])
    if (removed) supervisor.table.remove(pid)

    hooks.publish = async () => ({
      found: true,
      delivered: true,
      pids: [pid, other],
      fatalPids: [pid],
    })
    const publications = await Promise.allSettled([
      dispatch.kill(pid, signal),
      dispatch.killJob(job, signal),
      dispatch.publishProcessSignal(pid, signal, record),
    ])
    expect(publications).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: true },
    ])
    expect(() => dispatch.handleOwnerNotice(directoryId, [pid, other], [pid], signal)).toThrow(
      hookError,
    )
    expect(wakes.filter(([id]) => id === other)).toHaveLength(4)
    expect(failures).toEqual([hookError])
  })
}
