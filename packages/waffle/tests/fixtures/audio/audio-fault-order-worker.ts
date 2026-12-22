/**
 * Fails the mixer at every point of a guest call, also after another stream took over the slot, and
 * calls the guest at every point of a mixer failure. Page and guest run on this one thread, so each
 * interleaving is exact. The runtime keeps the `Atomics` functions it finds at load, so this
 * replaces them before it loads the runtime.
 */
import type { AudioContextStateCode } from "../../../browser/audio/protocol.js"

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
const { AudioLockState, AudioOpenStatus, AudioSlotState, AudioWaitFlag, packAudioStreamId } =
  await import("../../../browser/audio/protocol.js")
const { AudioPcmRing } = await import("../../../browser/audio/ring.js")
const { WasmImportModule } = await import("../../../memory/wasm-format.js")
const { createFakeAudioHarness, openSlotThroughPort } =
  await import("../../helpers/audio-harness.js")

const MIN_FRAMES = 128
const POLL = 0n
const FOREVER = -1n

interface AudioCalls {
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  write(id: number, pcmPtr: number, frames: number): number
  close(id: number): number
}

/** One open playback stream with a full ring and a suspended context, so a wait has to block. */
async function blockedStream() {
  const harness = createFakeAudioHarness()
  const grant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
  const status = await openSlotThroughPort(grant, 0, AudioDirection.PLAYBACK)
  if (status !== AudioOpenStatus.READY) throw new Error(`open failed with ${status}`)
  harness.setContextState(AudioContextStateName.SUSPENDED)
  const { buffer } = grant.connection.slots[0]!
  const header = new Int32Array(buffer, 0, AUDIO_HEADER_BYTES / 4)
  store(header, AudioHeaderWord.GUEST_INDEX, load(header, AudioHeaderWord.CAPACITY_FRAMES))
  const memory = new WebAssembly.Memory({ initial: 1 })
  const guest = createAudioGuest(
    grant.connection,
    () => memory,
    () => {},
  )
  const calls = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioCalls
  const generation = load(header, AudioHeaderWord.GENERATION)
  const id = packAudioStreamId(0, generation)
  const fail = () => {
    harness.triggerProcessorError()
    return true
  }
  /**
   * Another thread closes the stream, the page clears its slot, a new stream with an empty ring may
   * take it, and then the mixer fails. False while the guest call holds the slot, when none of this
   * can happen.
   */
  const closeThenFail = (reopened: boolean) => {
    if (load(header, AudioHeaderWord.GUEST_LOCK) !== AudioLockState.FREE) return false
    if (load(header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS) !== 0) return false
    const geometry = [AudioHeaderWord.CAPACITY_FRAMES, AudioHeaderWord.QUANTUM_FRAMES].map(
      (word) => ({ word, frames: load(header, word) }),
    )
    calls.close(id)
    new AudioPcmRing(buffer).resetHeaderForReuse(
      generation + 1,
      load(header, AudioHeaderWord.CONTEXT_STATE) as AudioContextStateCode,
    )
    if (!reopened) return fail()
    for (const { word, frames } of geometry) store(header, word, frames)
    store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
    return fail()
  }
  return {
    fail,
    closeThenFail,
    wait: (timeoutNs: bigint) =>
      calls.wait(id, MIN_FRAMES, timeoutNs, AudioWaitFlag.WAIT_FOR_RESUME),
    write: () => calls.write(id, 0, 1),
  }
}

type BlockedStream = Awaited<ReturnType<typeof blockedStream>>
type GuestCall = (stream: BlockedStream) => number
type Interruption = (stream: BlockedStream) => boolean

async function countLoads(call: GuestCall): Promise<number> {
  const stream = await blockedStream()
  let loads = 0
  afterLoad = () => loads++
  call(stream)
  afterLoad = undefined
  return loads
}

/**
 * `call`'s result with `interrupt` right after its `at`th load, or after the first later load where
 * it can happen, and the sleeps the call slept out from then on.
 */
async function interruptAfterLoad(at: number, call: GuestCall, interrupt: Interruption) {
  const stream = await blockedStream()
  let loads = 0
  let sleptOut = 0
  const observe = () => {
    if (++loads < at) return
    afterLoad = undefined
    if (!interrupt(stream)) {
      afterLoad = observe
      return
    }
    afterWait = (result) => {
      if (result === "timed-out") sleptOut++
    }
  }
  afterLoad = observe
  const result = call(stream)
  afterLoad = undefined
  afterWait = undefined
  return { result, sleptOut }
}

async function interruptAfterEachLoad(probe: GuestCall, call: GuestCall, interrupt: Interruption) {
  const outcomes: Awaited<ReturnType<typeof interruptAfterLoad>>[] = []
  const loads = await countLoads(probe)
  for (let at = 1; at <= loads; at++) outcomes.push(await interruptAfterLoad(at, call, interrupt))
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

type Outcomes = Awaited<ReturnType<typeof interruptAfterEachLoad>>

export interface AudioFaultOrderReport {
  readonly waits: Outcomes
  readonly writes: Outcomes
  readonly clearedWaits: Outcomes
  readonly reusedWaits: Outcomes
  readonly reusedWrites: Outcomes
  readonly stores: Awaited<ReturnType<typeof callAfterEachStore>>
}

const poll: GuestCall = (stream) => stream.wait(POLL)
const block: GuestCall = (stream) => stream.wait(FOREVER)
const write: GuestCall = (stream) => stream.write()
const fail: Interruption = (stream) => stream.fail()
const clearThenFail: Interruption = (stream) => stream.closeThenFail(false)
const reuseThenFail: Interruption = (stream) => stream.closeThenFail(true)

const report: AudioFaultOrderReport = {
  waits: await interruptAfterEachLoad(poll, block, fail),
  writes: await interruptAfterEachLoad(write, write, fail),
  clearedWaits: await interruptAfterEachLoad(poll, block, clearThenFail),
  reusedWaits: await interruptAfterEachLoad(poll, block, reuseThenFail),
  reusedWrites: await interruptAfterEachLoad(write, write, reuseThenFail),
  stores: await callAfterEachStore(),
}
postMessage(report)
