import { expect, test } from "bun:test"
import type { RuntimeChild, ThreadImageRecord } from "../browser/process-broker/image-records.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import type { ThreadLaunchHost } from "../browser/process-broker/threads/launch.js"
import { stopThreadWorker, threadReturned } from "../browser/process-broker/threads/stop.js"
import {
  ThreadWorkerState,
  type ThreadWorkerRecord,
} from "../browser/process-broker/threads/worker-record.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { outcomeWord } from "../proc/outcome.js"

// A stop can begin after a Worker proved its thread's end and before the page acted on the proof.

/** One thread that returned, on a page that notes each step of its end. */
function returningThread() {
  const steps: string[] = []
  const threads = new Map<number, ThreadImageRecord>()
  const attachments = {
    canEnd: () => true,
    revoke: async () => {},
    detach: () => void steps.push("detached with its Worker"),
    end: () => {
      steps.push("ended")
      return []
    },
  }
  const main = {
    attachments,
    context: { pid: 1, outcome: outcomeWord() },
    identity: { rootPid: 1 },
    sharedGuest: { threads, workers: new Set() },
  } as unknown as RuntimeChild
  const image = {
    guestEnded: true,
    settleBootstrap: async () => {},
    endThread() {},
    terminate: async () => void steps.push("terminated"),
    detachExitObserver: () => ({
      observer: { whenExited: (settle: (proven: boolean) => void) => settle(true) },
    }),
  }
  const alias = {
    stop: async (stop: { idle(): unknown; terminate(): unknown; cleanup(): unknown }) => {
      await stop.idle()
      await stop.terminate()
      stop.cleanup()
    },
  }
  const worker = {
    alias,
    late: [],
    charges: [],
    ended: Promise.withResolvers<boolean>(),
    exited: Promise.withResolvers<void>(),
    image,
    provesEnd: true,
    state: ThreadWorkerState.RUNNING,
  } as unknown as ThreadWorkerRecord
  const record = {
    entered: true,
    started: Promise.withResolvers<boolean>(),
    stopBegan: Promise.withResolvers<void>(),
    tid: 1,
    worker,
  } as unknown as ThreadImageRecord
  worker.thread = record
  threads.set(record.tid, record)
  const host = {
    images: { report: (error: unknown) => void steps.push(String(error)) },
    pipeReturns: new PipeReturns(),
    terminalOutputs: { service() {} },
    workers: {},
  } as unknown as ThreadLaunchHost
  return { host, main, record, steps, threads, worker }
}

test("a thread whose Worker is stopped right after the proof of its end ends once", async () => {
  const { host, main, record, steps, threads, worker } = returningThread()
  const type = WorkerMessageType.THREAD_RETURNED
  const returned = threadReturned(host, main, record, { type, launch: 1 })
  expect(worker.state).toBe(ThreadWorkerState.ENDING)
  worker.ended.resolve(true)
  const stopped = stopThreadWorker(host, main, worker)
  await Promise.all([returned, stopped])
  expect(steps).toEqual(["terminated", "detached with its Worker"])
  expect(threads.size).toBe(0)
})
