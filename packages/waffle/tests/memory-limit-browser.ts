import { CommandLeaderExit } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, type Runtime } from "../runtime.js"
import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import {
  DONE,
  FORK_AT_PROGRAM_LIMIT,
  MemoryGuest,
  MemoryRequest,
  REFUSED_EXEC,
  REFUSED_FORK,
  REFUSED_START,
} from "./fixtures/memory-limit-protocol.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"

/** A hang cap only. */
const HANG_CAP_MS = 60_000
const RETRY_MS = 20
const RACED_ROUNDS = 8
/** Rounds after which both outcomes must have happened. Every round gives `exec` more of a lead. */
const RACED_ROUNDS_CAP = 40
const RACED_LEAD_MS = 10

interface MemoryHog {
  readonly held: number
  release(): void
}

/** A Worker that holds every WebAssembly memory the page has left until it is released. */
async function takeMemories(): Promise<MemoryHog> {
  const worker = new Worker("/memory-hog.js", { type: "module" })
  const release = () => worker.terminate()
  try {
    const report = Promise.withResolvers<{ limited: boolean; held: number }>()
    worker.onmessage = ({ data }) => report.resolve(data)
    worker.onerror = (event) => report.reject(new Error(`memory Worker failed: ${event.message}`))
    const { limited, held } = await report.promise
    if (!limited) throw new Error(`This engine still had room after ${held} memories`)
    return { held, release }
  } catch (error) {
    release()
    throw error
  }
}

/** One guest that answers each request on its stdin with an i32 on its stdout. */
class GuestSession {
  private readonly input = new TransformStream<Uint8Array, Uint8Array>()
  private readonly writer = this.input.writable.getWriter()
  private readonly output: number[] = []
  private answered = Promise.withResolvers<void>()
  private readonly command
  private readonly ended: Promise<never>

  constructor(
    runtime: Runtime,
    private readonly path: MemoryGuest,
  ) {
    this.command = runtime.spawn(path, [], {
      stdin: this.input.readable,
      stdout: {
        limitBytes: 1 << 16,
        onChunk: (chunk) => {
          this.output.push(...chunk)
          this.answered.resolve()
        },
      },
      deadlineMs: HANG_CAP_MS,
      onLeaderExit: CommandLeaderExit.STOP,
    })
    this.ended = this.command.result.then(({ exit, stderr }) => {
      const output = new TextDecoder().decode(stderr.bytes)
      throw new Error(`${path} ended before its answer: ${JSON.stringify(exit)} ${output}`)
    })
    // Only a request in progress cares.
    this.ended.catch(() => {})
  }

  async ask(request: MemoryRequest): Promise<number> {
    await this.writer.write(new TextEncoder().encode(request))
    while (this.output.length < Int32Array.BYTES_PER_ELEMENT) {
      await Promise.race([this.answered.promise, this.ended])
      this.answered = Promise.withResolvers<void>()
    }
    const answer = new Uint8Array(this.output.splice(0, Int32Array.BYTES_PER_ELEMENT))
    return new DataView(answer.buffer).getInt32(0, true)
  }

  async expect(request: MemoryRequest, wanted: number, when: string) {
    const answer = await this.ask(request)
    if (answer !== wanted)
      throw new Error(`${this.path} "${request}" ${when}: got ${answer}, wanted ${wanted}`)
  }

  /** The engine gives a stopped Worker's memories back in its own time, so ask until it has. */
  async recovers(request: MemoryRequest, refused: number) {
    let answer = await this.ask(request)
    while (answer === refused) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
      answer = await this.ask(request)
    }
    if (answer !== DONE)
      throw new Error(`${this.path} "${request}" with room again: got ${answer}, wanted ${DONE}`)
  }

  async finish() {
    await this.writer.close()
    const { exit } = await this.command.result
    if (exit?.kind !== "exited" || exit.code !== 0)
      throw new Error(`${this.path} ended with ${JSON.stringify(exit)}`)
  }
}

/** What each request answers while the page has no memory left. */
const refusals: readonly (readonly [MemoryGuest, MemoryRequest, number])[] = [
  [MemoryGuest.PRIVATE, MemoryRequest.FORK, REFUSED_FORK],
  [MemoryGuest.PRIVATE, MemoryRequest.SPAWN, REFUSED_START],
  [MemoryGuest.THREADED, MemoryRequest.FORK, REFUSED_FORK],
]

async function exercise(
  runtime: Runtime,
  [path, request, refused]: (typeof refusals)[number],
): Promise<number> {
  const guest = new GuestSession(runtime, path)
  await guest.expect(request, DONE, "with room")
  const hog = await takeMemories()
  try {
    // The second answer also shows that the first refusal left the caller running.
    await guest.expect(request, refused, "with no memory left")
    await guest.expect(request, refused, "a second time")
  } finally {
    hog.release()
  }
  await guest.recovers(request, refused)
  await guest.finish()
  return hog.held
}

/** Every kind of caller of `exec`. The program it starts has a private memory. */
const execCallers = [MemoryGuest.PRIVATE, MemoryGuest.MAIN_CALLS, MemoryGuest.SECOND_CALLS]

/** A refused `exec` leaves the caller running, with all its threads, and works once there is room. */
async function refusedExec(runtime: Runtime, path: MemoryGuest): Promise<number> {
  const guest = new GuestSession(runtime, path)
  await guest.expect(MemoryRequest.ANSWER, DONE, "on its start")
  const hog = await takeMemories()
  try {
    for (const when of ["with no memory left", "a second time"]) {
      await guest.expect(MemoryRequest.EXEC, REFUSED_EXEC, when)
      await guest.expect(MemoryRequest.ANSWER, DONE, `after exec ${when}`)
    }
  } finally {
    hog.release()
  }
  await guest.recovers(MemoryRequest.EXEC, REFUSED_EXEC)
  await guest.finish()
  return hog.held
}

/**
 * Another Worker takes the page's last memories again and again while one process calls `exec`.
 * Each `exec` starts the program or returns `ENOMEM`, and both must happen. The process never
 * disappears in between.
 */
async function racedExec(runtime: Runtime): Promise<{ started: number; refused: number }> {
  const guest = new GuestSession(runtime, MemoryGuest.PRIVATE)
  await guest.expect(MemoryRequest.ANSWER, DONE, "on its start")
  const counts = { started: 0, refused: 0 }
  for (let round = 0; round < RACED_ROUNDS || !counts.started || !counts.refused; round++) {
    if (round === RACED_ROUNDS_CAP)
      throw new Error(`exec never had both outcomes: ${JSON.stringify(counts)}`)
    await guest.recovers(MemoryRequest.EXEC, REFUSED_EXEC)
    const asking = outcome(guest)
    asking.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, round * RACED_LEAD_MS))
    const taking = takeMemories()
    let taken = false
    void taking.catch(() => {}).then(() => (taken = true))
    try {
      counts[await asking]++
      while (!taken) counts[await outcome(guest)]++
    } finally {
      const hog = await taking
      hog.release()
    }
  }
  await guest.recovers(MemoryRequest.EXEC, REFUSED_EXEC)
  await guest.finish()
  return counts
}

async function outcome(guest: GuestSession): Promise<"started" | "refused"> {
  const answer = await guest.ask(MemoryRequest.EXEC)
  if (answer === DONE) return "started"
  if (answer === REFUSED_EXEC) return "refused"
  throw new Error(`exec beside a Worker that takes memories: got ${answer}`)
}

/** Starts programs until the kernel refuses one, then lets the first of them `fork`. */
async function atProgramLimit(runtime: Runtime): Promise<number> {
  const running: GuestSession[] = []
  try {
    while (await answers(new GuestSession(runtime, MemoryGuest.PRIVATE), running));
    await running[0]!.expect(MemoryRequest.FORK, FORK_AT_PROGRAM_LIMIT, "at the program limit")
    await running.pop()!.finish()
    await running[0]!.recovers(MemoryRequest.FORK, FORK_AT_PROGRAM_LIMIT)
    return running.length + 1
  } finally {
    await Promise.allSettled(running.map((guest) => guest.finish()))
  }
}

/** Whether the kernel started `guest`, which then joins `running`. */
async function answers(guest: GuestSession, running: GuestSession[]): Promise<boolean> {
  try {
    await guest.expect(MemoryRequest.ANSWER, DONE, "on its start")
    running.push(guest)
    return true
  } catch (error) {
    if (running.length) return false
    throw error
  }
}

/** @browserEntry `fork`, `spawn` and `exec` in a page whose WebAssembly memories are all taken. */
export async function memoryLimitCases(guests: Readonly<Record<string, WafflifyResult>>) {
  const programs = Object.entries(guests).map(([path, { bytes, receipt }]) => ({
    path,
    source: async () => bytes,
    prepared: receipt,
  }))
  const createTestRuntime = (fsWorker: string) =>
    createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: fsWorker,
        notification: `/${runtimeHostEntries.notification}`,
        preview1: `/${runtimeHostEntries.preview1}`,
        processOwner: `/${runtimeHostEntries.processOwner}`,
      },
    })
  const runtime = createTestRuntime(`/${runtimeHostEntries.fs}`)
  let held: Record<string, number>
  let raced: { started: number; refused: number }
  try {
    await installPrograms(runtime, [defineProgramPackage({ name: "memory-limit", programs })])
    held = {}
    for (const refusal of refusals)
      held[`${refusal[0]} ${refusal[1]}`] = await exercise(runtime, refusal)
    for (const path of execCallers)
      held[`${path} ${MemoryRequest.EXEC}`] = await refusedExec(runtime, path)
    raced = await racedExec(runtime)
  } finally {
    await runtime.dispose()
  }
  // Test the kernel's own program limit on a capped VFS host so Chromium (~124 Wasm memories)
  // and Firefox both reach EAGAIN before exhausting browser WebAssembly memories.
  const capped = createTestRuntime("/memory-limit-fs-worker.js")
  try {
    await installPrograms(capped, [defineProgramPackage({ name: "memory-limit", programs })])
    return { held, raced, programs: await atProgramLimit(capped) }
  } finally {
    await capped.dispose()
  }
}
