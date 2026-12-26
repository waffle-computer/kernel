/** Installed programs, scripts and what a command sees, with real programs in a real browser. */
import type { ProgramPackage } from "../../../kernel/page/types/programs.ts"
import type { CommandOptions } from "../../../kernel/page/types/commands.ts"
import { DASH, ENV, type PageCase, Place, sleep, textOf } from "../../kernel/page/api/case.ts"
import { prepared } from "../../kernel/page/api/catalog/cases.ts"
import { sessionCases } from "./session-cases.ts"

const TOOL_URL = "/tool.wasm"
const THREADS = "/usr/bin/counting-threads"
const LARGE_BYTES = 150 * 1024 * 1024
const RUNNABLE = { mode: 0o755 }
/** Long enough for a second start to ask for its program too. */
const SETTLE_MS = 100
const encoder = new TextEncoder()

const toolBytes = async (): Promise<Uint8Array> =>
  new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
/** A script that says when somebody wants its text, and has it once the case says so. */
function script(name: string, interpreter: string, text: string) {
  const asked = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const source = async (): Promise<string> => {
    asked.resolve()
    await gate.promise
    return text
  }
  const programs = [{ path: `/usr/bin/${name}`, script: { interpreter, source } }]
  const pkg: ProgramPackage = { name, programs }
  return { pkg, asked: asked.promise, comes: gate.resolve }
}
/** The program with a section behind it that nobody reads. */
async function toolOf(size: number): Promise<Uint8Array> {
  const program = await toolBytes()
  const large = new Uint8Array(size)
  large.set(program)
  // Section 0, its size in five groups of seven bits, and a name of one byte.
  const rest = size - program.length - 6
  const groups = Array.from({ length: 5 }, (_, at) => (rest >>> (7 * at)) & 0x7f)
  const sizes = groups.map((group, at) => (at < 4 ? group | 0x80 : group))
  large.set([0].concat(sizes, 1, 0x78), program.length)
  return large
}
/** Whether each of the three standard descriptors is a terminal (`t`), a pipe (`p`) or neither (`-`). */
const KINDS =
  "for fd in 0 1 2; do if test -t $fd; then printf t; elif test -p /dev/fd/$fd; then printf p; else printf -; fi; done"
async function kindsIn({ runtime }: Place, options: Partial<CommandOptions>): Promise<string> {
  const { stdout } = await runtime.run(DASH, ["-c", KINDS], { env: ENV, ...options })
  return textOf(stdout.bytes)
}

const ownCases: readonly PageCase[] = [
  {
    name: "a script is run by a program with threads that comes with its package",
    right: ["4000\n", "4000\n", "loaded", "loaded"],
    async got(place) {
      const { programs } = place.runtime
      const threads = await prepared("counting-threads")
      const counts = script("counts", THREADS, "nothing\n")
      counts.comes()
      await programs.onDemand(threads, counts.pkg)
      const first = await place.sh("counts")
      const { stdout } = await place.runtime.run("/usr/bin/counts")
      const states = ["counts", "counting-threads"].map((name) => programs.get(name)!.state.kind)
      return [first.out, textOf(stdout.bytes), ...states]
    },
  },
  {
    name: "a program with threads runs after a preload, which starts nothing",
    right: ["loaded", true, "4000\n", "loaded"],
    async got(place) {
      const { programs } = place.runtime
      // With the core in Rust the page has a process of its own from the first contents on that it brings.
      await programs.preload({
        name: "tool",
        programs: [{ path: "/usr/bin/tool", source: toolBytes }],
      })
      await place.sh("true")
      const before = place.counts().processes
      await programs.preload(await prepared("counting-threads"))
      const threads = programs.get("counting-threads")!
      const early = threads.state.kind
      const isQuiet = place.counts().processes === before
      const { stdout } = await place.runtime.run(THREADS)
      return [early, isQuiet, textOf(stdout.bytes), threads.state.kind]
    },
  },
  {
    name: "a shell says 127 for a program that nobody installed, and nothing is loaded for it",
    right: [127, true, 127, 0, "registered", 0],
    async got(place) {
      let loads = 0
      const source = (): Promise<Uint8Array> => {
        loads++
        return toolBytes()
      }
      const programs = [{ path: "/usr/bin/tool", source }]
      await place.runtime.programs.onDemand({ name: "tool", programs })
      const codeOf = async (line: string): Promise<unknown> =>
        ((await place.sh(line)).exit as { readonly code: number }).code
      const { err } = await place.sh("tools")
      const codes = [
        await codeOf("tools"),
        err.includes("not found"),
        await codeOf("/usr/bin/tools"),
      ]
      // A look at the program itself loads nothing either.
      codes.push(await codeOf("command -v tool && test -x /usr/bin/tool"))
      return codes.concat(place.runtime.programs.get("tool")!.state.kind, loads)
    },
  },
  {
    name: "a shell ends with the code of its last program, also with that of an interrupted one",
    right: { kind: "exited", code: 130, status: 130 },
    got: async (place) => (await place.sh("dash -c 'exit 130'")).exit,
  },
  {
    name: "a program that is told nothing starts in / with an empty environment",
    right: ["/\n", 0, ""],
    async got({ runtime }) {
      const { stdout } = await runtime.run(DASH, ["-c", "pwd"])
      const env = await runtime.run("/usr/bin/env")
      return [textOf(stdout.bytes), env.exit?.code, textOf(env.stdout.bytes)]
    },
  },
  {
    name: "no program can take the place of a file that the system makes up",
    right: ["ProgramConflictError", [], true],
    async got(place) {
      const { programs } = place.runtime
      const uptime = { path: "/proc/uptime", source: toolBytes }
      const install = programs.onDemand({ name: "uptime", programs: [uptime] })
      const name = await install.then(String, (error: Error) => error.name)
      const { out } = await place.sh("cat /proc/uptime")
      return [name, programs.status(), Number.parseFloat(out) > 0]
    },
  },
  {
    name: "a program sees pipes, and terminals only when somebody asks for them",
    right: ["ppp", "ppp", "ttt", "ptt"],
    async got(place) {
      const stdin = encoder.encode("in")
      return [
        await kindsIn(place, {}),
        await kindsIn(place, { stdin }),
        await kindsIn(place, { terminal: true }),
        await kindsIn(place, { terminal: true, stdin }),
      ]
    },
  },
  {
    name: "a start that is killed while its program loads leaves the load to another one that waits",
    right: [137, "kill", "/opt/tool b\n", 1, "loaded"],
    async got({ runtime }) {
      const asked = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      let loads = 0
      const source = async (): Promise<Uint8Array> => {
        loads++
        asked.resolve()
        await gate.promise
        return toolBytes()
      }
      const programs = [{ path: "/usr/bin/tool", aliases: ["/opt/tool"], source }]
      await runtime.programs.onDemand({ name: "tool", programs })
      const killed = runtime.spawn("/usr/bin/tool", ["a"])
      await asked.promise
      const other = runtime.run("/opt/tool", ["b"])
      await sleep(SETTLE_MS)
      const { exit, stopRequested } = await killed.kill()
      gate.resolve()
      const { stdout } = await other
      const { state } = runtime.programs.get("tool")!
      return [
        exit?.kind === "signaled" && exit.status,
        stopRequested,
        textOf(stdout.bytes),
        loads,
        state.kind,
      ]
    },
  },
  {
    name: "a mode that changes while a script loads counts for the next start, not for this one",
    right: ["ran\n", 0, 0o644, "EACCES", "ran\n"],
    async got(place) {
      const { filesystem, programs } = place.runtime
      const late = script("late", DASH, "echo ran\n")
      await programs.onDemand(late.pkg)
      const run = place.runtime.run("/usr/bin/late", [], { env: ENV })
      await late.asked
      await filesystem.chmod("/usr/bin/late", 0o644)
      late.comes()
      const { exit, stdout } = await run
      const mode = (await filesystem.stat("/usr/bin/late"))?.mode
      const refused = (await place.runtime.run("/usr/bin/late")).exit
      await filesystem.chmod("/usr/bin/late", 0o755)
      const again = await place.runtime.run("/usr/bin/late", [], { env: ENV })
      return [
        textOf(stdout.bytes),
        exit?.code,
        mode! & 0o777,
        refused?.kind === "start-failed" && refused.error,
        textOf(again.stdout.bytes),
      ]
    },
  },
  {
    name: "a program of 150 MB on a saved volume runs, and runs again for the next page",
    right: ["/opt/large a\n", "/opt/large b\n", "/opt/large c\n"],
    async got(place) {
      await place.runtime.dispose()
      const seen: string[] = []
      const run = async ({ runtime }: Place, argument: string): Promise<void> => {
        const { exit, stdout } = await runtime.run("/opt/large", [argument])
        seen.push(textOf(stdout.bytes) || JSON.stringify(exit))
      }
      const options = { filesystem: { storage: "opfs", name: "programs-large" } } as const
      const first = new Place(options)
      try {
        const { filesystem } = first.runtime
        await filesystem.mkdirp("/opt")
        await filesystem.writeFile("/opt/large", await toolOf(LARGE_BYTES), RUNNABLE)
        await run(first, "a")
        await run(first, "b")
      } finally {
        await first.runtime.dispose()
      }
      const second = new Place(options)
      try {
        await run(second, "c")
        await second.runtime.filesystem.remove("/opt/large")
      } finally {
        await second.runtime.dispose()
      }
      return seen
    },
  },
]
export const programCases = ownCases.concat(sessionCases)
