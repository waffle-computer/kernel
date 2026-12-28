/** A program with threads for which there is no memory never begins, whoever starts it, and all others go on. */
import { MAX_MEMORIES } from "../../../../../kernel/core.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { ENV, type PageCase, Place, textOf } from "../case.ts"
import { atMost, emptySystem, reaches, reserved, THREADS_BYTES } from "./limits.ts"

const STAYS = "/usr/bin/stays"
/** The same as a file that the image doesn't know. A Worker starts that as a job of its own, when the program before it is gone already. */
const OTHER = "/tmp/stays"
const BOTH = [STAYS, OTHER]
/** An empty custom section with the name "x". With that it is another file, and the same program. */
const SECTION = Uint8Array.of(0, 2, 1, 120)
const BASH = "/usr/bin/bash"
/** Starts one after the other for each line that it reads, and says how each has ended. */
const STARTS = `while read -r; do for one in ${BOTH.join(" ")}; do $one </dev/null; echo "status $?"; done; echo over; done`
const LINE = new TextEncoder().encode("\n")
/** What each of them prints last before it waits. */
const [BEGUN, OVER] = [/begun\n$/, /over\n$/]

/** A program that runs until its input ends. */
class Running {
  private input: ReadableStreamDefaultController<Uint8Array> | undefined
  private printed = ""
  private hear = (): void => {}
  private readonly result: ReturnType<Place["runtime"]["run"]>
  private readonly over: Promise<never>

  constructor({ runtime }: Place, path: string, args: readonly string[] = []) {
    const stdin = new ReadableStream<Uint8Array>({ start: (input) => void (this.input = input) })
    this.result = runtime.run(path, args, {
      env: ENV,
      stdin,
      stdout: {
        onChunk: (chunk) => {
          this.printed += textOf(chunk)
          this.hear()
        },
      },
    })
    this.over = this.result.then(() => Promise.reject(new Error(`${path} has ended`)))
    this.over.catch(() => {})
  }
  /** What it has printed since the last look, once that ends with `last`. */
  async said(last: RegExp): Promise<string> {
    while (!last.test(this.printed)) {
      const news = Promise.withResolvers<void>()
      this.hear = news.resolve
      await Promise.race([news.promise, this.over])
    }
    const { printed } = this
    this.printed = ""
    return printed
  }
  /** Gives it a line, and answers what it says to that. */
  asked(last: RegExp): Promise<string> {
    this.input!.enqueue(LINE)
    return this.said(last)
  }
  /** Its status, and its errors. */
  async end(): Promise<readonly [number | null | undefined, string]> {
    this.input!.close()
    const { exit, stderr } = await this.result
    return [exit?.status, textOf(stderr.bytes)]
  }
}
/** What comes of each of the two when the page itself starts it. */
async function started({ runtime }: Place): Promise<readonly unknown[]> {
  const found: unknown[] = []
  for (const path of BOTH) {
    const { exit, stdout } = await runtime.run(path)
    found.push(exit?.kind === "start-failed" ? exit.error : exit?.status, textOf(stdout.bytes))
  }
  return found
}
/** `many` programs with threads run, and there is no room for one more. Then one of them ends. */
async function crowded(many: number, empty: number, options: RuntimeOptions) {
  const own = new Place(options)
  try {
    const { filesystem } = own.runtime
    await filesystem.ready()
    const program = (await filesystem.readFile(STAYS))!
    const other = new Uint8Array(program.length + SECTION.length)
    other.set(program)
    other.set(SECTION, program.length)
    await filesystem.writeFile(OTHER, other, { mode: 0o755 })
    const shell = new Running(own, BASH, ["-c", STARTS])
    const running: Running[] = []
    for (let at = 0; at < many; at++) {
      const one = new Running(own, STAYS)
      await one.said(BEGUN)
      running.push(one)
    }
    const full = empty + many * THREADS_BYTES
    const isFull = await reaches(own, full)
    const refused: unknown[] = []
    const left = [
      await own.left(async () => refused.push(await started(own))),
      await own.left(async () => refused.push(await shell.asked(OVER))),
    ]
    const more = reserved(own) - full
    const ended = [await running.pop()!.end()]
    const next = [await shell.asked(OVER), await started(own)]
    for (const one of running) ended.push(await one.end())
    const isWell = ended.every(([status, errors]) => status === 0 && errors === "")
    return { isFull, refused, left, more, next, isWell, shell: await shell.end() }
  } finally {
    await own.runtime.dispose()
    await reaches(own, 0)
  }
}
const right = {
  isFull: true,
  refused: [["ENOMEM", "", "ENOMEM", ""], "status 126\nstatus 126\nover\n"],
  // Nothing is there that was not there before.
  left: [{}, {}],
  more: 0,
  next: ["begun\nstatus 0\nbegun\nstatus 0\nover\n", [0, "begun\n", 0, "begun\n"]],
  isWell: true,
  shell: [0, BOTH.map((path) => `${BASH}: line 1: ${path}: Out of memory\n`).join("")],
}
const FEW = 2

export const refusedCases: readonly PageCase[] = [
  {
    name: "a program that the page's limit has no room for never begins, started by the page or by a shell, and the next one does",
    right,
    async got(place) {
      const empty = await emptySystem(place)
      return crowded(FEW, empty, { sharedMemory: atMost(empty + FEW * THREADS_BYTES) })
    },
  },
  {
    name: "one more program with threads than there can be never begins, started by the page or by a shell, and the next one does",
    right,
    got: async (place) => crowded(MAX_MEMORIES, await emptySystem(place), {}),
  },
]
