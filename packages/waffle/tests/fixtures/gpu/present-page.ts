import { createRuntime, type Runtime } from "../../../runtime.js"
import type { DisplayGpuBinding, DisplayGpuClient } from "../../../browser/display/gpu-bindings.js"
import type { DisplaySurface, RuntimeDisplay } from "../../../browser/display/owner.js"
import type { GraphicsSession } from "../../../browser/display/eligibility.js"
import { FRAME_LIMIT } from "../../../browser/gpu/frame-slot.js"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/reservations.js"
import { Signal } from "../../../proc/types.js"
import { runtimeHostEntries } from "../../runtime-host-entries.js"

const FRAME_SIZE = 64
const FRAME_BYTES = FRAME_SIZE * FRAME_SIZE * 4
const FLOOD_FRAMES = 200
const DEADLINE_MS = 30_000
const SETTLE_MS = 100
const DISPLAY_WORKER = "/display/service-worker.ts"
const COLOURS = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255] } as const
type Colour = keyof typeof COLOURS
const Outcome = { waiting: "waiting", shown: "shown", refused: "refused" } as const
type Outcome = (typeof Outcome)[keyof typeof Outcome]

const decoder = new TextDecoder()
const encoder = new TextEncoder()

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
function expectEqual(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return
  throw new Error(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
}
async function eventually(
  check: () => Promise<boolean> | boolean,
  label: string,
  observed: () => unknown = () => "",
): Promise<void> {
  const deadline = performance.now() + DEADLINE_MS
  while (!(await check())) {
    if (performance.now() > deadline)
      throw new Error(`Deadline: ${label} ${JSON.stringify(observed())}`)
    await sleep(10)
  }
}

/** A hidden page gets no animation frames, and those it asked for arrive once it is shown. */
class PageVisibility {
  #hidden = false
  readonly #held: FrameRequestCallback[] = []
  readonly #native = globalThis.requestAnimationFrame.bind(globalThis)

  constructor() {
    globalThis.requestAnimationFrame = (callback) =>
      this.#native((time) => {
        if (this.#hidden) this.#held.push(callback)
        else callback(time)
      })
  }
  hide(): void {
    this.#hidden = true
  }
  show(): void {
    this.#hidden = false
    for (const callback of this.#held.splice(0)) this.#native(callback)
  }
  restore(): void {
    this.show()
    globalThis.requestAnimationFrame = this.#native
  }
}

/** The guest's stdin and stdout, one line at a time. */
class Guest {
  readonly #lines: string[] = []
  #partial = ""
  #input!: ReadableStreamDefaultController<Uint8Array>
  readonly command
  readonly client: Promise<DisplayGpuClient>
  readonly session: GraphicsSession

  constructor(runtime: Runtime, display: RuntimeDisplay) {
    const opened = Promise.withResolvers<DisplayGpuClient>()
    this.client = opened.promise
    this.session = display.createGraphicsSession(opened.resolve)
    this.command = runtime.spawn("/bin/present", [], {
      graphics: this.session,
      stdin: new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.#input = controller
        },
      }),
      stdout: {
        onChunk: (chunk) => {
          const lines = (this.#partial + decoder.decode(chunk)).split("\n")
          this.#partial = lines.pop()!
          this.#lines.push(...lines)
          return undefined
        },
      },
    })
  }
  async line(): Promise<string> {
    let exited: string | undefined
    void this.command.result.then((result) => {
      exited = `${JSON.stringify(result.exit)} ${decoder.decode(result.stderr.bytes)}`
    })
    await eventually(() => {
      if (exited !== undefined && !this.#lines.length) throw new Error(`Guest ended: ${exited}`)
      return this.#lines.length > 0
    }, "guest output")
    return this.#lines.shift()!
  }
  async ask(request: string): Promise<string> {
    this.#input.enqueue(encoder.encode(`${request}\n`))
    return this.line()
  }
  async present(colour: Colour): Promise<number> {
    const reply = await this.ask(colour)
    const ticket = /^TICKET (\d+)$/.exec(reply)?.[1]
    if (!ticket) throw new Error(`Frame refused: ${reply}`)
    return Number(ticket)
  }
  async events(expected: string): Promise<void> {
    let last = ""
    await eventually(
      async () => (last = await this.ask("events")) === `EVENTS ${expected}`,
      `events ${expected}`,
      () => last,
    )
  }
  async finish(): Promise<void> {
    this.#input.close()
    const result = await this.command.result
    expectEqual(result.exit?.code, 0, `guest exit ${decoder.decode(result.stderr.bytes)}`)
    this.session.revoke()
  }
}

class Commit {
  outcome: Outcome = Outcome.waiting
  constructor(binding: DisplayGpuBinding, ticket: number) {
    binding.commit(ticket).then(
      () => (this.outcome = Outcome.shown),
      () => (this.outcome = Outcome.refused),
    )
  }
  async becomes(outcome: Outcome, label: string): Promise<void> {
    await eventually(() => this.outcome !== Outcome.waiting, `${label} commit`)
    expectEqual(this.outcome, outcome, `${label} commit`)
  }
}

class Fixture {
  readonly visibility = new PageVisibility()
  readonly canvas = document.createElement("canvas")
  readonly surface: DisplaySurface
  #generation = 0

  constructor(
    readonly runtime: Runtime,
    readonly display: RuntimeDisplay,
    readonly serviceWorker: () => Worker,
  ) {
    this.canvas.width = this.canvas.height = FRAME_SIZE
    document.body.append(this.canvas)
    this.surface = display.createSurface(this.canvas)
  }
  async guest(mode: "fifo" | "mailbox"): Promise<{ guest: Guest; binding: DisplayGpuBinding }> {
    const guest = new Guest(this.runtime, this.display)
    expectEqual(await guest.line(), "READY", "guest start")
    return { guest, binding: await this.bind(guest, mode) }
  }
  async bind(guest: Guest, mode: "fifo" | "mailbox"): Promise<DisplayGpuBinding> {
    const binding = await (await guest.client).bind(this.surface, ++this.#generation)
    expectEqual(await guest.ask(`${mode} ${binding.id}`), "BOUND", "bind")
    return binding
  }
  pixel(): number[] {
    const probe = new OffscreenCanvas(FRAME_SIZE, FRAME_SIZE)
    const context = probe.getContext("2d")!
    context.drawImage(this.canvas, 0, 0)
    return Array.from(context.getImageData(FRAME_SIZE / 2, FRAME_SIZE / 2, 1, 1).data.slice(0, 3))
  }
  async shows(colour: Colour): Promise<void> {
    const wanted = JSON.stringify(COLOURS[colour])
    await eventually(
      () => JSON.stringify(this.pixel()) === wanted,
      `${colour} on the canvas`,
      () => this.pixel(),
    )
  }
  async snapshot(): Promise<Record<string, unknown>> {
    const id = crypto.randomUUID()
    const worker = this.serviceWorker()
    const reply = Promise.withResolvers<Record<string, unknown>>()
    const listener = ({ data }: MessageEvent) => {
      if (data?.testId === id) reply.resolve(data.gpuSnapshot)
    }
    worker.addEventListener("message", listener)
    worker.postMessage({ test: "snapshot", id })
    try {
      return await reply.promise
    } finally {
      worker.removeEventListener("message", listener)
    }
  }
  async staged(frames: number, label: string): Promise<void> {
    expectEqual((await this.snapshot()).stagedPixelBytes, frames * FRAME_BYTES, label)
  }
  async released(label: string): Promise<void> {
    await eventually(async () => {
      const state = await this.snapshot()
      return (
        state.stagedPixelBytes === 0 && state.frameTexturesLive === 0 && state.connections === 0
      )
    }, `${label} releases its frames`)
  }
}

/** The newest frame wins, and every commit, credit and frame comes back. */
async function replacesWhileHidden(fixture: Fixture): Promise<void> {
  const { guest, binding } = await fixture.guest("mailbox")
  const first = new Commit(binding, await guest.present("red"))
  await first.becomes(Outcome.shown, "visible")
  await fixture.shows("red")
  fixture.visibility.hide()
  await sleep(SETTLE_MS)
  const tickets = [
    await guest.present("green"),
    await guest.present("red"),
    await guest.present("blue"),
  ]
  await fixture.staged(2, "frames held while hidden")
  await guest.events("credits=1 lost=0 failed=0")
  const [oldest, middle, newest] = tickets.map((ticket) => new Commit(binding, ticket))
  await oldest!.becomes(Outcome.shown, "oldest")
  await middle!.becomes(Outcome.shown, "replaced")
  await guest.events("credits=3 lost=0 failed=0")
  await fixture.staged(1, "frames held after the newest commit")
  await sleep(SETTLE_MS)
  expectEqual(fixture.pixel(), COLOURS.red, "hidden page")
  expectEqual(newest!.outcome, Outcome.waiting, "newest commit")
  fixture.visibility.show()
  await fixture.shows("blue")
  await guest.events("credits=4 lost=0 failed=0")
  await guest.finish()
  await fixture.released("finished guest")
}

/**
 * A program that draws and goes quiet still shows its last frame, here with a compositor that
 * commits a frame only once it has an answer for the one before.
 */
async function showsTheLastFrame(fixture: Fixture, colours: readonly Colour[]): Promise<void> {
  const { guest, binding } = await fixture.guest("mailbox")
  const unanswered = 1
  fixture.visibility.hide()
  await sleep(SETTLE_MS)
  let answered = 0
  let committed = Promise.resolve()
  for (const colour of colours) {
    const ticket = await guest.present(colour)
    committed = committed.then(() => binding.commit(ticket)).then(() => void answered++)
  }
  await eventually(
    () => answered === colours.length - unanswered,
    "a hidden page answers all but the last frame",
    () => answered,
  )
  await sleep(SETTLE_MS)
  expectEqual(answered, colours.length - unanswered, "last frame waits for the page")
  fixture.visibility.show()
  await committed
  await fixture.shows(colours.at(-1)!)
  await guest.finish()
}

/**
 * While the compositor commits nothing, frames are refused in time. Then it catches up one commit
 * at a time, on a hidden page and with the newest frame gone.
 */
async function floodStaysBounded(fixture: Fixture): Promise<void> {
  const { guest, binding } = await fixture.guest("mailbox")
  const before = (await fixture.snapshot()).pixelMemoryBytes
  fixture.visibility.hide()
  await sleep(SETTLE_MS)
  const accepted = FRAME_LIMIT.mailbox
  expectEqual(
    await guest.ask(`flood ${FLOOD_FRAMES}`),
    `FLOODED last=${accepted} refused=${FLOOD_FRAMES - accepted}`,
    "flood",
  )
  await fixture.staged(2, "frames held by a flood")
  expectEqual(
    (await fixture.snapshot()).pixelMemoryBytes,
    Number(before) + 2 * FRAME_BYTES,
    "flood",
  )
  await guest.events("credits=0 lost=0 failed=0")
  await binding.abandon(accepted)
  for (let ticket = 1; ticket < accepted; ticket++) await binding.commit(ticket)
  await guest.events(`credits=${accepted - 1} lost=0 failed=0`)
  fixture.visibility.show()
  await new Commit(binding, await guest.present("blue")).becomes(Outcome.shown, "after the flood")
  await fixture.shows("blue")
  await guest.finish()
}

/** A window that resizes or closes gives up both frames, and the guest can bind again. */
async function unbindsWithFramesHeld(fixture: Fixture): Promise<void> {
  const { guest, binding } = await fixture.guest("mailbox")
  fixture.visibility.hide()
  await sleep(SETTLE_MS)
  const committed = new Commit(binding, await guest.present("red"))
  await sleep(SETTLE_MS)
  expectEqual(committed.outcome, Outcome.waiting, "only frame")
  const uncommitted = await guest.present("green")
  await committed.becomes(Outcome.shown, "frame with a newer one behind")
  await fixture.staged(2, "frames held before unbinding")
  await binding.dispose()
  await fixture.staged(0, "frames held after unbinding")
  await guest.events("credits=0 lost=1 failed=0")
  await new Commit(binding, uncommitted).becomes(Outcome.refused, "late")
  const next = await fixture.bind(guest, "mailbox")
  const shown = new Commit(next, await guest.present("blue"))
  fixture.visibility.show()
  await shown.becomes(Outcome.shown, "rebound")
  await fixture.shows("blue")
  await guest.finish()
}

async function killedWithFramesHeld(fixture: Fixture): Promise<void> {
  const { guest, binding } = await fixture.guest("mailbox")
  fixture.visibility.hide()
  await sleep(SETTLE_MS)
  const committed = new Commit(binding, await guest.present("red"))
  const uncommitted = await guest.present("green")
  await committed.becomes(Outcome.shown, "frame with a newer one behind")
  await fixture.staged(2, "frames held before the kill")
  await guest.command.signal(Signal.SIGKILL)
  expectEqual((await guest.command.result).exit?.kind, "signaled", "killed guest")
  await new Commit(binding, uncommitted).becomes(Outcome.refused, "killed")
  await fixture.released("killed guest")
  guest.session.revoke()
  fixture.visibility.show()
}

/** One frame at a time: the next one is refused until a page tick shows the first. */
async function fifoWaits(fixture: Fixture): Promise<void> {
  const { guest, binding } = await fixture.guest("fifo")
  fixture.visibility.hide()
  await sleep(SETTLE_MS)
  const first = new Commit(binding, await guest.present("green"))
  expectEqual(await guest.ask("red"), "TIMEOUT", "second frame")
  await fixture.staged(1, "frames held by FIFO")
  await guest.events("credits=0 lost=0 failed=0")
  await sleep(SETTLE_MS)
  expectEqual(first.outcome, Outcome.waiting, "hidden FIFO commit")
  fixture.visibility.show()
  await first.becomes(Outcome.shown, "FIFO")
  await fixture.shows("green")
  await guest.events("credits=1 lost=0 failed=0")
  const second = new Commit(binding, await guest.present("red"))
  await second.becomes(Outcome.shown, "second FIFO")
  await fixture.shows("red")
  await guest.finish()
}

const scenarios = {
  replacesWhileHidden,
  showsTheLastOfTwo: (fixture: Fixture) => showsTheLastFrame(fixture, ["red", "blue"]),
  showsTheLastOfMany: (fixture: Fixture) =>
    showsTheLastFrame(fixture, ["red", "green", "red", "green", "blue"]),
  floodStaysBounded,
  unbindsWithFramesHeld,
  killedWithFramesHeld,
  fifoWaits,
}

/** @browserEntry */
export async function runPresentSuite(): Promise<readonly string[]> {
  const workers: Worker[] = []
  const runtime = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(3 * 1024 ** 3),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    workers: {
      fs: `/${runtimeHostEntries.fs}`,
      processOwner: `/${runtimeHostEntries.processOwner}`,
      preview1: `/${runtimeHostEntries.preview1}`,
      notification: `/${runtimeHostEntries.notification}`,
      display: () => {
        const worker = new Worker(DISPLAY_WORKER, { type: "module" })
        workers.push(worker)
        return worker
      },
    },
    filesystem: { storage: "memory" },
  })
  try {
    const response = await fetch("/present.wasm")
    if (!response.ok) throw new Error("Missing compiled present fixture")
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.writeFile(
      "/bin/present",
      new Uint8Array(await response.arrayBuffer()),
      { mode: 0o755 },
    )
    const fixture = new Fixture(runtime, await runtime.display(), () => workers.at(-1)!)
    try {
      for (const [name, scenario] of Object.entries(scenarios)) {
        await scenario(fixture).catch((error: unknown) => {
          throw new Error(`${name}: ${String(error)}`)
        })
      }
    } finally {
      fixture.visibility.restore()
    }
    return Object.keys(scenarios)
  } finally {
    await runtime.dispose()
  }
}
