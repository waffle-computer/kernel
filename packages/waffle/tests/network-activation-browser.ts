import { bytes, createRuntime, declareSharedMemoryPlatform } from "../index.js"
import { NetNamespace, type LoopbackSocket } from "../browser/net/namespace.js"
import { NetHost } from "../browser/net/host.js"
import { createRing } from "../browser/net/ring.js"

const WASM_PAGE_BYTES = 65_536
const NETWORK_ENVELOPE_BYTES = 16_384 * WASM_PAGE_BYTES
const IPHONE_BUDGET_BYTES = 512 * 1024 * 1024
const BOUNDED_COUNTS = { fixedBuffer: true, sharedMemory: true, privateMemory: false } as const
const QUEUE_SLAB_FILL_BYTES = 1 << 20
const SLAB_FILL_CONNECTIONS = 5
const ACTIVATION_BYTES = new Uint8Array([11, 22, 33])

interface BufferObservation {
  readonly maxByteLengths: number[]
  readonly resizeCalls: () => number
  readonly restore: () => void
}

function observeArrayBuffers(): BufferObservation {
  const Native = globalThis.ArrayBuffer
  const maxByteLengths: number[] = []
  let resizeCalls = 0
  class ObservedArrayBuffer extends Native {
    constructor(length = 0, options?: { maxByteLength?: number }) {
      if (options?.maxByteLength !== undefined) maxByteLengths.push(options.maxByteLength)
      super(length, options)
    }
    override resize(newByteLength?: number): void
    override resize(byteLength: number): ArrayBuffer
    override resize(newLength?: number): ArrayBuffer {
      resizeCalls++
      return super.resize(newLength) as unknown as ArrayBuffer
    }
  }
  globalThis.ArrayBuffer = ObservedArrayBuffer
  return {
    maxByteLengths,
    resizeCalls: () => resizeCalls,
    restore() {
      globalThis.ArrayBuffer = Native
    },
  }
}

async function driveRuntimeTraffic(
  runtime: ReturnType<typeof createRuntime>,
  port: number,
  onIdle: () => void,
  onAfterFirstSlab: () => void,
): Promise<void> {
  const network = await runtime.network()
  onIdle()
  const ring = createRing()
  const helper = network.createHelper({
    ring,
    fetch: async () => {
      throw Error("External fetch forbidden")
    },
  })
  const host = new NetHost(ring, (request) => helper.handle(request), undefined, { shared: true })
  try {
    const listener = host.listen("127.0.0.1", port)
    const client = host.connect("localhost", port)
    const server = await progress(() => host.accept(listener))
    if (typeof server !== "number" || server <= 0) throw Error("Activation accept failed")
    if (host.write(client, ACTIVATION_BYTES) !== ACTIVATION_BYTES.length)
      throw Error("Activation traffic write failed")
    onAfterFirstSlab()
    const result = await progress(() => host.read(server, ACTIVATION_BYTES.length))
    if (
      !(result instanceof Uint8Array) ||
      result.length !== ACTIVATION_BYTES.length ||
      !result.every((byte, index) => byte === ACTIVATION_BYTES[index])
    )
      throw Error("Activation traffic bytes differ")
  } finally {
    host.dispose()
    helper.dispose()
  }
}

async function verifyMultiSlabNamespace(
  observed: BufferObservation,
  resizable: boolean,
  port: number,
): Promise<void> {
  const supportsResize = typeof ArrayBuffer.prototype.resize === "function"
  const beforeAttempts = observed.maxByteLengths.length
  const beforeResizes = observed.resizeCalls()
  const ns = await NetNamespace.create(undefined, { resizable })
  const accepted: LoopbackSocket[] = []
  try {
    if (observed.maxByteLengths.length !== beforeAttempts)
      throw Error("Namespace promoted resizable ArrayBuffer before slab growth")
    const bound = ns.listen(port, {
      owner: {},
      handle: 1,
      local: { address: "127.0.0.1", family: "IPv4", port },
      accept(_peer, _local, socket) {
        accepted.push(socket)
      },
    })
    if (bound !== port || !ns.commitListener(ns.address(port)!))
      throw Error("Namespace listener setup failed")
    const sink = () => ({ data() {}, end() {} })
    for (let index = 0; index < SLAB_FILL_CONNECTIONS; index++) {
      const conn = ns.connect(port, sink())
      if (typeof conn === "number") throw Error("Namespace slab fill connect failed")
      const payload = new Uint8Array(QUEUE_SLAB_FILL_BYTES).fill(index + 1)
      if (conn.socket.write(payload) !== QUEUE_SLAB_FILL_BYTES)
        throw Error("Namespace slab fill write failed")
    }
    let received = 0
    accepted[SLAB_FILL_CONNECTIONS - 1]!.receive({
      data(chunk) {
        if (!chunk.every((byte) => byte === SLAB_FILL_CONNECTIONS))
          throw Error("Namespace second-slab bytes corrupted")
        received += chunk.length
      },
      end() {},
    })
    if (received !== QUEUE_SLAB_FILL_BYTES) throw Error("Namespace second-slab payload truncated")
    const attempts = observed.maxByteLengths.length - beforeAttempts
    const resizes = observed.resizeCalls() - beforeResizes
    if (!resizable) {
      if (attempts !== 0 || resizes !== 0)
        throw Error("Non-resizable namespace used resizable ArrayBuffer growth")
      return
    }
    if (!supportsResize) return
    if (attempts !== 1 || observed.maxByteLengths[beforeAttempts] !== NETWORK_ENVELOPE_BYTES)
      throw Error(`Expected 1 lazy promotion in browser namespace, saw ${attempts}`)
    if (resizes < 1) throw Error("Expected in-place ArrayBuffer.resize on second slab in browser")
  } finally {
    ns.dispose()
  }
}

async function verifyBoundedBrowserNetwork(observed: BufferObservation): Promise<void> {
  const bounded = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(IPHONE_BUDGET_BYTES),
      counts: BOUNDED_COUNTS,
    }),
    workers: { fs: "/network-fs.js" },
    filesystem: { storage: "memory" },
  })
  const beforeAttempts = observed.maxByteLengths.length
  const beforeResizes = observed.resizeCalls()
  try {
    await driveRuntimeTraffic(
      bounded,
      32125,
      () => {
        if (observed.maxByteLengths.length !== beforeAttempts)
          throw Error("Bounded runtime allocated resizable ArrayBuffer on idle activation")
      },
      () => {
        if (observed.maxByteLengths.length !== beforeAttempts)
          throw Error("Bounded runtime allocated resizable ArrayBuffer on slab 1")
      },
    )
    if (
      observed.maxByteLengths.length !== beforeAttempts ||
      observed.resizeCalls() !== beforeResizes
    )
      throw Error("Bounded 512 MiB runtime used resizable ArrayBuffer growth")
  } finally {
    await bounded.dispose()
  }
}

/** Additional activation proof; the complete original network cases remain unchanged. */
export async function bufferNetworkActivation(): Promise<string> {
  const Memory = WebAssembly.Memory,
    Instance = WebAssembly.Instance
  let memories = 0,
    instances = 0
  WebAssembly.Memory = class extends Memory {
    constructor(...args: ConstructorParameters<typeof Memory>) {
      super(...args)
      memories++
    }
  }
  WebAssembly.Instance = class extends Instance {
    constructor(...args: ConstructorParameters<typeof Instance>) {
      super(...args)
      instances++
    }
  }
  const observed = observeArrayBuffers()
  try {
    const runtime = createRuntime({
      workers: { fs: "/network-fs.js" },
      filesystem: { storage: "memory" },
    })
    try {
      const supportsResize = typeof ArrayBuffer.prototype.resize === "function"
      await driveRuntimeTraffic(
        runtime,
        32124,
        () => {
          if (observed.maxByteLengths.length !== 0)
            throw Error("Unbounded runtime promoted resizable ArrayBuffer before slab growth")
        },
        () => {
          if (!supportsResize) return
          if (
            observed.maxByteLengths.length !== 1 ||
            observed.maxByteLengths[0] !== NETWORK_ENVELOPE_BYTES
          )
            throw Error(
              `Expected 1 lazy promotion to ${NETWORK_ENVELOPE_BYTES} B on slab 1, saw ${JSON.stringify(observed.maxByteLengths)}`,
            )
        },
      )
      if (memories || instances)
        throw Error(`Network constructed ${memories} memories and ${instances} instances`)
      if (
        performance
          .getEntriesByType("resource")
          .some((entry) => /network\.wasm(?:$|[?#])/.test(entry.name))
      )
        throw Error("Network requested network.wasm")
    } finally {
      await runtime.dispose()
    }
    await verifyBoundedBrowserNetwork(observed)
    await verifyMultiSlabNamespace(observed, true, 32126)
    await verifyMultiSlabNamespace(observed, false, 32127)
    return "runtime activation and loopback traffic construct zero WebAssembly.Memory/Instance and request no network.wasm"
  } finally {
    observed.restore()
    WebAssembly.Memory = Memory
    WebAssembly.Instance = Instance
  }
}
async function progress<T extends number | Uint8Array>(read: () => T): Promise<T> {
  for (let round = 0; round < 300; round++) {
    const value = read()
    if (value !== -2) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw Error("Activation traffic timed out")
}
