/** What a runtime does in Node and Bun that a page doesn't, or does in another way. */
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Worker as Thread } from "node:worker_threads"
import type { PreparedReceipt } from "../../../../../core/wasi/prepared-receipt.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { DASH, ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { endBusy } from "../terminals/cases.ts"
import { running } from "./running.ts"

/** Compiled programs beside those of the system. */
export interface Outside {
  /** Where each is, by name. */
  readonly files: Readonly<Record<string, string>>
  /** What the build says about those that it has prepared. */
  readonly receipts: readonly PreparedReceipt[]
}
export const outside: { all?: Outside } = {}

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
const fileOf = (name: string): string => outside.all!.files[name]!
/** The program and the receipt of its build. */
async function prepared(name: string): Promise<{ wasm: URL; prepared: PreparedReceipt }> {
  const file = fileOf(name)
  const sha256 = createHash("sha256")
    .update(await readFile(file))
    .digest("hex")
  const receipt = outside.all!.receipts.find(({ output }) => output.sha256 === sha256)!
  return { wasm: pathToFileURL(file), prepared: receipt }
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

/** Node tells of the first thread long before the start is over. In Bun these are all in vain, and the runtime ends after its start. */
const LOOKS = 500

const RUNTIMES = 30
/** The engines first keep some memory for what comes next. */
const WARM = 10
const MIB = 1 << 20
const FILE_BYTES = 8 * MIB
/** A third of what twenty such files take. */
const MOST_MIB = 50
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
/** Of 200 times that go from one thread to another, the fastest needs less. */
const FAST_MS = 4
/** How long the fastest of the times took that a program reads from its clock and sends here. */
async function shortestWay({ runtime }: Place): Promise<number> {
  let least = Infinity
  const onChunk = (bytes: Uint8Array): undefined => {
    const at = now()
    for (const sent of new BigInt64Array(bytes.slice().buffer))
      least = Math.min(least, at - Number(sent) / 1e6)
  }
  await runtime.run("/usr/bin/clock", ["sends", "200"], { env: ENV, stdout: { onChunk } })
  return least
}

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
      const wasm = pathToFileURL(fileOf("plain"))
      const { runtime } = place
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, wasm }] }])
      return runs(place, TOOL, "ran")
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
      const source = async (): Promise<Uint8Array> => enlarged(await readFile(fileOf("plain")))
      const { runtime } = place
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, source }] }])
      return runs(place, TOOL, "ran")
    },
  },
  {
    name: "a program can fork, with the tool for it from this computer",
    right: [FORKED, 0],
    async got(place) {
      const program = { path: TOOL, ...(await prepared("forker")) }
      await installPrograms(place.runtime, [{ name: "tool", programs: [program] }])
      return runs(place, TOOL)
    },
  },
  {
    name: "a packed program forks with files of this computer, and without them only its fork fails",
    right: ["often 4 5\n", 0, "seldom 46 200\n", 0, "often -1 5\n", 0],
    async got(place) {
      const packed = await prepared("two-ways")
      const forkFiles = ["fork", "fork-rest"].map(
        (kind) => new URL(packed.wasm.href.replace(/wasm$/, `${kind}.wasm`)),
      )
      const install = (name: string, more: object) => {
        const programs = [{ path: `/opt/${name}`, ...packed, ...more }]
        return installPrograms(place.runtime, [{ name, programs }])
      }
      const without = await install("without", {})
      const failed = await runs(place, "/opt/without", "often")
      await without.dispose()
      await install("tool", { forkFiles })
      const often = await runs(place, "/opt/tool", "often")
      const seldom = await runs(place, "/opt/tool", "seldom")
      return [often, seldom, failed].flat()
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
    name: "a start that is cut short fails only when its threads have ended",
    right: "no thread",
    async got(place) {
      await place.runtime.dispose()
      let left = 0
      const runtime = createRuntime({}, (...given) =>
        Place.start(...given).catch((error: unknown) => {
          left = running.size
          throw error
        }),
      )
      for (let i = 0; i < LOOKS && running.size === 0; i++) await sleep(1)
      await runtime.dispose()
      return left === 0 ? "no thread" : `${left} threads`
    },
  },
  {
    name: "a runtime ends while its terminals are busy, and nothing of them is left",
    right: ["ended", "ended", "Runtime is disposed"],
    got: endBusy,
  },
  {
    name: "programs in several threads see one clock, which is the one of this process",
    right: [],
    async got(place) {
      const [first, second, piped] = await Promise.all([
        shortestWay(place),
        shortestWay(place),
        runs(place, DASH, "-c", "clock sends 200 | clock receives"),
      ])
      const between = Number((piped as [string])[0]) / 1000
      return [first, second, between].filter((ms) => !(ms > -CLOSE_MS && ms < FAST_MS))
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
