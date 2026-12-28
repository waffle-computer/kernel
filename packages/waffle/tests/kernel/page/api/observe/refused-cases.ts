/** A program with threads for which there is no memory never begins, whoever starts it, and all others go on. */
import { MAX_MEMORIES } from "../../../../../kernel/core.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { ENV, type PageCase, Place, textOf } from "../case.ts"
import { atMost, emptySystem, reaches, reserved, THREADS_BYTES } from "./limits.ts"

const STAYS = "/usr/bin/stays"
const BASH = "/usr/bin/bash"
/** Starts `STAYS` for each line that it reads, and says how that has ended. */
const STARTS = `while read -r; do ${STAYS} </dev/null; echo "status $?"; done`
const LINE = new TextEncoder().encode("\n")
/** What each of them prints last before it waits. */
const [BEGUN, ENDED] = [/begun\n$/, /status \d+\n$/]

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
/** What comes of a program that the page itself starts. */
async function started({ runtime }: Place): Promise<readonly unknown[]> {
  const { exit, stdout } = await runtime.run(STAYS)
  return [exit?.kind === "start-failed" ? exit.error : exit?.status, textOf(stdout.bytes)]
}
/** `many` programs with threads run, and there is no room for one more. Then one of them ends. */
async function crowded(many: number, empty: number, options: RuntimeOptions) {
  const own = new Place(options)
  try {
    await own.runtime.filesystem.ready()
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
      await own.left(async () => refused.push(await shell.asked(ENDED))),
    ]
    const more = reserved(own) - full
    const ended = [await running.pop()!.end()]
    const next = [await shell.asked(ENDED), await started(own)]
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
  refused: [["ENOMEM", ""], "status 126\n"],
  // Nothing is there that was not there before.
  left: [{}, {}],
  more: 0,
  next: ["begun\nstatus 0\n", [0, "begun\n"]],
  isWell: true,
  shell: [0, `${BASH}: line 1: ${STAYS}: Out of memory\n`],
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
