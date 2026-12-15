import { afterEach, expect, test } from "bun:test"
import { createServiceReaders } from "../browser/display/service-readers.js"
import { ServiceMessageType } from "../browser/display/service-protocol.js"
import { bootstrapWorkerEntry, type WorkerBootstrapScope } from "../browser/worker/bootstrap.js"
import { WorkerLifetimeType, type HoldWorkerLifetime } from "../core/worker-exit-lock.js"
import { DriverKind } from "../vfs/types.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"

const cleanups: (() => unknown)[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function startWorker(path: string): Worker {
  const worker = new Worker(new URL(path, import.meta.url), { type: "module" })
  cleanups.push(() => worker.terminate())
  return worker
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test("bootstrapWorkerEntry buffers pending messages in FIFO order and delivers later ones directly", async () => {
  const scope: WorkerBootstrapScope = { onmessage: null }
  const gate = Promise.withResolvers<void>()
  const received: unknown[] = []
  const errors: unknown[] = []

  bootstrapWorkerEntry(
    scope,
    async () => {
      await gate.promise
      scope.onmessage = (event: MessageEvent) => {
        received.push(event.data)
      }
    },
    (error) => errors.push(error),
  )

  expect(typeof scope.onmessage).toBe("function")
  scope.onmessage!(new MessageEvent("message", { data: "first" }))
  scope.onmessage!(new MessageEvent("message", { data: "second" }))
  scope.onmessage!(new MessageEvent("message", { data: "third" }))
  expect(received).toEqual([])

  gate.resolve()
  await flushMicrotasks()
  expect(received).toEqual(["first", "second", "third"])

  scope.onmessage!(new MessageEvent("message", { data: "fourth" }))
  expect(received).toEqual(["first", "second", "third", "fourth"])
  expect(errors).toEqual([])
})

test("bootstrapWorkerEntry respects a handler that swaps or clears onmessage mid-flush", async () => {
  const scope: WorkerBootstrapScope = { onmessage: null }
  const gate = Promise.withResolvers<void>()
  const log: string[] = []

  bootstrapWorkerEntry(scope, async () => {
    await gate.promise
    scope.onmessage = (event: MessageEvent) => {
      log.push(`initial:${String(event.data)}`)
      scope.onmessage = (next: MessageEvent) => {
        log.push(`swapped:${String(next.data)}`)
        scope.onmessage = null
      }
    }
  })

  scope.onmessage!(new MessageEvent("message", { data: 1 }))
  scope.onmessage!(new MessageEvent("message", { data: 2 }))
  scope.onmessage!(new MessageEvent("message", { data: 3 }))

  gate.resolve()
  await flushMicrotasks()
  expect(log).toEqual(["initial:1", "swapped:2"])
  expect(scope.onmessage).toBeNull()
})

test("bootstrapWorkerEntry surfaces install rejection and clears pending state", async () => {
  const scope: WorkerBootstrapScope = { onmessage: null }
  const failure = new Error("chunk load failed")
  const errors: unknown[] = []

  bootstrapWorkerEntry(
    scope,
    async () => {
      throw failure
    },
    (error) => errors.push(error),
  )

  scope.onmessage!(new MessageEvent("message", { data: "dropped" }))
  await flushMicrotasks()

  expect(errors).toEqual([failure])
  expect(scope.onmessage).toBeNull()
})

test("bootstrapWorkerEntry surfaces flush errors without dropping subsequent buffered messages", async () => {
  const scope: WorkerBootstrapScope = { onmessage: null }
  const gate = Promise.withResolvers<void>()
  const handled: string[] = []
  const errors: unknown[] = []

  bootstrapWorkerEntry(
    scope,
    async () => {
      await gate.promise
      scope.onmessage = (event: MessageEvent) => {
        if (event.data === "bad") throw new Error("boom")
        handled.push(String(event.data))
      }
    },
    (error) => errors.push(error),
  )

  scope.onmessage!(new MessageEvent("message", { data: "ok-1" }))
  scope.onmessage!(new MessageEvent("message", { data: "bad" }))
  scope.onmessage!(new MessageEvent("message", { data: "ok-2" }))

  gate.resolve()
  await flushMicrotasks()

  expect(handled).toEqual(["ok-1", "ok-2"])
  expect(errors).toHaveLength(1)
  expect((errors[0] as Error).message).toBe("boom")
})

test("bootstrapWorkerEntry reports an error if install leaves the buffering handler in place", async () => {
  const scope: WorkerBootstrapScope = { onmessage: null }
  const errors: unknown[] = []

  bootstrapWorkerEntry(
    scope,
    async () => {},
    (error) => errors.push(error),
  )

  await flushMicrotasks()
  expect(errors).toHaveLength(1)
  expect((errors[0] as Error).message).toContain("did not install an onmessage handler")
  expect(scope.onmessage).toBeNull()
})

test("display service worker buffers immediate messages and surfaces bootstrap errors via onerror", async () => {
  const preBootstrap = startWorker("../browser/display/service-worker.ts")
  const preError = new Promise<string>((resolve) => {
    preBootstrap.onerror = (event) => {
      event.preventDefault()
      resolve(event.message)
    }
  })
  preBootstrap.postMessage({ type: ServiceMessageType.tick })
  expect(await preError).toContain("request before bootstrap")

  const duplicate = startWorker("../browser/display/service-worker.ts")
  const dupError = new Promise<string>((resolve) => {
    duplicate.onerror = (event) => {
      event.preventDefault()
      resolve(event.message)
    }
  })
  const fence = createServiceReaders()
  cleanups.push(() => fence.close().join())
  duplicate.postMessage({
    type: ServiceMessageType.bootstrap,
    readers: fence.bootstrap,
    incarnation: 1,
  })
  duplicate.postMessage({
    type: ServiceMessageType.bootstrap,
    readers: fence.bootstrap,
    incarnation: 1,
  })
  expect(await dupError).toContain("Duplicate display service bootstrap")

  const fifo = startWorker("../browser/display/service-worker.ts")
  const fifoFence = createServiceReaders()
  cleanups.push(() => fifoFence.close().join())
  const disposed = new Promise<unknown>((resolve, reject) => {
    fifo.onmessage = (event) => resolve(event.data)
    fifo.onerror = (event) => reject(new Error(event.message))
  })
  fifo.postMessage({
    type: ServiceMessageType.bootstrap,
    readers: fifoFence.bootstrap,
    incarnation: 1,
  })
  fifo.postMessage({ type: ServiceMessageType.dispose })
  expect(await disposed).toMatchObject({ type: ServiceMessageType.disposed })
})

test("fs-worker buffers immediate messages in FIFO order through admitAfterExitLock", async () => {
  const worker = startWorker("../browser/fs-worker.ts")
  const replies: unknown[] = []
  const done = Promise.withResolvers<void>()

  worker.onmessage = ({ data }: MessageEvent) => {
    replies.push(data)
    if (
      typeof data === "object" &&
      data !== null &&
      "id" in data &&
      (data as { readonly id?: number }).id === 2
    ) {
      done.resolve()
    }
  }
  worker.onerror = (event) => done.reject(new Error(event.message))

  worker.postMessage({
    type: KernelRequestType.INIT,
    id: 1,
    config: { mounts: [{ type: DriverKind.TMPFS, at: "/" }] },
  })
  worker.postMessage({ type: KernelRequestType.DISPOSE, id: 2 })
  await done.promise

  const responseIds = replies
    .filter(
      (item): item is { readonly id: number; readonly ok: boolean } =>
        typeof item === "object" && item !== null && "id" in item && "ok" in item,
    )
    .map((item) => ({ id: item.id, ok: item.ok }))
  expect(responseIds).toEqual([
    { id: 1, ok: true },
    { id: 2, ok: true },
  ])
})

test("process-owner-worker buffers immediate messages before its dynamic import settles", async () => {
  const worker = startWorker("../browser/process-owner-worker.ts")
  const replied = new Promise<unknown>((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data)
    worker.onerror = (event) => reject(new Error(event.message))
  })
  const hold: HoldWorkerLifetime = {
    type: WorkerLifetimeType.HOLD,
    arm: {
      exit: "bootstrap-test-exit",
      anchors: [],
    },
  }
  worker.postMessage(hold)
  expect(await replied).toMatchObject({
    type: WorkerLifetimeType.REPORT,
    name: "bootstrap-test-exit",
  })
})
