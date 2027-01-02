/** Installed programs in a real browser: real Workers fetch, prepare and start them. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { ProgramLoadKind } from "../../../../../proc/types.ts"
import type {
  PackageProgram,
  ProgramInstallation,
  ProgramPackage,
} from "../../../../../kernel/page/types/programs.ts"
import {
  type PreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../../../../core/wasi/prepared-receipt.ts"
import type { FromWorker } from "../../../../../kernel/worker/messages.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { until as eventually } from "../life/tools.ts"
import { openBeside } from "../life/in-page.ts"
import { PATIENT } from "../patience.ts"
import { fails, ioError, isCutOff, isRight, startTwice } from "./first-load.ts"

const TOOL_URL = "/tool.wasm"
const LOOK_MS = 5
const SETTLE_MS = 100
/** The system's last look at its tables ends by itself, at most 250 ms after the end. */
const LAST_LOOK_MS = 500
/** So many starts at once, from several Workers. */
const MANY = 12
/** More than any program that we know. */
const LARGE_BYTES = 100 * 1024 * 1024
const encoder = new TextEncoder()

const TOOL_PATHS: Pick<PackageProgram, "path" | "aliases"> = {
  path: "/usr/bin/tool",
  aliases: ["/opt/tools/other"],
}
/** A package whose program the page loads, and how often it did. */
function toolPackage(first = isRight, paths = TOOL_PATHS) {
  const seen = { loads: 0, releases: 0 }
  const source = async (): Promise<Uint8Array> => {
    const isFirst = seen.loads++ === 0
    const bytes = new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
    return isFirst ? first(bytes) : bytes
  }
  const pkg: ProgramPackage = {
    name: "tool",
    programs: [{ ...paths, source }],
    dispose: async () => void seen.releases++,
  }
  return { pkg, seen }
}
/** The program with so many bytes behind it that nobody reads, in a section of its own. */
async function largeTool(): Promise<Uint8Array> {
  const program = new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
  const large = new Uint8Array(program.length + LARGE_BYTES)
  large.set(program)
  // Section 0, its size in five groups of seven bits, and a name of one byte.
  const size = LARGE_BYTES - 6
  const groups = Array.from({ length: 5 }, (_, at) => (size >>> (7 * at)) & 0x7f)
  const header = [0].concat(
    groups.map((group, at) => (at < 4 ? group | 0x80 : group)),
    [1, 0x78],
  )
  large.set(header, program.length)
  return large
}
/** Not every browser can go through a stream with `for await`. */
async function* piecesOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value
}
export const saved = (name: string): RuntimeOptions => ({
  filesystem: { storage: "opfs", name, ...PATIENT },
})
/** It comes from its URL. */
const linked = (more: object = {}): ProgramPackage => ({
  name: "linked",
  programs: [{ path: "/usr/bin/linked", wasm: new URL(TOOL_URL, location.href), ...more }],
})
const script = (path: string, interpreter: string, text: string): ProgramPackage => ({
  name: path,
  programs: [{ path, script: { interpreter, source: async () => text } }],
})
export async function until(isTrue: () => boolean): Promise<void> {
  while (!isTrue()) await sleep(LOOK_MS)
}
/** A runtime of its own beside the case's. A page can have only one at a time. */
export async function withOptions<T>(
  place: Place,
  options: RuntimeOptions,
  work: (place: Place) => Promise<T>,
): Promise<T> {
  await place.runtime.dispose()
  const own = new Place(options)
  try {
    return await work(own)
  } finally {
    await own.runtime.dispose()
  }
}

// Programs that this repository's own tool has prepared for the test

const RECEIPTS_URL = "/programs/receipts.json"
export const digestOf = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex()

/** Says of bytes whether they are those of the tool. */
async function compareTool(): Promise<(bytes: Uint8Array | undefined) => Promise<boolean>> {
  const right = await digestOf(new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer()))
  return async (bytes) => bytes !== undefined && (await digestOf(bytes.slice())) === right
}

interface Built {
  readonly url: URL
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly receipt: PreparedReceipt
}
/** A prepared program with the receipt of its build. */
export async function builtProgram(name: string): Promise<Built> {
  const url = new URL(`/${name}.wasm`, location.href)
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
  const receipts = (await (await fetch(RECEIPTS_URL)).json()) as readonly PreparedReceipt[]
  const sha256 = await digestOf(bytes)
  return { url, bytes, receipt: receipts.find(({ output }) => output.sha256 === sha256)! }
}
export async function prepared(name: string, more: object = {}): Promise<ProgramPackage> {
  const { url, receipt } = await builtProgram(name)
  return {
    name,
    programs: [{ path: `/usr/bin/${name}`, wasm: url, prepared: receipt, ...more }],
  }
}
/** Starts as many programs side by side as several Workers have. */
const inMany = (command: string): string =>
  `for i in 1 2 3 4 5 6 7 8; do ${command} & done | sort | uniq -c | tr -s ' '; wait`

/** Which Workers and timers of the page are still there. */
export class Watch {
  /** What each Worker was made from. */
  readonly urls: string[] = []
  /** Those that nobody has ended, with the same. */
  readonly workers = new Map<Worker, string>()
  /** Those that are still set, with where that was. */
  readonly timers = new Map<unknown, string>()
  private readonly before = { Worker, setTimeout, clearTimeout, setInterval, clearInterval }

  constructor() {
    const { workers, timers, urls } = this
    // Called on another object, a browser refuses them.
    const { setTimeout, clearTimeout, setInterval } = this.before
    class Counted extends this.before.Worker {
      constructor(...given: ConstructorParameters<typeof Worker>) {
        super(...given)
        workers.set(this, String(given[0]))
        urls.push(String(given[0]))
      }
      override terminate(): void {
        workers.delete(this)
        super.terminate()
      }
    }
    const once = (work: () => void, ms?: number): unknown => {
      const id: unknown = setTimeout(() => {
        timers.delete(id)
        work()
      }, ms)
      timers.set(id, whereNow())
      return id
    }
    const often = (work: () => void, ms?: number): unknown => {
      const id: unknown = setInterval(work, ms)
      timers.set(id, whereNow())
      return id
    }
    const stop = (id: unknown): void => {
      timers.delete(id)
      clearTimeout(id as number)
    }
    Object.assign(globalThis, {
      Worker: Counted,
      setTimeout: once,
      setInterval: often,
      clearTimeout: stop,
      clearInterval: stop,
    })
  }
  stop(): void {
    Object.assign(globalThis, this.before)
  }
}

/** The callers of whoever sets a timer, for a failure to name it. */
const whereNow = (): string => new Error("set here").stack ?? ""

/** Programs shared by the Workers, by image number or file key. `first` waits for the first file key. */
function compiledFiles() {
  const { promise: first, resolve } = Promise.withResolvers<void>()
  const files: string[] = []
  const numbered: number[] = []
  const { Worker } = globalThis
  class Heard extends Worker {
    constructor(...given: ConstructorParameters<typeof Worker>) {
      super(...given)
      this.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
        if ("compiled" in data) numbered.push(data.compiled.id)
        if (!("compiledFile" in data)) return
        files.push(data.compiledFile.key)
        resolve()
      })
    }
  }
  globalThis.Worker = Heard
  return { first, files, numbered, stop: () => void (globalThis.Worker = Worker) }
}

/** With the number of `ENOEXEC`. The bytes are in the file, and the Worker that should run them refuses them. */
export const REFUSED = "start-failed 8"
/** With the number of `EIO`. The page refuses the bytes, so no program ever sees them. */
export const UNREAD = "start-failed 5"
/**
 * What this program prints, or how it ended. Without a shell, because that one reads a program that is refused as a script.
 */
export async function runIn({ runtime }: Place, file: string): Promise<string> {
  const { exit, stdout } = await runtime.run(file, ["a"])
  return exit!.code === 0 ? textOf(stdout.bytes) : `${exit!.kind} ${exit!.code}`
}
export const PROGRAM = { mode: 0o755 }

const preparedCases: readonly PageCase[] = [
  {
    name: "preloading a streamed alias compiles the system image program without asking its source",
    right: [1, "a\n", 1, 0],
    async got(place) {
      const { receipt } = await builtProgram("programs/echo")
      let loads = 0
      const source = () => {
        loads++
        throw new Error("the image already has the bytes")
      }
      const ahead = compiledFiles()
      try {
        return await withOptions(place, {}, async (own) => {
          await own.runtime.programs.preload({
            name: "alias",
            programs: [{ path: "/opt/alias", prepared: receipt, source }],
          })
          return [
            ahead.numbered.length,
            await runIn(own, "/opt/alias"),
            ahead.numbered.length,
            loads,
          ]
        })
      } finally {
        ahead.stop()
      }
    },
  },
  {
    name: "a prepared program runs with its receipt, also in several Workers at once",
    right: ["/usr/bin/prepared a\n", " 8 prepared b\n"],
    async got(place) {
      await installPrograms(place.runtime, [await prepared("prepared")])
      return [await runIn(place, "/usr/bin/prepared"), (await place.sh(inMany("prepared b"))).out]
    },
  },
  {
    name: "a registered program that is loaded ahead runs, also in several Workers at once, with a receipt or without",
    right: [1, "/opt/early a\n", " 8 /opt/early b\n", 1, "/opt/plain a\n", " 8 /opt/plain b\n"],
    async got(place) {
      const { bytes, receipt } = await builtProgram("prepared")
      const plain = new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
      const loadAhead = async (path: string, given: Uint8Array, prepared?: PreparedReceipt) => {
        const ahead = compiledFiles()
        let loads = 0
        const source = async (): Promise<Uint8Array> => (loads++, given)
        try {
          return await withOptions(place, {}, async (own) => {
            const loaded = Promise.withResolvers<void>()
            const program = { path, source, prepared, preload: true }
            await installPrograms(own.runtime, [{ name: path, programs: [program] }], {
              onLoad(_, state) {
                if (state.kind === ProgramLoadKind.LOADED) loaded.resolve()
                if ("error" in state) loaded.reject(state.error)
              },
            })
            await (prepared ? loaded.promise : ahead.first)
            return [loads, await runIn(own, path), (await own.sh(inMany(`${path} b`))).out]
          })
        } finally {
          ahead.stop()
        }
      }
      const vouched = await loadAhead("/opt/early", bytes, receipt)
      return vouched.concat(await loadAhead("/opt/plain", plain))
    },
  },
  {
    name: "a prepared program forks, also in several Workers at once",
    right: ["ab 3\n", " 8 ab 3\n"],
    async got(place) {
      await installPrograms(place.runtime, [await prepared("forks")])
      return [await runIn(place, "/usr/bin/forks"), (await place.sh(inMany("forks"))).out]
    },
  },
  {
    name: "a prepared program has threads",
    right: ["4000\n"],
    async got(place) {
      await installPrograms(place.runtime, [await prepared("counting-threads")])
      return [await runIn(place, "/usr/bin/counting-threads")]
    },
  },
  {
    name: "each of two programs that the page doesn't know is compiled once, although their threads run in several Workers",
    right: ["4000\n", "4000\n", 2, 2],
    async got(place) {
      const bytes = new Uint8Array(await (await fetch("/strange-threads.wasm")).arrayBuffer())
      const { files, stop } = compiledFiles()
      try {
        return await withOptions(place, {}, async (own) => {
          const { filesystem } = own.runtime
          const said: string[] = []
          for (const [before, name] of ["/tmp/one", "/tmp/other"].entries()) {
            await filesystem.writeFile(name, bytes, PROGRAM)
            const running = own.sh(`until [ -e ${name}.go ]; do sleep 0.01; done | ${name} waits`)
            // The other Workers have heard of it by the time that it has threads.
            await until(() => files.length > before)
            await filesystem.writeFile(`${name}.go`, "")
            said.push((await running).out)
          }
          return [...said, files.length, new Set(files).size]
        })
      } finally {
        stop()
      }
    },
  },
  {
    name: "a copy of a program with a receipt runs, and one with a changed byte is a stranger",
    right: ["/tmp/copy a\n", true, REFUSED, REFUSED],
    async got(place) {
      const { filesystem } = place.runtime
      await installPrograms(place.runtime, [await prepared("prepared")])
      await place.sh("prepared; cp /usr/bin/prepared /tmp/copy")
      const copy = await runIn(place, "/tmp/copy")
      const bytes = new Uint8Array((await filesystem.readFile("/usr/bin/prepared"))!)
      // The last byte belongs to a section that no engine reads.
      bytes[bytes.length - 1]! ^= 1
      await filesystem.writeFile("/tmp/changed", bytes, PROGRAM)
      const changed = await runIn(place, "/tmp/changed")
      await filesystem.writeFile("/usr/bin/prepared", bytes)
      const isProgram = WebAssembly.validate(bytes)
      return [copy, isProgram, changed, await runIn(place, "/usr/bin/prepared")]
    },
  },
  {
    name: "a prepared program without its receipt is refused, and a wrong receipt too",
    right: [REFUSED, UNREAD],
    async got(place) {
      const { receipt: other } = await builtProgram("forks")
      const seen: string[] = []
      for (const receipt of [undefined, other]) {
        const pkg = await prepared("prepared", { prepared: receipt })
        const installation = await installPrograms(place.runtime, [pkg])
        seen.push(await runIn(place, "/usr/bin/prepared"))
        await installation.dispose()
      }
      return seen
    },
  },
  {
    name: "a receipt of another revision is refused, and the message says what to do",
    right: [true, UNREAD],
    async got(place) {
      const { receipt } = await builtProgram("prepared")
      const old = { ...receipt, revision: WAFFLIFY_REVISION - 1 }
      const pkg = await prepared("prepared", { prepared: old })
      const loading = place.runtime.programs.preload(pkg)
      const message = await loading.then(String, (error: Error) => error.message)
      const wanted =
        `Program /usr/bin/prepared has a receipt that is no good. Prepared program is from wafflify ` +
        `revision ${old.revision}; this runtime loads revision ${WAFFLIFY_REVISION}. ` +
        "Rebuild the program package for this runtime."
      return [message === wanted || message, await runIn(place, "/usr/bin/prepared")]
    },
  },
  {
    name: "a prepared program that the page writes runs with a receipt in the page's options, and not without",
    right: ["/tmp/own a\n", "/tmp/copy a\n", REFUSED],
    async got(place) {
      const { bytes, receipt } = await builtProgram("prepared")
      const write = async (own: Place): Promise<string> => {
        await own.runtime.filesystem.writeFile("/tmp/own", bytes, PROGRAM)
        return runIn(own, "/tmp/own")
      }
      const vouched = await withOptions(place, { preparedReceipts: [receipt] }, async (own) => {
        const first = await write(own)
        await own.sh("cp /tmp/own /tmp/copy")
        return [first, await runIn(own, "/tmp/copy")]
      })
      return vouched.concat(await withOptions(place, {}, write))
    },
  },
]
const loadedCases: readonly PageCase[] = [
  {
    name: "registration creates an executable and release removes its unchanged file",
    right: [false, "/work/hello\n", true],
    async got({ runtime }) {
      const path = "/work/hello"
      const exists = async (): Promise<boolean> => Boolean(await runtime.filesystem.stat(path))
      const before = await exists()
      const source = async () => new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
      const { dispose } = await installPrograms(runtime, [
        { name: path, programs: [{ path, source }] },
      ])
      const { stdout } = await runtime.run(path)
      await dispose()
      const removed = await eventually(async () => !(await exists()))
      return [before, textOf(stdout.bytes), removed]
    },
  },
  {
    name: "a program from the page's options runs, and is loaded once for all of its names",
    right: ["/usr/bin/tool a\n", "/usr/bin/tool b\n/opt/tools/other c\n", 1, "loaded"],
    got: (place) => {
      const { pkg, seen } = toolPackage()
      return withOptions(place, { programs: { onDemand: [pkg] } }, async (own) => {
        const { stdout } = await own.runtime.run("/usr/bin/tool", ["a"])
        const { out } = await own.sh("/usr/bin/tool b; /opt/tools/other c")
        const { state } = own.runtime.programs.get("tool")!
        return [textOf(stdout.bytes), out, seen.loads, state.kind]
      })
    },
  },
  {
    name: "a shell finds a program by its name, and starts many of it at once with one load",
    right: [MANY, 1],
    async got(place) {
      const { pkg, seen } = toolPackage()
      await installPrograms(place.runtime, [pkg])
      const all = Array.from({ length: MANY }, () => "tool x").join(" | cat & ")
      const { out } = await place.sh(`{ ${all} & wait; } | grep -c '^tool x$'`)
      return [Number(out), seen.loads]
    },
  },
  {
    name: "a download comes from its URL, within its limit",
    right: ["/usr/bin/linked\n", "start-failed", true],
    async got(place) {
      const first = await installPrograms(place.runtime, [linked({ maxDownloadBytes: 100 })])
      const { exit } = await place.runtime.run("/usr/bin/linked")
      await first.dispose()
      await place.runtime.programs.preload(linked())
      const { stdout } = await place.runtime.run("/usr/bin/linked")
      return [textOf(stdout.bytes), exit?.kind, place.runtime.programs.path.includes("/usr/bin")]
    },
  },
  {
    name: "a load that fails ends one start, in a shell too, and the next one works",
    right: ["failed\n/usr/bin/tool\n", 2],
    async got(place) {
      const { pkg, seen } = toolPackage(fails)
      await installPrograms(place.runtime, [pkg])
      const { out } = await place.sh("/usr/bin/tool 2>/dev/null || echo failed; /usr/bin/tool")
      return [out, seen.loads]
    },
  },
  {
    name: "a program that arrives cut off is no script for a shell, and the next start loads it again",
    right: [
      { out: "126\n/usr/bin/tool\n", err: ioError("/usr/bin/tool"), refused: ["ENOEXEC"] },
      2,
    ],
    async got(place) {
      const { pkg, seen } = toolPackage(isCutOff)
      return [await startTwice(place, "/usr/bin/tool", pkg), seen.loads]
    },
  },
  {
    name: "a page's bytes that are no program never stay",
    right: ["start-failed", "start-failed", 2],
    async got(place) {
      let loads = 0
      const source = async (): Promise<Uint8Array> => {
        loads++
        return encoder.encode("<!doctype html>")
      }
      const programs = [{ path: "/usr/bin/page", source }]
      await installPrograms(place.runtime, [{ name: "page", programs }])
      const first = await place.runtime.run("/usr/bin/page")
      const second = await place.runtime.run("/usr/bin/page")
      return [first.exit?.kind, second.exit?.kind, loads]
    },
  },
  {
    name: "a program runs that its package brings in a buffer that can grow",
    right: "/usr/bin/tool a\n",
    async got({ runtime }) {
      const source = async (): Promise<Uint8Array> => {
        const { body } = await fetch(TOOL_URL)
        const buffer = new ArrayBuffer(0, { maxByteLength: LARGE_BYTES })
        const bytes = new Uint8Array(buffer)
        for await (const piece of piecesOf(body!)) {
          const at = bytes.length
          buffer.resize(at + piece.length)
          bytes.set(piece, at)
        }
        return bytes
      }
      await installPrograms(runtime, [
        { name: "tool", programs: [{ path: "/usr/bin/tool", source }] },
      ])
      return textOf((await runtime.run("/usr/bin/tool", ["a"])).stdout.bytes)
    },
  },
  {
    name: "scripts run by a program of the system, and by one that comes later",
    right: ["dash a\n", "/usr/bin/tool /usr/bin/two b\n", "#!/usr/bin/tool\nnothing\n"],
    async got(place) {
      const { pkg } = toolPackage()
      await installPrograms(place.runtime, [
        pkg,
        script("/usr/bin/one", "/usr/bin/dash", 'echo dash "$1"\n'),
        script("/usr/bin/two", "/usr/bin/tool", "nothing\n"),
      ])
      const one = await place.sh("one a")
      const two = await place.sh("two b")
      return [one.out, two.out, await place.runtime.filesystem.readText("/usr/bin/two")]
    },
  },
  {
    name: "the page reads a program that nobody has run yet, under both of its names and as an open file",
    right: [true, true, true, 1],
    async got({ runtime }) {
      const { pkg, seen } = toolPackage()
      await runtime.programs.onDemand(pkg)
      const { filesystem } = runtime
      const isWhole = await compareTool()
      const other = await isWhole(await filesystem.readFile("/opt/tools/other"))
      const own = await isWhole(await filesystem.readFile("/usr/bin/tool"))
      const reader = await (await filesystem.root("/opt/tools")).openRevision("other")
      const open = new Uint8Array(Number(reader.size))
      await reader.read(open, 0n)
      await reader.close()
      return [other, own, await isWhole(open), seen.loads]
    },
  },
  {
    name: "programs copy and count one that nobody has run yet, also under its second name",
    right: [true, true, true, 1],
    async got(place) {
      const { pkg, seen } = toolPackage()
      await place.runtime.programs.onDemand(pkg)
      const { filesystem } = place.runtime
      const isWhole = await compareTool()
      const { out } = await place.sh(
        "cp /opt/tools/other /work/one; wc -c </usr/bin/tool; cat /usr/bin/tool >/work/two",
      )
      const [one, two] = [
        await filesystem.readFile("/work/one"),
        await filesystem.readFile("/work/two"),
      ]
      return [await isWhole(one), await isWhole(two), Number(out) === one!.length, seen.loads]
    },
  },
  {
    name: "a page is closed that has not run a program: the next one reads it, or hears without its package that the bytes are missing",
    right: [
      [undefined, "/opt/tools/tool\n"],
      ["CONTENT_PENDING", true],
      [true, 1],
    ],
    async got(place) {
      // Beside the system's own programs a start removes those that it doesn't know.
      const { pkg, seen } = toolPackage(isRight, { path: "/opt/tools/tool" })
      const options = saved("catalog-unread")
      const isWhole = await compareTool()
      // The end of a runtime would take the program away.
      const other = await openBeside()
      const begun = await other.life.begin({ ...options, programs: { onDemand: [pkg] } })
      const found = await other.life.sh("ls /opt/tools/tool && sync")
      other.close()
      const without = await withOptions(place, options, async ({ runtime: { filesystem } }) => {
        const read = filesystem.readFile("/opt/tools/tool")
        const code = await read.then(String, (error: { readonly code?: unknown }) => error.code)
        return [code, (await filesystem.stat("/opt/tools/tool"))?.pending]
      })
      const next = await withOptions(place, options, async ({ runtime }) => {
        await runtime.programs.onDemand(pkg)
        return [await isWhole(await runtime.filesystem.readFile("/opt/tools/tool")), seen.loads]
      })
      return [[begun, found], without, next]
    },
  },
  {
    name: "the names of the system's own programs are taken",
    right: ["ProgramConflictError", "still\n"],
    async got(place) {
      const taken = { path: "/usr/bin/echo", source: () => Promise.reject(new Error("unused")) }
      const install = installPrograms(place.runtime, [{ name: "echo", programs: [taken] }])
      const name = await install.then(String, (error: Error) => error.name)
      return [name, (await place.sh("/usr/bin/echo still")).out]
    },
  },
  {
    name: "a copy of a system program is one of the system, which can fork",
    right: ["2\n"],
    async got(place) {
      const source = async (): Promise<Uint8Array> =>
        new Uint8Array(await (await fetch("/programs/dash.wasm")).arrayBuffer())
      await installPrograms(place.runtime, [
        { name: "copy", programs: [{ path: "/opt/dash", source }] },
      ])
      return [(await place.sh("/opt/dash -c 'echo $(( $(echo 1) + 1 ))'")).out]
    },
  },
  {
    name: "a removal waits for a program that a shell started, and leaves nothing",
    right: [false, 0, 1, "gone\n", {}],
    async got(place) {
      const { pkg, seen } = toolPackage()
      let isGone = false
      let early: readonly unknown[] = []
      let after = ""
      const left = await place.left(async () => {
        const installation = await installPrograms(place.runtime, [pkg])
        let said = ""
        const stdout = { onChunk: (bytes: Uint8Array) => void (said += textOf(bytes)) }
        const running = place.runtime.spawn("/usr/bin/dash", ["-c", "tool wait; true"], {
          env: ENV,
          stdout,
        })
        await until(() => said !== "")
        const gone = installation.dispose().then(() => (isGone = true))
        await sleep(SETTLE_MS)
        early = [isGone, seen.releases]
        await running.kill()
        await gone
        after = (await place.sh("command -v tool || echo gone")).out
      })
      return early.concat(seen.releases, after, left)
    },
  },
  {
    name: "a removal waits for a script whose interpreter is a link",
    right: [false, true],
    async got({ runtime }) {
      await (await runtime.filesystem.root("/work")).symlink("/usr/bin/dash", "shell")
      const text = "echo up\nwhile sleep 0.05; do :; done\n"
      const installation = await installPrograms(runtime, [
        script("/usr/bin/stays", "/work/shell", text),
      ])
      let said = ""
      const stdout = { onChunk: (bytes: Uint8Array) => void (said += textOf(bytes)) }
      const running = runtime.spawn("/usr/bin/stays", [], { env: ENV, stdout })
      await until(() => said !== "")
      let isGone = false
      const gone = installation.dispose().then(() => (isGone = true))
      await sleep(SETTLE_MS)
      const early = isGone
      await running.kill()
      await gone
      return [early, isGone]
    },
  },
  {
    name: "a program of 100 MB is loaded once and runs again",
    right: ["/usr/bin/large a\n", "large b\n", 1],
    got: (place) =>
      withOptions(place, {}, async (own) => {
        let loads = 0
        const source = (): Promise<Uint8Array> => {
          loads++
          return largeTool()
        }
        const programs = [{ path: "/usr/bin/large", source }]
        await installPrograms(own.runtime, [{ name: "large", programs }])
        const { stdout } = await own.runtime.run("/usr/bin/large", ["a"])
        const { out } = await own.sh("large b")
        return [textOf(stdout.bytes), out, loads]
      }),
  },
  {
    name: "the next page on a saved volume takes its programs over, and loads them again",
    right: ["tool\n", "tool\n", 2, "gone\n"],
    async got(place) {
      const { pkg, seen } = toolPackage()
      const options = saved("catalog-cases")
      const outputs: string[] = []
      const run = async (own: Place): Promise<ProgramInstallation> => {
        const installation = await installPrograms(own.runtime, [pkg])
        outputs.push((await own.sh("tool")).out)
        return installation
      }
      await withOptions(place, options, run)
      const after = await withOptions(place, options, async (own) => {
        await (await run(own)).dispose()
        // The file stays, as an earlier page has made it, but it has no contents.
        return (await own.sh("tool 2>/dev/null || echo gone")).out
      })
      return [outputs[0], outputs[1], seen.loads, after]
    },
  },
  {
    name: "the end of a runtime leaves no Worker and no timer, with a program, a load and a removal under way",
    right: [true, 0, 0],
    async got(place) {
      await place.runtime.dispose()
      const watch = new Watch()
      try {
        const own = new Place()
        const { pkg } = toolPackage()
        const late = Promise.withResolvers<Uint8Array>()
        const programs = [{ path: "/usr/bin/late", source: () => late.promise }]
        const installation = await installPrograms(own.runtime, [pkg])
        await installPrograms(own.runtime, [{ name: "late", programs }])
        const ended = [own.sh("tool wait"), own.sh("late"), installation.dispose()]
        const settled = Promise.allSettled(ended)
        await sleep(SETTLE_MS)
        const hasStarted = watch.workers.size > 0
        const end = own.runtime.dispose()
        // The end waits for a loader of the page's, which nobody can stop.
        late.resolve(new Uint8Array(0))
        await end
        await settled
        await sleep(LAST_LOOK_MS)
        return [hasStarted, watch.workers.size, watch.timers.size]
      } finally {
        watch.stop()
      }
    },
  },
  {
    name: "the end of a runtime with a download that never ends",
    right: ["stopped", 1],
    async got(place) {
      const { fetch } = globalThis
      let asked = 0
      const played = (what: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (typeof what !== "string" || !what.endsWith(TOOL_URL)) return fetch(what, init)
        asked++
        return new Promise((_, reject) =>
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error)),
        )
      }
      globalThis.fetch = played as typeof fetch
      try {
        await installPrograms(place.runtime, [linked()])
        const run = place.sh("/usr/bin/linked").then(
          () => "over",
          () => "stopped",
        )
        await until(() => asked > 0)
        await place.runtime.dispose()
        return [await run, asked]
      } finally {
        globalThis.fetch = fetch
      }
    },
  },
  {
    name: "the end of a runtime with a package's own load that never ends",
    right: ["stopped", true],
    async got(place) {
      let heard: AbortSignal | undefined
      const source = (signal: AbortSignal): Promise<Uint8Array> => {
        heard = signal
        return new Promise(() => {})
      }
      const programs = [{ path: "/usr/bin/never", source }]
      await installPrograms(place.runtime, [{ name: "never", programs }])
      const run = place.sh("/usr/bin/never").then(
        () => "over",
        () => "stopped",
      )
      await until(() => heard !== undefined)
      await place.runtime.dispose()
      return [await run, heard?.aborted]
    },
  },
]
export const catalogCases = preparedCases.concat(loadedCases)
