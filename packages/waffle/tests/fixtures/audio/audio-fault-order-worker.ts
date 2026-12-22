/**
 * Fails the mixer at every point of a guest call, and calls the guest at every point of a mixer
 * failure. Page and guest run on this one thread, so each interleaving is exact. The runtime keeps
 * the `Atomics` functions it finds at load, so this replaces them before it loads the runtime.
 */
let afterLoad: (() => void) | undefined
let afterStore: (() => void) | undefined
let afterWait: ((result: "ok" | "not-equal" | "timed-out") => void) | undefined

const { load, store, compareExchange, wait } = Atomics
Atomics.load = ((view: Int32Array, index: number) => {
  const value = load(view, index)
  afterLoad?.()
  return value
}) as typeof Atomics.load
Atomics.store = ((view: Int32Array, index: number, value: number) => {
  const stored = store(view, index, value)
  afterStore?.()
  return stored
}) as typeof Atomics.store
Atomics.compareExchange = ((view: Int32Array, index: number, expected: number, next: number) => {
  const previous = compareExchange(view, index, expected, next)
  afterStore?.()
  return previous
}) as typeof Atomics.compareExchange
Atomics.wait = ((view: Int32Array, index: number, expected: number, timeout?: number) => {
  const result = wait(view, index, expected, timeout)
  afterWait?.(result)
  return result
}) as typeof Atomics.wait

const { createAudioGuest } = await import("../../../browser/audio/guest.js")
const { AUDIO_HEADER_BYTES, AudioContextStateName, AudioDirection, AudioHeaderWord } =
  await import("../../../browser/audio/protocol.js")
const { AudioOpenStatus, AudioWaitFlag, packAudioStreamId } =
  await import("../../../browser/audio/protocol.js")
const { WasmImportModule } = await import("../../../memory/wasm-format.js")
const { createFakeAudioHarness, openSlotThroughPort } =
  await import("../../helpers/audio-harness.js")

const MIN_FRAMES = 128
const POLL = 0n
const FOREVER = -1n

interface AudioCalls {
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  write(id: number, pcmPtr: number, frames: number): number
}

/** One open playback stream with a full ring and a suspended context, so a wait has to block. */
async function blockedStream() {
  const harness = createFakeAudioHarness()
  const grant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
  const status = await openSlotThroughPort(grant, 0, AudioDirection.PLAYBACK)
  if (status !== AudioOpenStatus.READY) throw new Error(`open failed with ${status}`)
  harness.setContextState(AudioContextStateName.SUSPENDED)
  const header = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
  store(header, AudioHeaderWord.GUEST_INDEX, load(header, AudioHeaderWord.CAPACITY_FRAMES))
  const memory = new WebAssembly.Memory({ initial: 1 })
  const guest = createAudioGuest(
    grant.connection,
    () => memory,
    () => {},
  )
  const calls = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioCalls
  const id = packAudioStreamId(0, load(header, AudioHeaderWord.GENERATION))
  return {
    fail: () => harness.triggerProcessorError(),
    wait: (timeoutNs: bigint) =>
      calls.wait(id, MIN_FRAMES, timeoutNs, AudioWaitFlag.WAIT_FOR_RESUME),
    write: () => calls.write(id, 0, 1),
  }
}

type BlockedStream = Awaited<ReturnType<typeof blockedStream>>

async function countLoads(call: (stream: BlockedStream) => number): Promise<number> {
  const stream = await blockedStream()
  let loads = 0
  afterLoad = () => loads++
  call(stream)
  afterLoad = undefined
  return loads
}

/** `call`'s result with the mixer failing right after its `at`th load, and the sleeps it slept out. */
async function failAfterLoad(at: number, call: (stream: BlockedStream) => number) {
  const stream = await blockedStream()
  let loads = 0
  let sleptOut = 0
  afterLoad = () => {
    if (++loads !== at) return
    afterLoad = undefined
    stream.fail()
    afterWait = (result) => {
      if (result === "timed-out") sleptOut++
    }
  }
  const result = call(stream)
  afterLoad = undefined
  afterWait = undefined
  return { result, sleptOut }
}

async function failAfterEachLoad(
  probe: (stream: BlockedStream) => number,
  call: (stream: BlockedStream) => number,
) {
  const outcomes: Awaited<ReturnType<typeof failAfterLoad>>[] = []
  const loads = await countLoads(probe)
  for (let at = 1; at <= loads; at++) outcomes.push(await failAfterLoad(at, call))
  return outcomes
}

/** What `wait` and `write` return after each word the page stores while the mixer fails. */
async function callAfterEachStore() {
  const stream = await blockedStream()
  const results: { readonly wait: number; readonly write: number }[] = []
  const observe = () => {
    afterStore = undefined
    results.push({ wait: stream.wait(POLL), write: stream.write() })
    afterStore = observe
  }
  afterStore = observe
  stream.fail()
  afterStore = undefined
  return results
}

export interface AudioFaultOrderReport {
  readonly waits: Awaited<ReturnType<typeof failAfterEachLoad>>
  readonly writes: Awaited<ReturnType<typeof failAfterEachLoad>>
  readonly stores: Awaited<ReturnType<typeof callAfterEachStore>>
}

const report: AudioFaultOrderReport = {
  waits: await failAfterEachLoad(
    (stream) => stream.wait(POLL),
    (stream) => stream.wait(FOREVER),
  ),
  writes: await failAfterEachLoad(
    (stream) => stream.write(),
    (stream) => stream.write(),
  ),
  stores: await callAfterEachStore(),
}
postMessage(report)
