import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { cleanupStorage, startPage } from "@waffle-os/runtime/testing/page-runner/page"
import { record } from "../../testing/page-runner/protocol.js"
import { opfsVolumeDirectory } from "../../testing/storage-allocation.js"
import { DISKFS_OPFS_ROOT } from "../../vfs/diskfs/opfs-layout.js"
import { bodyText } from "./request-body.js"

declare const HOST_STORAGE_CONTROL: string
type Request = { mode: string }
type StorageControl = {
  returned: boolean
  constructors: number
  workers: number
  returnedAt: number
  sentinelsChecked: number
  opens: string[]
  allocationSeen: boolean
  ackReceived: boolean
  attempts: number
  operation: string
  releaseAllocation(): void
  releaseTask?: () => void
  seedSentinels(): Promise<void>
  exercise(name: string): Promise<void>
  snapshot(): Promise<unknown>
}
declare global {
  interface Window {
    __storageControl: StorageControl
  }
}
const config = window.__suiteConfiguration
const owned = `host-storage-${config.run}`
const foreign = `${owned}-foreign`
const sentinels = [foreign, "waffle-workspace"]
const allocationRelease = Promise.withResolvers<void>()
const lateAllocationSettled = Promise.withResolvers<string>()
let taskEnds = 0
let runtime: Runtime | undefined
let openWaiter: (() => void) | undefined
const channelName = `host-storage-${config.run}`
const channel = new BroadcastChannel(channelName)
const state: StorageControl = {
  returned: false,
  constructors: 0,
  workers: 0,
  returnedAt: Infinity,
  sentinelsChecked: 0,
  opens: [],
  allocationSeen: false,
  ackReceived: false,
  attempts: 0,
  operation: "",
  releaseAllocation: allocationRelease.resolve,
  seedSentinels,
  exercise,
  snapshot,
}
window.__storageControl = state
channel.onmessage = (event: MessageEvent<unknown>) => {
  if (!record(event.data) || typeof event.data.name !== "string") return
  state.opens.push(event.data.name)
  openWaiter?.()
  openWaiter = undefined
  if (!state.returned || typeof event.data.at !== "number" || event.data.at < state.returnedAt)
    throw new Error("WORKER_OPEN_BEFORE_VALID_RETURN")
}
const NativeWorker = Worker
class ObservedWorker extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    state.workers++
    super(url, options)
  }
}
globalThis.Worker = ObservedWorker
async function snapshot(): Promise<unknown> {
  if (config.role === "case") await checkSentinels()
  return {
    role: config.role,
    returned: state.returned,
    constructors: state.constructors,
    workers: state.workers,
    opens: state.opens,
    attempts: state.attempts,
    taskEnds,
    sentinelsChecked: state.sentinelsChecked,
    reporter: window.__pageRunner,
  }
}
async function seedSentinel(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const disks = await root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const dir = await disks.getDirectoryHandle(name, { create: true })
  await dir.getDirectoryHandle(`content-${name}`, { create: true })
}
async function checkSentinel(name: string): Promise<void> {
  const dir = await opfsVolumeDirectory(name)
  if (!dir) throw new Error(`SENTINEL_MISSING:${name}`)
  await dir.getDirectoryHandle(`content-${name}`)
}
async function checkSentinels(): Promise<void> {
  await Promise.all(sentinels.map(checkSentinel))
  state.sentinelsChecked = sentinels.length
}
async function seedSentinels(): Promise<void> {
  await Promise.all(sentinels.map(seedSentinel))
}
async function exercise(name: string): Promise<void> {
  if (!state.returned || !state.ackReceived) throw new Error("CONSTRUCTOR_BEFORE_VALID_RETURN")
  state.constructors++
  runtime = createRuntime({
    workers: {
      fs: `/storage-worker.js?channel=${encodeURIComponent(channelName)}`,
    },
    filesystem: { storage: "opfs", name },
  })
  try {
    await runtime.filesystem.writeFileDurable(
      "/owned-value",
      new TextEncoder().encode("actual OPFS value"),
    )
    const bytes = await runtime.filesystem.readFile("/owned-value")
    if (!bytes || new TextDecoder().decode(bytes) !== "actual OPFS value")
      throw new Error("OPFS_READ_MISMATCH")
    while (state.opens.length < state.constructors) {
      await new Promise<void>((resolve) => {
        openWaiter = resolve
      })
    }
  } finally {
    await runtime.dispose()
    runtime = undefined
  }
}
const post = globalThis.fetch.bind(globalThis)
Reflect.set(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  const body = bodyText(init)
  const taskEnd = body.includes('"kind":"task-end"')
  if (taskEnd) taskEnds++
  const response = await post(input, init)
  if (HOST_STORAGE_CONTROL === "late" && taskEnd && response.ok && state.ackReceived) {
    const message: unknown = JSON.parse(body)
    if (record(message) && message.operation === state.operation && message.status === "pass")
      lateAllocationSettled.resolve(state.operation)
  }
  if (!body.includes('"kind":"allocation"')) return response
  state.allocationSeen = true
  state.attempts++
  if (["delayed", "slot", "late"].includes(HOST_STORAGE_CONTROL) && state.attempts === 1)
    await allocationRelease.promise
  if (HOST_STORAGE_CONTROL === "recovered" && state.attempts === 1) throw new Error("LOST_ACK")
  if (HOST_STORAGE_CONTROL === "exhausted") throw new Error("EXHAUSTED_ACK")
  state.ackReceived = response.ok
  return response
})
startPage<Request>({
  list: async () => ({ ids: ["seed", "storage"] }),
  run: {
    kind: "host",
    async teardown(request) {
      let lateOperation: string | undefined
      if (request.mode === "late") {
        allocationRelease.resolve()
        lateOperation = await lateAllocationSettled.promise
      }
      // A settled proof is not a physical-shutdown claim for an unfinished owner.
      return {
        constructors: state.constructors,
        opens: state.opens,
        runtimePresent: Boolean(runtime),
        lateOperation,
      }
    },
  },
  finish: async (ledger) => {
    const originalRemoveEntry = FileSystemDirectoryHandle.prototype.removeEntry
    if (HOST_STORAGE_CONTROL === "blocked" && ledger[0]) {
      const blockedName = ledger[0].name
      FileSystemDirectoryHandle.prototype.removeEntry = function (
        this: FileSystemDirectoryHandle,
        name: string,
        options?: FileSystemRemoveOptions,
      ) {
        if (name === blockedName) {
          return Promise.reject(
            new DOMException("Blocked OPFS directory removal", "NoModificationAllowedError"),
          )
        }
        return originalRemoveEntry.call(this, name, options)
      }
    }
    let remaining
    try {
      remaining = await cleanupStorage(ledger, HOST_STORAGE_CONTROL === "blocked" ? 60 : 8000)
    } finally {
      FileSystemDirectoryHandle.prototype.removeEntry = originalRemoveEntry
    }

    if (!remaining.length && (await opfsVolumeDirectory(owned)))
      throw new Error("Owned OPFS workspace survived ledger cleanup")
    if (HOST_STORAGE_CONTROL === "blocked" && !(await opfsVolumeDirectory(owned)))
      throw new Error("Blocked OPFS workspace disappeared")
    await checkSentinels()
    channel.close()
    return remaining
  },
})
