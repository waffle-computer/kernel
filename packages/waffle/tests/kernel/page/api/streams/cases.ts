/** Input and output of commands with the real programs, in a real browser. */
import type { CommandOptions } from "../../../../../kernel/page/types/commands.ts"
import { nextTurn } from "../../../../../kernel/tables/sleep.ts"
import { comes, DASH, ENV, type PageCase, type Place, sleep, textOf } from "../case.ts"

const MIB = 1024 * 1024
const CAT = "/usr/bin/cat"
const EXITED = { kind: "exited", code: 0, status: 0 }
const KILLED = { kind: "signaled", code: 9, status: 137 }
/** As much as a turn may bring, twice: a turn of the case can meet two of the page's. */
const MOST_IN_A_TURN = 2 * 256 * 1024 + 65_536
const MUCH = 100_000_000
/** What an application does with each chunk. */
const SLOW_MS = 1
/** Far more than anything here takes. */
const HANG_MS = 10_000
/** Long enough for many turns of the page. */
const SETTLE_MS = 50
const Y = 0x79
const LINE_END = 0x0a
const PATTERN = 251
const COMMANDS = 20
/** More than fit into the kernel's table of processes, which has 128 rows. */
const MANY = 300
/** Not all rows are taken here: the requests to start need blocks, of which there are fewer, and the programs need memory of the browser. */
const FEWEST = 64
/** The kernel says the first. The second comes from Chromium, which has no memory for so many programs. */
const NO_ROOM: readonly string[] = ["EAGAIN", "ENOMEM"]

const encoder = new TextEncoder()
const messageOf = (error: unknown): string => String((error as Error).message ?? error)
const patterned = (size: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).map((_, at) => at % PATTERN)
function isPatterned(bytes: Uint8Array, from: number): boolean {
  return bytes.every((byte, at) => byte === (from + at) % PATTERN)
}
function busy(ms: number): void {
  const end = performance.now() + ms
  while (performance.now() < end);
}

/** `yes` through a callback that takes its time and keeps its chunks. */
async function slowPage({ runtime }: Place): Promise<unknown> {
  let count = 0
  let isRight = true
  let inTurn = 0
  let most = 0
  let isOver = false
  const onChunk = (bytes: Uint8Array): undefined => {
    const first = count % 2
    isRight &&= bytes.every((byte, at) => byte === ((first + at) % 2 === 0 ? Y : LINE_END))
    count += bytes.length
    inTurn += bytes.length
    busy(SLOW_MS)
    // It may keep the chunk for itself, as `postMessage` does with what is transferred. Then the chunk is empty.
    structuredClone(bytes, { transfer: [bytes.buffer as ArrayBuffer] })
  }
  const turns = (async (): Promise<void> => {
    while (!isOver) {
      await nextTurn()
      most = Math.max(most, inTurn)
      inTurn = 0
    }
  })()
  const { exit, stdout } = await runtime.run(DASH, ["-c", `yes | head -c ${MUCH}`], {
    env: ENV,
    stdout: { limitBytes: 0, onChunk },
  })
  isOver = true
  await turns
  return [exit, count, isRight, stdout.bytes.length, stdout.truncated, most <= MOST_IN_A_TURN]
}
/** A stream of `chunks` pieces that counts how often it was asked and told to stop. */
function source(chunks: number, size: number) {
  const seen = { pulls: 0, cancels: 0 }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulls === chunks) return controller.close()
      controller.enqueue(patterned(PATTERN * size))
      seen.pulls++
    },
    cancel: () => void seen.cancels++,
  })
  return { stream, seen }
}
const failing = async (
  { runtime }: Place,
  onChunk: () => unknown,
  more: Partial<CommandOptions> = {},
): Promise<string> =>
  runtime
    .run(DASH, ["-c", "yes"], {
      env: ENV,
      ...more,
      stdout: { onChunk: onChunk as () => undefined },
    })
    .then(() => "it went on", messageOf)

/** Run the SDK fixture against each core. FIONREAD alone cannot distinguish an empty pipe from EOF. */
async function deferred({ runtime }: Place, method: string, text: string): Promise<unknown> {
  let opened = 0
  const stdin = () => {
    opened++
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (text) controller.enqueue(encoder.encode(text))
        controller.close()
      },
    })
  }
  const { exit, stdout } = await runtime.run("/usr/bin/threaded-generator", [method], { stdin })
  return [exit, textOf(stdout.bytes), opened]
}

export const streamCases: readonly PageCase[] = [
  {
    name: "a deferred input opens on a request for the unread byte count",
    right: [EXITED, "h", 1],
    got: (place) => deferred(place, "--unread", "hello"),
  },
  ...["--nonblock", "--poll", "--select", "--epoll"].map((method) => ({
    name: `a deferred input gives a byte and EOF with ${method}`,
    right: [
      [EXITED, "h", 1],
      [EXITED, "end\n", 1],
    ],
    async got(place: Place) {
      return [await deferred(place, method, "hello"), await deferred(place, method, "")]
    },
  })),
  {
    name: "yes | head ends",
    right: { out: "y\ny\ny\n", err: "", exit: EXITED },
    got: (place) => place.sh("yes | head -n 3"),
  },
  {
    name: "100 MB with a slow page",
    right: [EXITED, MUCH, true, 0, true, true],
    got: slowPage,
  },
  {
    name: "a callback that throws ends its command, and nothing of it is left",
    right: ["enough", {}],
    async got(place) {
      let calls = 0
      let message = ""
      const left = await place.left(async () => {
        message = await failing(place, () => {
          if (++calls === 10) throw new Error("enough")
        })
      })
      return [calls === 10 ? message : `it was called ${calls} times`, left]
    },
  },
  {
    name: "a callback that answers with a promise ends its command, and its rejection is no error of the page",
    right: ["Command output callbacks must return undefined synchronously", 1, 0],
    async got(place) {
      let calls = 0
      let errors = 0
      const count = (): void => void errors++
      addEventListener("unhandledrejection", count)
      const message = await failing(place, () => {
        calls++
        return Promise.reject(new Error("nobody hears of this"))
      })
      await sleep(SETTLE_MS)
      removeEventListener("unhandledrejection", count)
      return [message, calls, errors]
    },
  },
  {
    name: "a source that fails ends its command",
    right: ["no more", {}],
    async got(place) {
      let message = ""
      const left = await place.left(async () => {
        const stdin = new ReadableStream<Uint8Array>({
          pull: () => Promise.reject(new Error("no more")),
        })
        message = await place.runtime.run(CAT, [], { stdin }).then(() => "it went on", messageOf)
      })
      return [message, left]
    },
  },
  {
    name: "16 MiB in and out at the same time",
    right: [EXITED, 16 * MIB, true],
    async got({ runtime }) {
      let count = 0
      let isRight = true
      const onChunk = (bytes: Uint8Array): undefined => {
        isRight &&= isPatterned(bytes, count)
        count += bytes.length
      }
      const stdin = patterned(16 * MIB)
      const { exit } = await runtime.run(CAT, [], { stdin, stdout: { limitBytes: 0, onChunk } })
      return [exit, count, isRight]
    },
  },
  {
    name: "a stream is read to its end and not cancelled",
    right: [40 * PATTERN * 1000, true, { pulls: 40, cancels: 0 }, true],
    async got({ runtime }) {
      const { stream, seen } = source(40, 1000)
      const { stdout } = await runtime.run(CAT, [], {
        stdin: stream,
        stdout: { limitBytes: MUCH },
      })
      return [stdout.bytes.length, isPatterned(stdout.bytes, 0), seen, stream.locked]
    },
  },
  {
    name: "a program that wants only the beginning ends though its source goes on",
    right: ["\u0000\u0001\u0002", 1, true],
    async got({ runtime }) {
      const { stream, seen } = source(Infinity, 1000)
      const { stdout } = await runtime.run("/usr/bin/head", ["-c", "3"], { stdin: stream })
      return [textOf(stdout.bytes), seen.cancels, stream.locked]
    },
  },
  {
    name: "a source with nothing to give hears at once that its program reads no more, and the program goes on",
    right: [true, "on\n", KILLED, 1],
    async got({ runtime }) {
      const told = Promise.withResolvers<void>()
      let cancels = 0
      const cancel = (): void => {
        cancels++
        told.resolve()
      }
      const said = Promise.withResolvers<void>()
      const command = runtime.spawn(DASH, ["-c", "exec <&-; echo on; exec sleep 1000"], {
        env: ENV,
        stdin: new ReadableStream<Uint8Array>({ cancel }),
        stdout: { onChunk: (): undefined => void said.resolve() },
      })
      const isTold = await comes(told.promise, HANG_MS)
      // The page may hear of its input before the program has said anything.
      await comes(said.promise, HANG_MS)
      const { stdout, exit } = await command.kill()
      return [isTold, textOf(stdout.bytes), exit, cancels]
    },
  },
  {
    name: "a source that sends a chunk away before the program has it ends its command, and nothing is left",
    right: ["Command stdin was transferred or shrunk before the program had all of it", 1, {}],
    async got(place) {
      let message = ""
      let cancels = 0
      const left = await place.left(async () => {
        const chunk = patterned(MIB)
        const stdin = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(chunk),
          cancel: () => void cancels++,
        })
        const said = Promise.withResolvers<void>()
        const onChunk = (): undefined => void said.resolve()
        const options = { env: ENV, stdin, stdout: { onChunk } }
        // It reads a little, so the page is in the middle of the chunk.
        const go = "/tmp/go"
        const script = `head -c 10; until test -e ${go}; do sleep 0.01; done; exec cat >/dev/null`
        const { result } = place.runtime.spawn(DASH, ["-c", script], options)
        const outcome = result.then(() => "it went on", messageOf)
        await said.promise
        structuredClone(chunk, { transfer: [chunk.buffer] })
        await place.runtime.filesystem.writeFile(go, "")
        message = await outcome
      })
      return [message, cancels, left]
    },
  },
  {
    name: "a page can send the empty outputs of a command away",
    right: ["", "", "hi\n"],
    async got({ runtime }) {
      const { stdout, stderr } = await runtime.run(DASH, ["-c", "true"], { env: ENV })
      const transfer = [stdout.bytes.buffer, stderr.bytes.buffer] as ArrayBuffer[]
      const sent = structuredClone([stdout, stderr], { transfer })
      const next = await runtime.run(DASH, ["-c", "echo hi"], { env: ENV })
      return sent.concat(next.stdout).map(({ bytes }) => textOf(bytes))
    },
  },
  {
    name: "a kill tells the source and keeps what was printed",
    right: ["on\n", KILLED, "kill", 1],
    async got({ runtime }) {
      const said = Promise.withResolvers<void>()
      let cancels = 0
      const stdin = new ReadableStream<Uint8Array>({ cancel: () => void cancels++ })
      const command = runtime.spawn(DASH, ["-c", "echo on; cat"], {
        env: ENV,
        stdin,
        stdout: { onChunk: (): undefined => void said.resolve() },
      })
      await said.promise
      const { stdout, exit, stopRequested } = await command.kill()
      return [textOf(stdout.bytes), exit, stopRequested, cancels]
    },
  },
  {
    name: "dispose() in the middle tells the source, and calls nothing afterwards",
    right: ["Runtime was disposed while running a command", 1, 0],
    async got({ runtime }) {
      const said = Promise.withResolvers<void>()
      let cancels = 0
      let late = 0
      let isDisposed = false
      const onChunk = (): undefined => {
        if (isDisposed) late++
        said.resolve()
      }
      const command = runtime.spawn(DASH, ["-c", "yes"], {
        env: ENV,
        stdin: new ReadableStream<Uint8Array>({ cancel: () => void cancels++ }),
        stdout: { onChunk },
      })
      const message = command.result.then(() => "it went on", messageOf)
      await said.promise
      await runtime.dispose()
      isDisposed = true
      const answer = await message
      await sleep(SETTLE_MS)
      return [answer, cancels, late]
    },
  },
  {
    name: "/dev/stdin is the input, also with a long environment",
    right: ["hello", "hello"],
    async got({ runtime }) {
      const read = async (env: Record<string, string>): Promise<string> => {
        const { stdout } = await runtime.run(CAT, ["/dev/stdin"], {
          stdin: encoder.encode("hello"),
          env,
        })
        return textOf(stdout.bytes)
      }
      return [await read({}), await read({ PAYLOAD: "x".repeat(949) })]
    },
  },
  {
    name: "closed streams are closed for the program",
    right: [1, 1, 0],
    async got({ runtime }) {
      const code = async (options: Partial<CommandOptions>): Promise<number | undefined> =>
        (await runtime.run(CAT, [], options)).exit?.code
      const stdin = encoder.encode("in")
      return [
        await code({ stdin: "closed" }),
        await code({ stdin, stdout: "closed" }),
        await code({ stdin, stderr: "closed" }),
      ]
    },
  },
  {
    name: "many commands at once get their own bytes, and leave nothing behind",
    right: [Array.from({ length: COMMANDS }, () => true), {}],
    async got(place) {
      let all: boolean[] = []
      const one = async (_: unknown, at: number): Promise<boolean> => {
        const stdin = new Uint8Array(MIB).fill(at)
        const stdout = { limitBytes: MIB }
        const { stdout: out } = await place.runtime.run(CAT, [], { stdin, stdout })
        return out.bytes.length === MIB && out.bytes.every((byte) => byte === at)
      }
      const left = await place.left(async () => {
        all = await Promise.all(Array.from({ length: COMMANDS }, one))
      })
      return [all, left]
    },
  },
  {
    name: "of 300 commands at once many run, the others say that there is no room, and nothing is left",
    right: [true, [], ["exited 0"], {}],
    async got(place) {
      let ran = 0
      const wrong = new Set<unknown>()
      const ends = new Set<string>()
      const one = async (): Promise<void> => {
        const { exit } = await place.runtime.run(CAT)
        if (exit?.kind === "start-failed") {
          if (!NO_ROOM.includes(exit.error)) wrong.add(exit.error)
          return
        }
        ran++
        ends.add(`${exit?.kind} ${exit?.code}`)
      }
      const left = await place.left(() => Promise.all(Array.from({ length: MANY }, one)))
      return [ran >= FEWEST, Array.from(wrong), Array.from(ends), left]
    },
  },
]
