/** A page's windows and the graphics card of its programs, in a real browser: what they show, and what is left of them. */
import { defaultSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { pageSharedMemoryLedger } from "../../../../../memory/reservations.ts"
import type {
  DisplayGpuClient,
  GraphicsSession,
  RuntimeDisplay,
} from "../../../../../browser/display/owner.ts"
import { LocalOp, type LocalSocketEvent } from "../../../../../kernel/page/types/network.ts"
import type { CommandResult, RunningCommand } from "../../../../../kernel/page/types/commands.ts"
import type { PageCases } from "../browser.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { outputOf } from "../boot/tools.ts"
import { settled } from "../files/cases.ts"
import { count, type Counting } from "../files/leftovers.ts"
import { Service } from "../network/service.ts"
import { THREADS_BYTES } from "../observe/limits.ts"

export const CARD = "/usr/bin/card"
/** The same with a second thread, see card-threads.c. */
const THREADS = "/usr/bin/card-threads"
/** What signal handlers do meanwhile, see card-signals.c. */
const SIGNALS = "/usr/bin/card-signals"
const ROUNDS = 40
const SIDE = 4
const REOPENS = 40
const FORKS = 5
const MET = "met"
const PIXEL_BYTES = 4
const RED = [255, 0, 0, 255]
const LOOKS = 250
const LOOK_MS = 20
/** It stands beside the page. */
export const CARD_DISPLAY = { workers: { display: "card-worker.js" } }

export function newCanvas(): HTMLCanvasElement {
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
export const showRed = (display: RuntimeDisplay, canvas: HTMLCanvasElement): Promise<void> =>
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
export async function until(isSo: () => boolean): Promise<boolean> {
  for (let look = 0; look < LOOKS && !isSo(); look++) await sleep(LOOK_MS)
  return isSo()
}
export const isRed = (canvas: HTMLCanvasElement) => () => String(seen(canvas)) === String(RED)
export const isClear = (canvas: HTMLCanvasElement) => () => seen(canvas).every((part) => part === 0)

/** A connection has more shared memory than this, and the rest that a page makes meanwhile has less. */
const CONNECTION_BYTES = 4 * 1024 * 1024
const ledger = () => pageSharedMemoryLedger(defaultSharedMemoryPlatform).snapshot()
/** Shared memory that the page counts, in bytes. */
export const counted = (): number => ledger().reservedBytes
/** Whether the page counts a memory of a program with threads. */
const countsThreads = (): boolean =>
  ledger().holders.some(({ declaredBytes }) => declaredBytes === THREADS_BYTES)

/** True once no more than `before` is there again, or how many bytes more. What is less than a connection may wait for the collector. */
export async function freedTo(before: number): Promise<true | number> {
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
  /** Both of a program with two threads. */
  readonly threads: Pick<Desk, "card" | "start">
  /** And of one with signal handlers. */
  readonly signals: Pick<Desk, "card" | "start">
}
/**
 * What the page counts once the first program with threads has run. Its memory stays for the next one. The page hears of it by a
 * message, which can come after the end of the program, so a look right then may miss it.
 */
async function countedAfterThreads({ threads }: Pick<Desk, "threads">): Promise<number> {
  if (!(await until(() => !countsThreads())))
    throw new Error("an earlier runtime has left its memory")
  await threads.card()
  if (!(await until(countsThreads)))
    throw new Error("the page has not heard of the program's memory")
  return counted()
}
const resultOf = ({ stdout, exit }: CommandResult) =>
  [textOf(stdout.bytes).trim().split("\n"), exit?.status] as const
export async function withCard<T>(
  { runtime }: Place,
  work: (desk: Desk) => Promise<T>,
): Promise<T> {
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
    const startOf =
      (path: string): Desk["start"] =>
      (...steps) => {
        herald = undefined
        const input = steps.includes(MET) ? { stdin: heralds() } : {}
        return place.runtime.spawn(path, steps, { env: ENV, graphics: session, ...input })
      }
    const both = (path: string): Desk["threads"] => {
      const start = startOf(path)
      return { start, card: async (...steps) => resultOf(await start(...steps).result) }
    }
    const more = { threads: both(THREADS), signals: both(SIGNALS) }
    return await work({ place, display, session, clients, heralds, ...more, ...both(CARD) })
  } finally {
    await place.runtime.dispose()
  }
}
/** What a page hears from its service in `/tmp/service` of each program that connects: process and generation. */
async function peersOf({ runtime }: Place, work: () => Promise<unknown>): Promise<string[]> {
  const network = await runtime.network()
  const { handle: directory, release } = await runtime.filesystem.directoryHandle("/tmp")
  const credentials = { pid: 0, uid: 1000, gid: 1000 }
  const listener = await network.listenLocal({ directory, name: "service", credentials })
  release()
  const peers: string[] = []
  new Service(listener.port, (client, { pid }, generation) => {
    peers.push(`${pid}.${generation}`)
    return client.close()
  })
  try {
    await work()
    return peers
  } finally {
    await listener.close()
    listener.port.close()
  }
}
/** The same: whether each program may use the card. */
async function rightsOf(
  { runtime }: Place,
  work: () => Promise<unknown>,
): Promise<(boolean | undefined)[]> {
  const network = await runtime.network()
  const { handle: directory, release } = await runtime.filesystem.directoryHandle("/tmp")
  const credentials = { pid: 0, uid: 1000, gid: 1000 }
  const { port, close } = await network.listenLocal({ directory, name: "service", credentials })
  release()
  const rights: (boolean | undefined)[] = []
  port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op !== LocalOp.Accepted) return
    rights.push(data.graphicsEligible)
    port.postMessage({ op: LocalOp.Close, id: rights.length, client: data.client })
  }
  try {
    await work()
    return rights
  } finally {
    await close()
    port.close()
  }
}
/** Counts Workers and timers around a runtime of its own. */
export async function counting<T>(work: (counts: Counting) => Promise<T>): Promise<T> {
  const counts = count()
  try {
    return await work(counts)
  } finally {
    counts.stop()
  }
}
export const NOTHING = { workers: 0, timers: 0 }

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
        const own = new Place()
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
    name: "boot gives process 1, its next image and its child separate graphics connections",
    right: ["open 0", "ask -8", "open 0", "child", "ask -8", "open 0", "ask 0"],
    got: (place) =>
      withCard(place, async ({ place: own, session }) => {
        const args = ["open", "exec", "ask", "open", "fork", "ask", "open", "ask"]
        const system = await own.runtime.boot(CARD, { args, env: ENV, graphics: session })
        await system.result
        return (await outputOf(system.console)).trim().split("\r\n")
      }),
  },
  {
    name: "boot without a session starts no display Worker",
    right: ["open -43\r\n", 0],
    async got({ runtime }) {
      await runtime.dispose()
      let attempts = 0
      const display = (): never => {
        attempts++
        throw new Error("Unexpected display Worker")
      }
      const own = new Place({ workers: { display } })
      try {
        const system = await own.runtime.boot(CARD, { args: ["open"] })
        await system.result
        return [await outputOf(system.console), attempts]
      } finally {
        await own.runtime.dispose()
      }
    },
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
    right: [["open 0", "met 0", "child", "ask -8", "open 0", "met 0", "ask 0"], 0, 2, [1, 0]],
    got: (place) =>
      withCard(place, async ({ card, clients }) => {
        const [lines, status] = await card("open", MET, "fork", "ask", "open", MET, "ask")
        const pids = new Set(clients.map(({ pid }) => pid))
        return [lines, status, pids.size, clients.map(({ generation }) => generation)]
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
    name: "after exec the card is free, also when a thread of the last program has ended",
    right: ["+open", "open"].map((open) => [[`${open} 0`, "+end 0", "ask -8", "open 0"], 0]),
    got: (place) =>
      withCard(place, async ({ threads }) => [
        await threads.card("+open", "+end", "exec", "ask", "open"),
        await threads.card("open", "+end", "exec", "ask", "open"),
      ]),
  },
  {
    name: "after exec the card is free, also while a forked child computes",
    right: Array.from({ length: FORKS }, () => [["open 0", "ask -8", "open 0"], 0]),
    got: (place) =>
      withCard(place, async ({ card }) => {
        const all: unknown[] = []
        for (let round = 0; round < FORKS; round++)
          all.push(await card("open", "child", "exec", "ask", "open"))
        return all
      }),
  },
  {
    name: "a connection and its memory go with their program, also when the next one never uses the card",
    right: [true, true, "it runs"],
    got: (place) =>
      withCard(place, async ({ start, clients }) => {
        const before = counted()
        // The next one waits for a client that never comes.
        const program = start("open", MET, "exec", MET)
        const isOver = await until(() => clients[0]?.signal.aborted === true)
        const isFree = await freedTo(before)
        const state = await Promise.race([program.result.then(() => "it is over"), "it runs"])
        await program.kill()
        return [isOver, isFree, state]
      }),
  },
  {
    name: "a service hears that a program may use the card, before it opens it and after exec",
    right: [[true, true], [false]],
    got: (place) =>
      withCard(place, async ({ place: own, card }) => {
        const may = await rightsOf(own, () => card("service", "exec", "service"))
        const mayNot = await rightsOf(own, () => own.runtime.run(CARD, ["service"], { env: ENV }))
        return [may, mayNot]
      }),
  },
  {
    name: "a program has the same process and generation at the card and at a socket",
    right: [[1, 2, 1, 2], true],
    got: (place) =>
      withCard(place, async ({ place: own, card, clients }) => {
        const program = ["open", MET, "service"]
        const steps = program.concat("exec", program)
        const peers = await peersOf(own, async () => {
          await card(...steps)
          await card(...steps)
        })
        const names = clients.map(({ pid, generation }) => `${pid}.${generation}`)
        return [clients.map(({ generation }) => generation), String(names) === String(peers)]
      }),
  },
  {
    name: "all threads share a connection, and it outlives the one that has opened it",
    right: [
      ["open 0", "+ask 0", "+nobodys -8", "+close 0", "ask -64", "+open 0", "+end 0", "ask 0"],
      0,
    ],
    got: (place) =>
      withCard(place, ({ threads }) =>
        threads.card("open", "+ask", "+nobodys", "+close", "ask", "+open", "+end", "ask"),
      ),
  },
  {
    name: "a second thread can't read while one waits, and the reply goes to the first",
    right: [["open 0", "busy -10", "send 0", "join true", "close 0"], 0],
    got: (place) =>
      withCard(place, async ({ threads }) => {
        const [lines, status] = await threads.card("open", "&wait", "busy", "send", "join", "close")
        // How many bytes came.
        return [lines.map((line) => line.replace(/^join [1-9]\d*$/, "join true")), status]
      }),
  },
  {
    name: "of two threads that open the card at once one is too late, and both can use it",
    right: [["join -33", "open 0"].toSorted(), 0, ["ask 0", "+ask 0"]],
    got: (place) =>
      withCard(place, async ({ threads }) => {
        const [lines, status] = await threads.card("&open", "open", "join", "ask", "+ask")
        const isMainLate = lines.includes("open -33") && lines.includes("join 0")
        const opened = isMainLate ? ["join -33", "open 0"] : lines.slice(0, 2).toSorted()
        return [opened, status, lines.slice(2)]
      }),
  },
  {
    name: "exec and the end of a program with a thread that waits for the card end its connection",
    right: [["open 0", "met 0", "ask -8", "open 0", "met 0"], 0, [true, true], true],
    got: (place) =>
      withCard(place, async ({ threads, clients }) => {
        const before = await countedAfterThreads({ threads })
        const [lines, status] = await threads.card("open", MET, "&wait", "exec", "ask", "open", MET)
        const program = threads.start("open", "&wait", "busy", "join")
        const first = clients.length
        await until(() => clients.length > first)
        await program.kill()
        const ended = [clients[0]!, clients.at(-1)!].map(({ signal }) => signal)
        await until(() => ended.every(({ aborted }) => aborted))
        return [lines, status, ended.map(({ aborted }) => aborted), await freedTo(before)]
      }),
  },
  {
    name: "each program after an exec finds the card free, while a thread of the last one opens it all the time",
    right: [["rounds 0, open 0"], 0],
    got: (place) => withCard(place, ({ threads }) => threads.card("rounds", String(ROUNDS))),
  },
  {
    name: "a handler that runs exec in the middle of a wait leaves the next program a card of its own",
    right: [["open 0", "open 0", "ask 0"], 0],
    got: (place) => withCard(place, ({ signals }) => signals.card("exec")),
  },
  {
    name: "a program that jumps out of a wait opens the card again",
    right: [["open 0", "close 0", "open 0", "ask 0"], 0],
    got: (place) => withCard(place, ({ signals }) => signals.card("jump")),
  },
  {
    name: "a thread that ends in the middle of its wait lets the others read",
    right: [["open 0", "busy -10", "leave 0", "ask 0", "close 0", "open 0", "ask 0"], 0],
    got: (place) =>
      withCard(place, ({ threads }) =>
        threads.card("open", "&wait", "busy", "leave", "ask", "close", "open", "ask"),
      ),
  },
  {
    name: "no handler runs in the middle of a command that waits for room",
    right: [["open 0", "append 0", "inside 0", "ask 0"], 0],
    got: (place) => withCard(place, ({ signals }) => signals.card("append")),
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
    right: [["open 0", "last -64", "open -64"], 0, "Error: Revoked graphics session"],
    got: (place) =>
      withCard(place, async ({ place: own, start, session }) => {
        const said = Promise.withResolvers<void>()
        const program = own.runtime.spawn(CARD, ["open", "last", "open"], {
          env: ENV,
          graphics: session,
          stdout: { onChunk: (): undefined => void said.resolve() },
        })
        // The page hears of a client before that one knows that it has the card.
        await said.promise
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
