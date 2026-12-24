/** What a runtime does in Node and Bun that a page doesn't, or does in another way. */
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Worker as Thread } from "node:worker_threads"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { DASH, ENV, type PageCase, Place, textOf } from "../case.ts"

/** Compiled programs beside those of the system, by name. */
export const outside: Record<string, string> = {}

const TOOL = "/usr/bin/tool"
const LARGE_BYTES = 1 << 18
const FORKED = "child\nparent of 3\n"

/** A module with so many zeros behind it that a Worker of its own prepares it. They are in a section of their own. */
function enlarged(program: Uint8Array): Uint8Array {
  const size = LARGE_BYTES + 2
  const header = [0, (size & 0x7f) | 0x80, ((size >> 7) & 0x7f) | 0x80, size >> 14, 1, 0x78]
  const large = new Uint8Array(program.length + header.length + LARGE_BYTES)
  large.set(program)
  large.set(header, program.length)
  return large
}
async function runs(
  { runtime }: Pick<Place, "runtime">,
  path: string,
  ...args: readonly string[]
): Promise<unknown> {
  const { exit, stdout, stderr } = await runtime.run(path, args, { env: ENV })
  return [textOf(stdout.bytes) + textOf(stderr.bytes), exit?.status]
}
/** How the first call fails with these options. */
async function refusal(place: Place, options: RuntimeOptions): Promise<string> {
  await place.runtime.dispose()
  const { runtime } = new Place(options)
  const error = await runtime.filesystem.ready().then(
    () => new Error("it started"),
    (reason: Error) => reason,
  )
  await runtime.dispose()
  return `${error.name}: ${error.message}`
}

const RUNTIMES = 30
/** The engines first keep some memory for what comes next. */
const WARM = 10
const FILE_BYTES = 16 << 20
const MIB = 1 << 20
/** Together, the runtimes after the first ten hold twenty such files. */
const MOST_MIB = 160
/** How much memory this process has more, in MiB, at its least after ten more runtimes. */
async function growth(): Promise<number> {
  const used: number[] = []
  const file = new Uint8Array(FILE_BYTES).fill(1)
  for (let i = 0; i < RUNTIMES; i++) {
    const { runtime } = new Place()
    await runtime.filesystem.writeFile("/work/file", file)
    await runtime.run(DASH, ["-c", "cat /work/file | wc -c"], { env: ENV })
    await runtime.dispose()
    used.push(process.memoryUsage.rss() / MIB)
  }
  return Math.min(...used.slice(-WARM)) - Math.min(...used.slice(WARM, -WARM))
}

/** The clock of this process, which its runtime hands to all threads. */
const now = (): number => performance.timeOrigin + performance.now()
/** Two of them may be apart by the steps in which an engine counts. */
const CLOSE_MS = 0.2
const LATE_MS = 10_000

export interface Second {
  /** The suite's file, as the first thread has it. */
  readonly setup: string
}
/** Reads and writes the same file as the case below, in a runtime of its own. `host.ts` calls it in a second thread. */
export async function second(): Promise<unknown> {
  const { runtime } = new Place()
  const before = await runtime.filesystem.readText("/tmp/whose")
  await runtime.filesystem.writeFile("/tmp/whose", "second")
  const [said] = (await runs({ runtime }, DASH, "-c", "cat /tmp/whose")) as [string]
  await runtime.dispose()
  return [before ?? "nothing", said]
}

export const hostCases: readonly PageCase[] = [
  {
    name: "a program comes from a file of this computer",
    right: ["plain ran\n", 0],
    async got(place) {
      const wasm = pathToFileURL(outside.plain!)
      const { runtime } = place
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, wasm }] }])
      return runs(place, TOOL)
    },
  },
  {
    name: "a program that isn't there is an error of the one who installs it",
    right: ["error", "ENOENT", 126],
    async got({ runtime }) {
      const wasm = new URL("file:///nowhere/tool.wasm")
      const told: { kind: string; error?: unknown }[] = []
      const onLoad = (_: unknown, state: (typeof told)[number]): void => void told.push(state)
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, wasm }] }], {
        onLoad,
      })
      const { exit } = await runtime.run("/bin/sh", ["-c", TOOL], { env: ENV })
      const { kind, error } = told.at(-1)!
      return [kind, (error as NodeJS.ErrnoException).code, exit?.status]
    },
  },
  {
    name: "a large program is prepared in a thread of its own",
    right: ["plain ran\n", 0],
    async got(place) {
      const source = async (): Promise<Uint8Array> => enlarged(await readFile(outside.plain!))
      const { runtime } = place
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, source }] }])
      return runs(place, TOOL)
    },
  },
  {
    name: "a program that nobody has prepared can fork",
    right: [FORKED, 0],
    async got(place) {
      const source = (): Promise<Uint8Array> => readFile(outside.forker!)
      const { runtime } = place
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, source }] }])
      return runs(place, TOOL)
    },
  },
  {
    name: "an option that only a page can serve is refused",
    right: [
      'StorageUnavailableError: Only a page can keep files with storage: "opfs"',
      "TypeError: The option workers is for pages. Node and Bun start their own threads",
    ],
    got: async (place) => [
      await refusal(place, { filesystem: { storage: "opfs" } }),
      await refusal(place, { workers: { program: "/worker.js" } }),
    ],
  },
  {
    name: "a runtime ends while its programs compute, and while they wait",
    right: ["ended", "disposed"],
    async got({ runtime }) {
      const all = ["while :; do :; done", "sleep 1000", "sleep 1000 | cat"].map((script) =>
        runtime.run("/bin/sh", ["-c", script], { env: ENV }),
      )
      const ended = Promise.allSettled(all)
      await runtime.run("/bin/sh", ["-c", "sleep 0.2"], { env: ENV })
      await runtime.dispose()
      await ended
      return ["ended", runtime.disposed ? "disposed" : "alive"]
    },
  },
  {
    name: "programs in several threads see one clock, which is the one of this process",
    right: [],
    async got({ runtime }) {
      const wrong: unknown[] = []
      const expect = (what: string, value: number, least: number, most: number): void => {
        if (!(value >= least - CLOSE_MS && value <= most + CLOSE_MS))
          wrong.push([what, least, value, most])
      }
      const sh = async (script: string): Promise<string> =>
        textOf((await runtime.run(DASH, ["-c", script], { env: ENV })).stdout.bytes)
      let least = now()
      for (const script of ["clock says", "clock says | cat", "cat /dev/null | clock says"]) {
        const told = Number((await sh(script)).split(" ")[0]) / 1e6
        expect(script, told, least, now())
        least = told
      }
      // The shortest way of a time through a pipe, in microseconds.
      const took = Number(await sh("clock sends 200 | clock receives")) / 1000
      expect("through a pipe", took, 0, LATE_MS)
      return wrong
    },
  },
  {
    name: "another thread has a runtime of its own at the same time",
    right: { second: ["nothing", "second"], first: ["first", 0] },
    async got(place) {
      await place.runtime.filesystem.writeFile("/tmp/whose", "first")
      const thread = new Thread(process.argv[1]!, {
        workerData: { setup: process.argv[2]! } satisfies Second,
      })
      const answer = Promise.withResolvers<unknown>()
      thread.once("message", answer.resolve)
      thread.once("error", answer.reject)
      const got = await answer.promise
      await thread.terminate()
      return { second: got, first: await runs(place, DASH, "-c", "cat /tmp/whose") }
    },
  },
  {
    name: "memory doesn't grow with the runtimes that have ended",
    right: "it doesn't",
    async got(place) {
      await place.runtime.dispose()
      const more = await growth()
      return more < MOST_MIB ? "it doesn't" : `${more.toFixed()} MiB more`
    },
  },
]
