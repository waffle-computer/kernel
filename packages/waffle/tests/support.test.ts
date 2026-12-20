import { afterEach, expect, test } from "bun:test"
import { probeRuntimeSupport } from "../support.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"

useGlobalWorkerRestore(afterEach)

interface GpuMockState {
  gpuReads: number
  adapterCalls: number
  deviceCalls: number
  destroyCalls: number
}

interface GpuMockOptions {
  readonly adapter?: boolean
  readonly deviceFails?: boolean
}

interface ProbeWorkerRecord {
  readonly url: string
  readonly options: WorkerOptions | undefined
  readonly posted: unknown[]
  terminated: number
}

const initialNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")

function restoreNavigator(): void {
  if (initialNavigator) {
    Object.defineProperty(globalThis, "navigator", initialNavigator)
    return
  }
  Reflect.deleteProperty(globalThis, "navigator")
}

afterEach(() => {
  restoreNavigator()
})

function createMockDevice(state: GpuMockState, deviceFails: boolean) {
  return async () => {
    state.deviceCalls += 1
    if (deviceFails) throw new Error("device unavailable")
    return {
      destroy() {
        state.destroyCalls += 1
      },
    }
  }
}

function installMockGpu(options: GpuMockOptions = {}): GpuMockState {
  const state: GpuMockState = {
    gpuReads: 0,
    adapterCalls: 0,
    deviceCalls: 0,
    destroyCalls: 0,
  }
  const hasAdapter = options.adapter ?? true
  const requestDevice = createMockDevice(state, options.deviceFails ?? false)
  const gpu = {
    async requestAdapter() {
      state.adapterCalls += 1
      if (!hasAdapter) return null
      return { requestDevice }
    },
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      get gpu() {
        state.gpuReads += 1
        return gpu
      },
    },
  })
  return state
}

type FakeWorkerMode = "increment" | "skip-write" | "error" | "throw-on-construct"

class FakeProbeWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null
  private readonly mode: FakeWorkerMode
  private readonly record: ProbeWorkerRecord

  constructor(
    mode: FakeWorkerMode,
    records: ProbeWorkerRecord[],
    scriptUrl: string | URL,
    workerOptions?: WorkerOptions,
  ) {
    if (mode === "throw-on-construct") {
      throw new Error("workers disabled")
    }
    this.mode = mode
    this.record = {
      url: String(scriptUrl),
      options: workerOptions,
      posted: [],
      terminated: 0,
    }
    records.push(this.record)
  }

  postMessage(data: unknown): void {
    this.record.posted.push(data)
    queueMicrotask(() => this.deliver(data))
  }

  private deliver(data: unknown): void {
    if (this.mode === "error") {
      this.onerror?.(new Event("error", { cancelable: true }))
      return
    }
    if (this.mode === "increment" && data instanceof Int32Array) {
      Atomics.add(data, 0, 1)
    }
    this.onmessage?.(new MessageEvent("message", { data: true }))
  }

  terminate(): void {
    this.record.terminated += 1
  }
}

function installFakeWorker(mode: FakeWorkerMode): ProbeWorkerRecord[] {
  const records: ProbeWorkerRecord[] = []
  class BoundProbeWorker extends FakeProbeWorker {
    constructor(scriptUrl: string | URL, workerOptions?: WorkerOptions) {
      super(mode, records, scriptUrl, workerOptions)
    }
  }
  swapGlobalWorker(BoundProbeWorker)
  return records
}

test("default probeRuntimeSupport checks WebGPU and reports webgpu: true when adapter and device succeed", async () => {
  const gpu = installMockGpu({ adapter: true })
  const support = await probeRuntimeSupport()

  expect(support).toEqual({
    worker: true,
    sharedArrayBuffer: true,
    webgpu: true,
  })
  expect("jspi" in support).toBe(false)
  expect(gpu).toEqual({
    gpuReads: 1,
    adapterCalls: 1,
    deviceCalls: 1,
    destroyCalls: 1,
  })
})

test("default probeRuntimeSupport reports webgpu: false when requestAdapter returns null or requestDevice fails", async () => {
  const noAdapter = installMockGpu({ adapter: false })
  const absent = await probeRuntimeSupport()

  expect(absent).toEqual({
    worker: true,
    sharedArrayBuffer: true,
    webgpu: false,
  })
  expect(noAdapter).toEqual({
    gpuReads: 1,
    adapterCalls: 1,
    deviceCalls: 0,
    destroyCalls: 0,
  })

  const failingDevice = installMockGpu({ adapter: true, deviceFails: true })
  const failed = await probeRuntimeSupport({ webgpu: true })

  expect(failed).toEqual({
    worker: true,
    sharedArrayBuffer: true,
    webgpu: false,
  })
  expect(failingDevice).toEqual({
    gpuReads: 1,
    adapterCalls: 1,
    deviceCalls: 1,
    destroyCalls: 0,
  })
})

test("probeRuntimeSupport({ webgpu: false }) skips navigator.gpu while running the live Worker and SharedArrayBuffer check", async () => {
  const gpu = installMockGpu({ adapter: true })
  const support = await probeRuntimeSupport({ webgpu: false })

  expect(support).toEqual({
    worker: true,
    sharedArrayBuffer: true,
    webgpu: false,
  })
  expect("jspi" in support).toBe(false)

  const withJspi = await probeRuntimeSupport({ webgpu: false, jspi: true })
  expect(withJspi.worker).toBe(true)
  expect(withJspi.sharedArrayBuffer).toBe(true)
  expect(withJspi.webgpu).toBe(false)
  expect(typeof withJspi.jspi).toBe("boolean")

  expect(gpu).toEqual({
    gpuReads: 0,
    adapterCalls: 0,
    deviceCalls: 0,
    destroyCalls: 0,
  })
})

test("probeRuntimeSupport({ webgpu: false }) verifies SAB roundtrip, worker failure diagnosis, and worker termination cleanup", async () => {
  const gpu = installMockGpu({ adapter: true })

  const okRecords = installFakeWorker("increment")
  const okSupport = await probeRuntimeSupport({ webgpu: false })
  expect(okSupport).toEqual({ worker: true, sharedArrayBuffer: true, webgpu: false })
  expect(okRecords).toHaveLength(1)
  expect(okRecords[0]?.url).toContain("/browser/worker/support.ts")
  expect(okRecords[0]?.options).toEqual({ type: "module", name: "waffle-support" })
  expect(okRecords[0]?.posted[0]).toBeInstanceOf(Int32Array)
  expect(okRecords[0]?.terminated).toBe(1)

  const noSabRecords = installFakeWorker("skip-write")
  const noSabSupport = await probeRuntimeSupport({ webgpu: false })
  expect(noSabSupport).toEqual({ worker: true, sharedArrayBuffer: false, webgpu: false })
  expect(noSabRecords).toHaveLength(1)
  expect(noSabRecords[0]?.terminated).toBe(1)

  const errRecords = installFakeWorker("error")
  const errSupport = await probeRuntimeSupport({ webgpu: false })
  expect(errSupport).toEqual({ worker: false, sharedArrayBuffer: false, webgpu: false })
  expect(errRecords).toHaveLength(1)
  expect(errRecords[0]?.terminated).toBe(1)

  const throwRecords = installFakeWorker("throw-on-construct")
  const throwSupport = await probeRuntimeSupport({ webgpu: false })
  expect(throwSupport).toEqual({ worker: false, sharedArrayBuffer: false, webgpu: false })
  expect(throwRecords).toHaveLength(0)

  expect(gpu).toEqual({
    gpuReads: 0,
    adapterCalls: 0,
    deviceCalls: 0,
    destroyCalls: 0,
  })
})
