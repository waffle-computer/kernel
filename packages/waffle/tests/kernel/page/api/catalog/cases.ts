/** Installed programs in a real browser: real Workers fetch, prepare and start them. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type {
  ProgramInstallation,
  ProgramPackage,
} from "../../../../../kernel/page/types/programs.ts"
import type { PreparedReceipt } from "../../../../../core/wasi/prepared-receipt.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"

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

/** A package whose program the page loads, and how often it did. */
function toolPackage(isBroken = false) {
  const seen = { loads: 0, releases: 0 }
  const source = async (): Promise<Uint8Array> => {
    seen.loads++
    if (isBroken && seen.loads === 1) throw new Error("the first load fails")
    return new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
  }
  const pkg: ProgramPackage = {
    name: "tool",
    programs: [{ path: "/usr/bin/tool", aliases: ["/opt/tools/other"], source }],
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
const saved = (name: string): RuntimeOptions => ({ filesystem: { storage: "opfs", name } })
/** It comes from its URL. */
const linked = (more: object = {}): ProgramPackage => ({
  name: "linked",
  programs: [{ path: "/usr/bin/linked", wasm: new URL(TOOL_URL, location.href), ...more }],
})
const script = (path: string, interpreter: string, text: string): ProgramPackage => ({
  name: path,
  programs: [{ path, script: { interpreter, source: async () => text } }],
})
async function until(isTrue: () => boolean): Promise<void> {
  while (!isTrue()) await sleep(LOOK_MS)
}
/** A runtime of its own beside the case's. A page can have only one at a time. */
async function withOptions<T>(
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

// Released programs, which are all prepared

const PROGRAMS_URL = "/programs/"
const LIST_URL = `${PROGRAMS_URL}manifest.json`
interface Row {
  readonly id: string
  readonly path: string
}
const jsonOf = async <T>(url: string): Promise<T> => (await (await fetch(url)).json()) as T
const digestOf = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex()

/** The same program as in the release, with the receipt of its build, as the quickstart has it. */
async function released(id: string, more: object = {}): Promise<ProgramPackage> {
  const url = new URL(`${PROGRAMS_URL}${id}.wasm`, location.href)
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
  const receipts = await jsonOf<readonly PreparedReceipt[]>(`${PROGRAMS_URL}receipts.json`)
  const sha256 = await digestOf(bytes)
  const prepared = receipts.find(({ output }) => output.sha256 === sha256)!
  return { name: id, programs: [{ path: `/usr/bin/${id}`, wasm: url, prepared, ...more }] }
}
/** A page whose system lacks one program, so that a package can bring it. */
async function without<T>(
  id: string,
  place: Place,
  work: (own: Place) => Promise<T>,
  options: RuntimeOptions = {},
): Promise<T> {
  const { fetch } = globalThis
  const played = async (what: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (what !== LIST_URL) return fetch(what, init)
    const { programs } = (await (await fetch(what, init)).json()) as { programs: readonly Row[] }
    return Response.json({ programs: programs.filter((row) => row.id !== id) })
  }
  globalThis.fetch = played as typeof fetch
  try {
    return await withOptions(place, options, work)
  } finally {
    globalThis.fetch = fetch
  }
}
/** Starts as many programs side by side as several Workers have. */
const inMany = (command: string): string =>
  `for i in 1 2 3 4 5 6 7 8; do ${command} & done | sort | uniq -c | tr -s ' '; wait`

/** Which Workers and timers of the page are still there. */
class Watch {
  readonly workers = new Set<Worker>()
  readonly timers = new Set<unknown>()
  private readonly before = { Worker, setTimeout, clearTimeout, setInterval, clearInterval }

  constructor() {
    const { workers, timers } = this
    // Called on another object, a browser refuses them.
    const { setTimeout, clearTimeout, setInterval } = this.before
    class Counted extends this.before.Worker {
      constructor(...given: ConstructorParameters<typeof Worker>) {
        super(...given)
        workers.add(this)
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
      timers.add(id)
      return id
    }
    const often = (work: () => void, ms?: number): unknown => {
      const id: unknown = setInterval(work, ms)
      timers.add(id)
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

/** With the number of `ENOEXEC`, whether the page refuses it or the Worker that should run it. */
const REFUSED = "start-failed 8"
/**
 * What this `grep` finds in a file that has the word, or how it ended. Without a shell, because that one reads a program
 * that is refused as a script.
 */
async function searchWith({ runtime }: Place, file: string): Promise<string> {
  const { exit, stdout } = await runtime.run(file, ["alpha", "/tmp/text"])
  return exit!.code === 0 ? textOf(stdout.bytes) : `${exit!.kind} ${exit!.code}`
}

const preparedCases: readonly PageCase[] = [
  {
    name: "a released program runs with its receipt, as in the quickstart",
    right: [
      "hello from waffle\n",
      { kind: "exited", code: 0, status: 0 },
      " 8 hello from waffle\n",
    ],
    got: (place) =>
      without("grep", place, async (own) => {
        const { runtime } = own
        await installPrograms(runtime, [await released("grep")])
        await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n")
        const { stdout, exit } = await runtime.run("/usr/bin/grep", ["waffle", "/hello.txt"])
        const { out } = await own.sh(inMany("grep waffle /hello.txt"))
        return [textOf(stdout.bytes), exit, out]
      }),
  },
  {
    name: "a released shell forks, also in several Workers at once",
    right: ["3 2\n", "start 1\n", " 8 a b\n"],
    got: (place) =>
      without("dash", place, async (own) => {
        const pkg = await released("dash", { aliases: ["/bin/sh"] })
        await installPrograms(own.runtime, [pkg])
        const first = await own.sh("(exit 3); echo $? $(( $(echo 1) + 1 ))")
        const other = await own.sh('/bin/sh -c "echo start; exit 1" | tr "\n" " "; echo 1')
        const many = await own.sh(inMany("(echo $(echo a) $(echo b))"))
        return [first.out, other.out, many.out]
      }),
  },
  {
    name: "a released program with threads searches with them",
    right: ["40\n"],
    got: (place) =>
      without("rg-threads", place, async (own) => {
        await installPrograms(own.runtime, [await released("rg-threads")])
        const fill = "mkdir /tmp/t; for i in 1 2 3 4; do seq 100 199 >/tmp/t/$i; done"
        const { out } = await own.sh(`${fill}; rg-threads --threads 4 '^1.7' /tmp/t | wc -l`)
        return [out]
      }),
  },
  {
    name: "a copy of a program with a receipt runs, and one with a changed byte is a stranger",
    right: ["alpha\n", REFUSED, REFUSED],
    got: (place) =>
      without("grep", place, async (own) => {
        const { filesystem } = own.runtime
        await installPrograms(own.runtime, [await released("grep")])
        await own.sh("echo alpha >/tmp/text; grep a /tmp/text; cp /usr/bin/grep /tmp/copy")
        const copy = await searchWith(own, "/tmp/copy")
        const bytes = (await filesystem.readFile("/usr/bin/grep"))!
        // The last byte belongs to a section that no engine reads.
        bytes[bytes.length - 1]! ^= 1
        await filesystem.writeFile("/tmp/page", bytes)
        // The copy may be run, and its new contents don't change that.
        await own.sh("cp /usr/bin/grep /tmp/changed; cat /tmp/page >/tmp/changed")
        const changed = await searchWith(own, "/tmp/changed")
        await filesystem.writeFile("/usr/bin/grep", bytes)
        return [copy, changed, await searchWith(own, "/usr/bin/grep")]
      }),
  },
  {
    name: "a prepared program without its receipt is refused, and a wrong receipt too",
    right: [REFUSED, REFUSED],
    got: (place) =>
      without("grep", place, async (own) => {
        const { prepared: other } = (await released("sed")).programs[0]!
        const seen: string[] = []
        for (const prepared of [undefined, other]) {
          const pkg = await released("grep", { prepared })
          const installation = await installPrograms(own.runtime, [pkg])
          await own.sh("echo alpha >/tmp/text")
          seen.push(await searchWith(own, "/usr/bin/grep"))
          await installation.dispose()
        }
        return seen
      }),
  },
  {
    name: "a prepared program that the page writes runs with its receipt in the page's options, and not without",
    right: ["alpha\n", "alpha\n", REFUSED],
    async got(place) {
      const program = (await released("grep")).programs[0]!
      const bytes = new Uint8Array(await (await fetch(program.wasm as URL)).arrayBuffer())
      const write = async (own: Place): Promise<string> => {
        await own.runtime.filesystem.writeFile("/tmp/page", bytes)
        // This file may be run, and its new contents don't change that.
        await own.sh("echo alpha >/tmp/text; cp /usr/bin/sed /tmp/own; cat /tmp/page >/tmp/own")
        return searchWith(own, "/tmp/own")
      }
      const vouched = await without(
        "grep",
        place,
        async (own) => {
          const first = await write(own)
          await own.sh("cp /tmp/own /tmp/copy")
          return [first, await searchWith(own, "/tmp/copy")]
        },
        { preparedReceipts: [program.prepared as PreparedReceipt] },
      )
      return vouched.concat(await without("grep", place, write))
    },
  },
]
const loadedCases: readonly PageCase[] = [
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
      const { pkg, seen } = toolPackage(true)
      await installPrograms(place.runtime, [pkg])
      const { out } = await place.sh("/usr/bin/tool 2>/dev/null || echo failed; /usr/bin/tool")
      return [out, seen.loads]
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
    name: "a program of 100 MB is loaded once and runs again",
    right: ["/usr/bin/large a\n", "large b\n", 1],
    got: (place) =>
      withOptions(place, saved("catalog-large"), async (own) => {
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
]
export const catalogCases = preparedCases.concat(loadedCases)
