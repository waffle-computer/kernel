/** A page's windows and the graphics card of its programs, in a real browser: what they show, and what is left of them. */
import { defaultSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { pageSharedMemoryLedger } from "../../../../../memory/reservations.ts"
import type {
  DisplayGpuClient,
  GraphicsSession,
  RuntimeDisplay,
} from "../../../../../browser/display/owner.ts"
import type { RunningCommand } from "../../../../../kernel/page/types/commands.ts"
import type { PageCases } from "../browser.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { settled } from "../files/cases.ts"
import { count, type Counting } from "../files/leftovers.ts"

const CARD = "/usr/bin/card"
const SIDE = 4
const REOPENS = 40
const MET = "met"
const PIXEL_BYTES = 4
const RED = [255, 0, 0, 255]
const LOOKS = 250
const LOOK_MS = 20
/** Both Workers stand beside the page. */
const DISPLAY = { workers: { display: "display-worker.js" } }
const CARD_DISPLAY = { workers: { display: "card-worker.js" } }

function newCanvas(): HTMLCanvasElement {
  const canvas = Object.assign(document.createElement("canvas"), { width: SIDE, height: SIDE })
  document.body.append(canvas)
  return canvas
}
/** Blue, green, red and one byte that means nothing. */
function redPixels(): ArrayBuffer {
  const pixels = new Uint8Array(SIDE * SIDE * PIXEL_BYTES)
  for (let at = 2; at < pixels.length; at += PIXEL_BYTES) pixels[at] = 255
  return pixels.buffer
}
const showRed = (display: RuntimeDisplay, canvas: HTMLCanvasElement): Promise<void> =>
  display.createSurface(canvas).presentShm({
    width: SIDE,
    height: SIDE,
    format: display.formats.Xrgb8888,
    pixels: redPixels(),
  })
/** What somebody who looks at the page sees in its middle. */
function seen(canvas: HTMLCanvasElement): number[] {
  const copy = new OffscreenCanvas(1, 1).getContext("2d")!
  copy.drawImage(canvas, SIDE / 2, SIDE / 2, 1, 1, 0, 0, 1, 1)
  return Array.from(copy.getImageData(0, 0, 1, 1).data)
}
async function until(isSo: () => boolean): Promise<boolean> {
  for (let look = 0; look < LOOKS && !isSo(); look++) await sleep(LOOK_MS)
  return isSo()
}
const isRed = (canvas: HTMLCanvasElement) => () => String(seen(canvas)) === String(RED)
const isClear = (canvas: HTMLCanvasElement) => () => seen(canvas).every((part) => part === 0)

/** A connection has more shared memory than this, and the rest that a page makes meanwhile has less. */
const CONNECTION_BYTES = 4 * 1024 * 1024
/** Shared memory that the page counts, in bytes. */
function counted(): number {
  const platform = defaultSharedMemoryPlatform
  return pageSharedMemoryLedger(platform).snapshot().reservedBytes
}

/** True once no more than `before` is there again, or how many bytes more. What is less than a connection may wait for the collector. */
async function freedTo(before: number): Promise<true | number> {
  await until(() => counted() - before < CONNECTION_BYTES)
  const more = counted() - before
  return more < CONNECTION_BYTES || more
}

/** A runtime whose programs may use the card, and what the page has heard of them. */
interface Desk {
  readonly place: Place
  readonly display: RuntimeDisplay
  readonly session: GraphicsSession
  readonly clients: DisplayGpuClient[]
  /** An input that has one byte for each client that the page meets from now on. The step "met" takes one. */
  heralds(): ReadableStream<Uint8Array>
  /** Its lines, and how it has ended. */
  card(...steps: readonly string[]): Promise<readonly [string[], number | null | undefined]>
  start(...steps: readonly string[]): RunningCommand
}
async function withCard<T>({ runtime }: Place, work: (desk: Desk) => Promise<T>): Promise<T> {
  await runtime.dispose()
  const place = new Place(CARD_DISPLAY)
  try {
    const display = await place.runtime.display()
    // The memory of the system itself comes with the start.
    await place.runtime.filesystem.ready()
    const clients: DisplayGpuClient[] = []
    let herald: ReadableStreamDefaultController<Uint8Array> | undefined
    const heralds = (): ReadableStream<Uint8Array> =>
      new ReadableStream({ start: (controller) => void (herald = controller) })
    const session = display.createGraphicsSession((client) => {
      clients.push(client)
      herald?.enqueue(Uint8Array.of(1))
    })
    const start: Desk["start"] = (...steps) => {
      const input = steps.includes(MET) ? { stdin: heralds() } : {}
      return place.runtime.spawn(CARD, steps, { env: ENV, graphics: session, ...input })
    }
    const card: Desk["card"] = async (...steps) => {
      const { stdout, exit } = await start(...steps).result
      return [textOf(stdout.bytes).trim().split("\n"), exit?.status]
    }
    return await work({ place, display, session, clients, heralds, start, card })
  } finally {
    await place.runtime.dispose()
  }
}
/** Counts Workers and timers around a runtime of its own. */
async function counting<T>(work: (counts: Counting) => Promise<T>): Promise<T> {
  const counts = count()
  try {
    return await work(counts)
  } finally {
    counts.stop()
  }
}
const NOTHING = { workers: 0, timers: 0 }

const LEFT = "a page that is left takes its picture, its Workers and the program on the card along"
const HIDDEN = "a page that gets no frames cleans up as well"
/** What a page in a frame tells the one around it. */
const READY = "ready"
const isInFrame = (): boolean => parent !== globalThis.window

interface Beside {
  readonly frame: HTMLIFrameElement
  readonly answer: Promise<string | undefined>
}
/** Begins the case `name` in this page once more, beside itself, and answers when that page says that it is ready. */
async function beside(name: string): Promise<Beside> {
  const frame = document.createElement("iframe")
  frame.src = location.href
  document.body.append(frame)
  await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }))
  const { pageCases } = frame.contentWindow as unknown as { readonly pageCases: PageCases }
  const ready = Promise.withResolvers<void>()
  addEventListener("message", ({ data }) => data === READY && ready.resolve(), { once: true })
  const answer = pageCases.run(`windows: ${name}`)
  await Promise.race([ready.promise, answer])
  return { frame, answer }
}
/** Each Worker of a system holds a lock as long as it lives, and so does the display's in these tests. */
async function heldLocks(): Promise<string[]> {
  const { held = [] } = await navigator.locks.query()
  return held.map(({ name }) => String(name))
}
const displays = async (): Promise<number> =>
  (await heldLocks()).filter((name) => name.startsWith("display:")).length
async function displayBegins(): Promise<boolean> {
  for (let look = 0; look < LOOKS && (await displays()) === 0; look++) await sleep(LOOK_MS)
  return (await displays()) === 1
}

export const windowsCases: readonly PageCase[] = [
  {
    name: "a canvas shows the pixels of the page, and the end leaves neither a picture nor a Worker",
    right: [true, true, NOTHING],
    async got({ runtime }) {
      await runtime.dispose()
      return counting(async (counts) => {
        const own = new Place(DISPLAY)
        const canvas = newCanvas()
        try {
          await showRed(await own.runtime.display(), canvas)
          const shown = await until(isRed(canvas))
          await own.runtime.dispose()
          return [shown, await until(isClear(canvas)), await settled(counts)]
        } finally {
          await own.runtime.dispose()
          canvas.remove()
        }
      })
    },
  },
  {
    name: "a program talks to the card, closes it and opens it again",
    right: [
      [
        "flags -28",
        "open 0",
        "met 0",
        "id 1",
        "ask 0",
        "poll 0",
        "open -33",
        "nobodys -8",
        "far -28",
      ].concat(["close 0", "close 0", "ask -64", "open 0", "met 0", "id 2", "ask 0"]),
      0,
      [1, 1],
    ],
    got: (place) =>
      withCard(place, async ({ card, clients }) => {
        const steps = ["flags", "open", MET, "id", "ask", "poll", "open", "nobodys", "far"]
        const [lines, status] = await card(
          ...steps.concat(["close", "close", "ask", "open", MET, "id", "ask"]),
        )
        return [lines, status, clients.map(({ generation }) => generation)]
      }),
  },
  {
    name: "a program opens the card again at once, however often",
    right: [["open 0"].concat(...Array.from({ length: REOPENS }, () => ["close 0", "open 0"])), 0],
    got: (place) =>
      withCard(place, ({ card }) =>
        card("open", ...Array.from({ length: REOPENS }, () => ["close", "open"]).flat()),
      ),
  },
  {
    name: "each of many questions gets its answer, and their rings begin again",
    right: [["open 0", "often 0"], 0],
    got: (place) => withCard(place, ({ card }) => card("open", "often")),
  },
  {
    name: "without a session there is no card, and only a program that opens one starts the display's Worker",
    right: [["open -43"], 0, ["flags -28"], 0, ["open 0"], 1],
    got: (place) =>
      withCard(place, async ({ place: own, card }) => {
        const { stdout } = await own.runtime.run(CARD, ["open"], { env: ENV })
        const found: unknown[] = [[textOf(stdout.bytes).trim()], await displays()]
        for (const step of ["flags", "open"]) {
          const [lines] = await card(step)
          found.push(lines)
          // Its Worker says so soon after it has begun.
          if (step === "open") await displayBegins()
          found.push(await displays())
        }
        return found
      }),
  },
  {
    name: "a program that a shell starts has the card of the shell's session",
    right: ["open 0\nmet 0\nask 0\n", true],
    got: (place) =>
      withCard(place, async ({ place: own, session, clients, heralds }) => {
        const options = { graphics: session, stdin: heralds() }
        const { out } = await own.sh("true; card open met ask; true", options)
        return [out, clients.length === 1]
      }),
  },
  {
    name: "a forked child doesn't have its parent's connection, and opens its own",
    right: [["open 0", "met 0", "child", "ask -8", "open 0", "met 0", "ask 0"], 0, 2],
    got: (place) =>
      withCard(place, async ({ card, clients }) => {
        const [lines, status] = await card("open", MET, "fork", "ask", "open", MET, "ask")
        return [lines, status, new Set(clients.map(({ pid }) => pid)).size]
      }),
  },
  {
    name: "exec ends the connection, and the next program is another client",
    right: [["open 0", "met 0", "ask -8", "open 0", "met 0", "ask 0"], 0, [1, 2], 1, true],
    got: (place) =>
      withCard(place, async ({ card, clients }) => {
        const [lines, status] = await card("open", MET, "exec", "ask", "open", MET, "ask")
        const pids = new Set(clients.map(({ pid }) => pid))
        const generations = clients.map(({ generation }) => generation)
        return [lines, status, generations, pids.size, clients[0]!.signal.aborted]
      }),
  },
  {
    name: "a killed program leaves no connection and no memory, and its session goes on",
    right: [true, true, true, ["open 0", "ask 0"]],
    got: (place) =>
      withCard(place, async ({ card, start, clients }) => {
        const before = counted()
        const program = start("open", "wait")
        await until(() => clients.length === 1)
        const hasMemory = counted() - before > CONNECTION_BYTES
        await program.kill()
        const isOver = await until(() => clients[0]!.signal.aborted)
        const isFree = await freedTo(before)
        const [lines] = await card("open", "ask")
        return [hasMemory, isOver, isFree, lines]
      }),
  },
  {
    name: "a revoked session wakes a program that waits, and gives no card to the next one",
    right: [["open 0", "wait -64", "open -64"], 0, "Error: Revoked graphics session"],
    got: (place) =>
      withCard(place, async ({ start, session, clients }) => {
        const program = start("open", "wait", "open")
        await until(() => clients.length === 1)
        session.revoke()
        const { stdout, exit } = await program.result
        const lines = textOf(stdout.bytes).trim().split("\n")
        try {
          start("open")
          return "started"
        } catch (error) {
          return [lines, exit?.status, String(error)]
        }
      }),
  },
  {
    name: "commands that mean nothing end the connection, and nobody else's",
    right: [["open 0", "bad 0", "wait 24", "wait -64", "close 0", "open 0", "ask 0"], 0],
    got: (place) =>
      withCard(place, ({ card }) => card("open", "bad", "wait", "wait", "close", "open", "ask")),
  },
  {
    name: "the end of a runtime whose program waits for the card leaves no Worker and no memory",
    right: [NOTHING, true],
    async got({ runtime }) {
      await runtime.dispose()
      const before = counted()
      return counting(async (counts) => {
        const own = new Place(CARD_DISPLAY)
        const display = await own.runtime.display()
        const opened = Promise.withResolvers<void>()
        const graphics = display.createGraphicsSession(() => opened.resolve())
        own.runtime.spawn(CARD, ["open", "wait"], { env: ENV, graphics }).result.catch(() => {})
        await opened.promise
        await own.runtime.dispose()
        return [await settled(counts), await freedTo(before)]
      })
    },
  },
  {
    name: HIDDEN,
    right: [true, true, true, true],
    async got(place) {
      if (!isInFrame()) {
        await place.runtime.dispose()
        const { frame, answer } = await beside(HIDDEN)
        const wrong = await answer
        frame.remove()
        return wrong ?? [true, true, true, true]
      }
      const canvas = newCanvas()
      const seenByEnd = await withCard(place, async ({ display, start, clients }) => {
        await showRed(display, canvas)
        const isShown = await until(isRed(canvas))
        const before = counted()
        const program = start("open", "wait")
        await until(() => clients.length === 1)
        // The browser gives no frames to what it doesn't show.
        frameElement!.setAttribute("style", "display: none")
        await program.kill()
        const isOver = await until(() => clients[0]!.signal.aborted)
        return [isShown, isOver, await freedTo(before)]
      })
      return seenByEnd.concat(await until(isClear(canvas)))
    },
  },
  {
    name: LEFT,
    right: [true, []],
    async got(place) {
      if (isInFrame()) {
        return withCard(place, async ({ display, start, clients }) => {
          await showRed(display, newCanvas())
          start("open", "wait").result.catch(() => {})
          await until(() => clients.length === 1)
          parent.postMessage(READY, location.origin)
          return new Promise(() => {})
        })
      }
      await place.runtime.dispose()
      const { frame } = await beside(LEFT)
      const lived = await displayBegins()
      frame.remove()
      for (let look = 0; look < LOOKS && (await heldLocks()).length > 0; look++)
        await sleep(LOOK_MS)
      return [lived, await heldLocks()]
    },
  },
]
