// An exec while a thread has its Worker but not its start permit: the new program's main thread
// must wait for it, and a thread of the old program must end alone.
import { afterEach, expect, test } from "bun:test"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { CopyWord, ParkLaneWord, PermitState, WriterState } from "../core/control/park-lane.js"
import { controlLoad, controlStore } from "../proc/control.js"
import { ArbiterState, readArbiter } from "../proc/directory/arbiter.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { workerProcessState } from "../proc/worker-client.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  execDuringThreadStart,
  execGate,
  execSuccessor,
  lateGate,
  successorCode,
  successorPath,
  threadExec,
} from "./fixtures/thread-exec.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)
const program = new ThreadedProgram()
afterEach(() => program.dispose())

const successor = [{ path: successorPath, source: async () => execSuccessor() }]
const ownerControls: ReadonlySet<unknown> = new Set(Object.values(OwnerControlType))
const WAKES = 3

type PageMessage = Partial<RuntimeWorkerRequest> & { readonly type?: unknown }
const pageMessage = (message: unknown) =>
  ((Array.isArray(message) ? message[0] : message) ?? {}) as PageMessage

/** Hold everything the page tells the owner from the new main image's registration on. */
class HeldRegistration {
  next?: RuntimeWorkerRequest
  #sealed = false
  #holding = false
  readonly #sends: (() => void)[] = []

  intercept = (message: unknown, send: () => void) => {
    const request = pageMessage(message)
    if (request.type === OwnerControlType.EXEC_SEAL) this.#sealed = true
    if (this.#sealed && request.type === OwnerControlType.IMAGE && request.parkLane)
      this.#holding = true
    if (this.#holding && ownerControls.has(request.type)) {
      this.#sends.push(send)
      return
    }
    if (this.#sealed && request.sharedMemory) this.next = request as RuntimeWorkerRequest
    send()
  }

  release() {
    this.#holding = false
    for (const send of this.#sends.splice(0)) send()
  }
}

/** Wake whatever waits on `lane`'s park word. True if something slept there. */
function wakePark(lane: Int32Array): boolean {
  Atomics.add(lane, ParkLaneWord.PARK, 1)
  return Atomics.notify(lane, ParkLaneWord.PARK) === 1
}

/** Wake a quiet image without a reason, as a kill of another process does. True if it slept. */
function wakeQuiet({ parkLane, copyControl }: RuntimeWorkerRequest): boolean {
  const copy = new Int32Array(copyControl!)
  if (Atomics.load(copy, CopyWord.WRITER) !== WriterState.QUIET) return false
  return wakePark(new Int32Array(parkLane!))
}

/** Wake the new program once it sleeps on its permit. A failure says what it was doing instead. */
async function wakeWaiting(next: RuntimeWorkerRequest): Promise<void> {
  try {
    await eventually(() => wakeQuiet(next), true)
  } catch (cause) {
    const { signals, imageAdmission } = workerProcessState(next.runtimeProcess!)
    const state = {
      copyControl: Array.from(new Int32Array(next.copyControl!)),
      parkLane: Array.from(new Int32Array(next.parkLane!)),
      arbiter: readArbiter(signals.arbiter),
      admission: controlLoad(imageAdmission, 0),
    }
    const detail = JSON.stringify(state)
    throw new Error(`the new program never slept on its start permit: ${detail}`, { cause })
  }
}

for (const [caller, secondary] of [
  ["main", false],
  ["a secondary", true],
] as const)
  test.each([
    ["before the owner opens its epoch", false],
    ["after the owner opened its epoch, but before it left the exec", true],
  ])(
    `a new program that ${caller} started keeps waiting for its permit when woken %s`,
    async (_, opened) => {
      const images = new ThreadImageWorkers()
      const held = new HeldRegistration()
      images.intercept = held.intercept
      images.install()
      const command = await program.start(threadExec(secondary), undefined, successor)
      await eventually(() => held.next !== undefined, true)
      const next = held.next!
      const { signals, imageAdmission } = workerProcessState(next.runtimeProcess!)
      const { generation } = next.runtimeProcess!
      if (opened) controlStore(imageAdmission, 0, generation)
      // A wake that finds it asleep again proves that the last one did not end it.
      for (let wake = 0; wake < WAKES; wake++) await wakeWaiting(next)
      expect(readArbiter(signals.arbiter).kind).toBe(ArbiterState.EXECING)
      if (opened) controlStore(imageAdmission, 0, -(generation - 1))
      held.release()
      const { exit } = await program.settled(command)
      expect(exit).toMatchObject({ kind: "exited", code: successorCode })
    },
    TEST_CAP_MS,
  )

test(
  "an exec ends only the old thread that was permitted but had not started",
  async () => {
    const images = new ThreadImageWorkers()
    let attach: (() => void) | undefined
    let holding = false
    images.intercept = (message, send) => {
      if (!holding || pageMessage(message).type !== KernelRequestType.ATTACH_LANE) return send()
      holding = false
      attach = send
    }
    const lateImage = () => Array.from(images.tids).find(([, tid]) => tid === 3)?.[0]
    const lateLane = () => new Int32Array(images.parkLanes.get(lateImage()!)!)
    // Wake it until it returns: one wake can come before it parks again.
    const returned = () => {
      if (images.returned.has(3)) return true
      wakePark(lateLane())
      return false
    }
    let endedAlone = false
    images.hold = (data) => {
      if (pageMessage(data).type !== OwnerPageType.EXEC_SEALED) return undefined
      return eventually(returned, true).then(() => {
        endedAlone = true
      })
    }
    images.install()
    const command = await program.start(execDuringThreadStart(), undefined, successor)
    await eventually(() => images.started.has(2), true)
    holding = true
    images.signal(lateGate)
    await eventually(() => attach !== undefined && lateImage() !== undefined, true)
    const lane = lateLane()
    await eventually(() => Atomics.load(lane, ParkLaneWord.PERMIT), PermitState.GRANTED)
    // Two wakes that find it asleep: the second can only be its wait for the withheld attach,
    // after it confirmed the grant.
    for (let wake = 0; wake < 2; wake++) await eventually(() => wakePark(lane), true)
    images.signal(execGate)
    const { exit } = await program.settled(command)
    expect(endedAlone).toBe(true)
    expect(exit).toMatchObject({ kind: "exited", code: successorCode })
  },
  TEST_CAP_MS,
)
