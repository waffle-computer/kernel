import type { StorageEntry } from "../storage-allocation.js"
export type Backend = "opfs"
export type WorkerRequest =
  | { kind: "list"; canClear?: boolean }
  | { kind: "run"; backend: Backend; label: string; allocationPrefix?: string }
export type TestList = Record<Backend, string[]>
/** The cases a browser lists, and the labels of those that need a browser profile on disk. */
export interface ListedTests {
  readonly tests: TestList
  readonly profileOnDisk: readonly string[]
}
export const storageWorkerTimeoutMs = 180_000

/**
 * What a case asks the runner for, each the name of the page binding that does it. The page calls
 * the binding and answers with its result, or with undefined when the runner exposes none.
 */
export const RunnerRequest = Object.freeze({
  /** Clear the origin's storage, as the browser's Clear site data does; answers true. */
  CLEAR_SITE_DATA: "waffleClearSiteData",
  /** Create a directory in OPFS from a new page; answers the browser's error, if any. */
  FRESH_PAGE_OPFS: "waffleFreshPageOpfs",
  /** Elect a root and save a file in a new page. Returns the elected directory name. */
  SAVE_WORKSPACE: "waffleSaveWorkspace",
} as const)
export type RunnerRequest = (typeof RunnerRequest)[keyof typeof RunnerRequest]

/** What a case asks the runner to clear, as `Storage.clearDataForOrigin` names it. */
export const ClearStorageTypes = Object.freeze({
  /** OPFS only. */
  FileSystems: "file_systems",
  /** Every storage type, as a browser's Clear site data does. */
  All: "all",
} as const)
export type ClearStorageTypes = (typeof ClearStorageTypes)[keyof typeof ClearStorageTypes]

// Bun strips the types before toString(): the worker has TypeScript source, not handwritten JS.
export function storageWorker(): void {
  function waitForAllocationAck(resolve: () => void): void {
    const receive = (event: MessageEvent) => {
      if (event.data?.kind !== "allocation-ack") return
      globalThis.removeEventListener("message", receive)
      resolve()
    }
    globalThis.addEventListener("message", receive)
  }
  async function reportAllocation(entry: StorageEntry): Promise<void> {
    const acknowledged = new Promise<void>(waitForAllocationAck)
    globalThis.postMessage({ allocation: entry })
    await acknowledged
  }
  function allocationHooks(request: WorkerRequest) {
    if (request.kind !== "run" || !request.allocationPrefix) return undefined
    return {
      name: () => `${request.allocationPrefix}-${crypto.randomUUID()}`,
      allocate: reportAllocation,
    }
  }
  function errorDetail(error: unknown, depth = 0): string {
    if (!(error instanceof Error)) return String(error).slice(0, 16_384)
    const detail = `${error.name}: ${error.message}\n${error.stack ?? ""}`
    if (!(error instanceof AggregateError) || depth >= 3) return detail.slice(0, 16_384)
    const causes = error.errors
      .slice(0, 8)
      .map((cause) => errorDetail(cause, depth + 1).slice(0, 1600))
    return `${error.name}: ${error.message.slice(0, 1024)}\nCauses, primary first:\n${causes.join("\n")}`
  }
  async function runStorageRequest(request: WorkerRequest): Promise<void> {
    const modulePath = "/storage-browser.js"
    const tests = (await import(modulePath)) as typeof import("../storage-browser")
    // The runner owns this route; imported backend suites do not assume one exists.
    const hooks = allocationHooks(request)
    const suites = {
      opfs: tests.opfsStorageTests(
        "/fs-worker.js",
        hooks,
        request.kind === "run" || request.canClear,
      ),
    }
    if (request.kind === "list") {
      globalThis.postMessage({ result: tests.listStorageTests(suites.opfs) })
      return
    }
    const { backend, label } = request
    const test = suites[backend].find((test) => test.label === label)
    if (!test) throw new Error(`Unknown ${backend} storage test: ${label}`)
    await test.run()
    globalThis.postMessage({ result: label })
  }
  globalThis.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    if (event.data.kind !== "list" && event.data.kind !== "run") return
    try {
      await runStorageRequest(event.data)
    } catch (error) {
      // WebKit's stack contains locations only: never let it replace the actual error message.
      const detail = errorDetail(error)
      const environment = {
        secureContext: globalThis.isSecureContext,
        crossOriginIsolated: globalThis.crossOriginIsolated,
        getDirectory: typeof navigator.storage?.getDirectory,
        syncAccess:
          typeof FileSystemFileHandle === "undefined"
            ? "undefined"
            : typeof (
                FileSystemFileHandle.prototype as FileSystemFileHandle & {
                  createSyncAccessHandle?: unknown
                }
              ).createSyncAccessHandle,
      }
      globalThis.postMessage({
        error: `${detail}\nWorker environment: ${JSON.stringify(environment)}`,
      })
    }
  }
}

type StorageReply<T> = {
  allocation?: StorageEntry
  runnerRequest?: { id: number; binding: RunnerRequest; argument?: string }
  error?: string
  result: T
}
export function storageCase<T>(
  request: WorkerRequest,
  allocate?: (entry: StorageEntry) => Promise<void>,
  timeoutMs = 180_000,
): Promise<T> {
  function storageReply(
    data: StorageReply<T>,
    worker: Worker,
    allocate: ((entry: StorageEntry) => Promise<void>) | undefined,
    finish: () => void,
    resolve: (value: T | PromiseLike<T>) => void,
    reject: (reason?: unknown) => void,
  ): void {
    const acknowledged = () => worker.postMessage({ kind: "allocation-ack" })
    const failed = (error: unknown) => {
      finish()
      reject(error)
    }
    if (data.runnerRequest) {
      const { id, binding, argument } = data.runnerRequest
      const serve: unknown = Reflect.get(globalThis, binding)
      const action = typeof serve === "function" ? serve(argument) : undefined
      void Promise.resolve(action).then(
        (value) => worker.postMessage({ runnerReply: id, value }),
        (error) => worker.postMessage({ runnerReply: id, error: String(error) }),
      )
      return
    }
    if (data.allocation && allocate) {
      void allocate(data.allocation).then(acknowledged, failed)
      return
    }
    finish()
    if (data.error) reject(new Error(data.error))
    else resolve(data.result)
  }
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker("/worker.js", { type: "module" })
    const timeout = setTimeout(() => {
      worker.terminate()
      reject(new Error("storage case worker timed out"))
    }, timeoutMs)
    const finish = () => {
      clearTimeout(timeout)
      worker.terminate()
    }
    worker.onmessage = (event: MessageEvent<StorageReply<T>>) =>
      storageReply(event.data, worker, allocate, finish, resolve, reject)
    worker.onerror = (event) => {
      finish()
      reject(new Error(event.message))
    }
    worker.onmessageerror = () => {
      finish()
      reject(new Error("Could not decode storage worker response"))
    }
    worker.postMessage(request)
  })
}
