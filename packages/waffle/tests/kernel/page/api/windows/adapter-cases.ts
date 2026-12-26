/** Windows and the graphics card in a page that also has programs with JavaScript of their own. */
import { addScripts } from "../adapters/cases.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { settled } from "../files/cases.ts"
import {
  CARD,
  CARD_DISPLAY,
  counted,
  counting,
  freedTo,
  isClear,
  isRed,
  newCanvas,
  NOTHING,
  showRed,
  until,
  withCard,
} from "./cases.ts"

const SCRIPTS = "/usr/bin/js"
/** Says that it runs, and then goes on for good. */
const STAYS = ["-e", 'os.write("it runs\\n"); return new Promise(() => {})']
const SAYS = "it runs\n"

/** What a program prints, once `SAYS` is in it. */
function heard(): {
  readonly said: Promise<string>
  readonly stdout: { readonly onChunk: (chunk: Uint8Array) => undefined }
} {
  const { promise: said, resolve } = Promise.withResolvers<string>()
  let all = ""
  const onChunk = (chunk: Uint8Array): undefined => {
    all += textOf(chunk)
    if (all.includes(SAYS)) resolve(all)
  }
  return { said, stdout: { onChunk } }
}

type Begin = (own: Place, canvas: HTMLCanvasElement) => Promise<unknown>
const showsPicture: Begin = async ({ runtime }, canvas) => showRed(await runtime.display(), canvas)
const runsScript: Begin = async (own) => {
  await addScripts(own, SCRIPTS)
  return own.runtime.run(SCRIPTS, STAYS, { env: ENV })
}
/** What begins, and with how many new Workers the runtime ends. The last of them is made then, and hasn't said a word. */
const ENDS: readonly { readonly begin: readonly Begin[]; readonly workers: number }[] = [
  { begin: [showsPicture], workers: 1 },
  { begin: [runsScript], workers: 1 },
  { begin: [showsPicture, runsScript], workers: 2 },
  { begin: [showsPicture, runsScript], workers: 3 },
]
/** The Workers, timers and memory that are left of a runtime that ends in the middle of a start. */
async function leftBy({ begin, workers }: (typeof ENDS)[number]): Promise<unknown> {
  const before = counted()
  return counting(async (counts) => {
    const own = new Place(CARD_DISPLAY)
    const canvas = newCanvas()
    try {
      await own.runtime.filesystem.ready()
      const wanted = counts.left.workers + workers
      const begun = begin.map((start) => start(own, canvas).catch(() => {}))
      while (counts.left.workers < wanted) await sleep(0)
      await own.runtime.dispose()
      await Promise.all(begun)
      return [await settled(counts), await freedTo(before)]
    } finally {
      canvas.remove()
    }
  })
}

export const besideAdapters: readonly PageCase[] = [
  {
    name: "a program with JavaScript of its own starts others that use the card, beside a picture and a connection",
    right: [true, "open 0\nask 0\n0", true, false],
    got: (place) =>
      withCard(place, async ({ place: own, display, session, start, clients }) => {
        const canvas = newCanvas()
        try {
          await showRed(display, canvas)
          const holder = start("open", "wait")
          await until(() => clients.length === 1)
          await addScripts(own, SCRIPTS)
          const script = "const { status, out } = os.run('card open ask'); os.write(out + status)"
          const options = { env: ENV, graphics: session }
          const { stdout } = await own.runtime.run(SCRIPTS, ["-e", script], options)
          const isShown = await until(isRed(canvas))
          const isOver = clients[0]!.signal.aborted
          await holder.kill()
          return [clients.length > 0, textOf(stdout.bytes), isShown, isOver]
        } finally {
          canvas.remove()
        }
      }),
  },
  {
    name: "exec to a program with JavaScript of its own ends the connection and frees its memory",
    right: [`open 0\nmet 0\n${SAYS}`, true, true, ["open 0", "ask 0"]],
    got: (place) =>
      withCard(place, async ({ place: own, session, card, clients, heralds }) => {
        await addScripts(own, SCRIPTS)
        // The Workers and the memory of such programs come with the first one.
        await own.runtime.run(SCRIPTS, ["-e", ""], { env: ENV })
        const before = counted()
        const { said, stdout } = heard()
        const steps = ["open", "met", "to", SCRIPTS].concat(STAYS)
        const options = { env: ENV, graphics: session, stdin: heralds(), stdout }
        const program = own.runtime.spawn(CARD, steps, options)
        const isOver = await until(() => clients[0]?.signal.aborted === true)
        const isFree = await freedTo(before)
        const printed = await said
        await program.kill()
        const [lines] = await card("open", "ask")
        return [printed, isOver, isFree, lines]
      }),
  },
  {
    name: "the end of a runtime takes a picture, a connection and a program with JavaScript of its own along",
    right: [SAYS, true, NOTHING, true],
    async got({ runtime }) {
      await runtime.dispose()
      const before = counted()
      return counting(async (counts) => {
        const own = new Place(CARD_DISPLAY)
        const canvas = newCanvas()
        try {
          const display = await own.runtime.display()
          await showRed(display, canvas)
          await until(isRed(canvas))
          const opened = Promise.withResolvers<void>()
          const graphics = display.createGraphicsSession(() => opened.resolve())
          own.runtime.spawn(CARD, ["open", "wait"], { env: ENV, graphics }).result.catch(() => {})
          await addScripts(own, SCRIPTS)
          const { said, stdout } = heard()
          own.runtime.spawn(SCRIPTS, STAYS, { env: ENV, graphics, stdout }).result.catch(() => {})
          const [printed] = await Promise.all([said, opened.promise])
          await own.runtime.dispose()
          const isGone = await until(isClear(canvas))
          return [printed, isGone, await settled(counts), await freedTo(before)]
        } finally {
          await own.runtime.dispose()
          canvas.remove()
        }
      })
    },
  },
  {
    name: "a runtime that ends while the Workers of its display and of its first program with JavaScript of its own start leaves nothing",
    right: ENDS.map(() => [NOTHING, true]),
    async got({ runtime }) {
      await runtime.dispose()
      const all: unknown[] = []
      for (const end of ENDS) all.push(await leftBy(end))
      return all
    },
  },
]
