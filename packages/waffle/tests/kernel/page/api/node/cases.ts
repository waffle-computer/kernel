/** What a runtime does in Node and Bun that a page doesn't, or does in another way. */
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { ENV, type PageCase, Place, textOf } from "../case.ts"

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
  { runtime }: Place,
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

export const hostCases: readonly PageCase[] = [
  {
    name: "a program comes from a file of this computer",
    right: ["ran\n", 0],
    async got(place) {
      const wasm = pathToFileURL(outside.plain!)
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
    right: ["ran\n", 0],
    async got(place) {
      const source = async (): Promise<Uint8Array> => enlarged(await readFile(outside.plain!))
      const { runtime } = place
      await installPrograms(runtime, [{ name: "tool", programs: [{ path: TOOL, source }] }])
      return runs(place, TOOL, "ran")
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
]
