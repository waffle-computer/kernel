/** Programs that a page registers one by one: how they are replaced, and by which paths they are found. */
import { ProgramConflictError } from "../../../kernel/page/types/programs.ts"
import type { Runtime } from "../../../runtime.ts"
import { ENV, type PageCase, type Place, sleep, textOf } from "../../kernel/page/api/case.ts"
import { sh } from "../../kernel/page/api/life/in-page.ts"
import { until, withRuntime } from "../../kernel/page/api/life/tools.ts"

const TOOL_URL = "/tool.wasm"
const APP = "/usr/bin/app"
const SCRIPT = "/tmp/script"
const LOOK_MS = 10
/** Time for something that should not happen. */
const SETTLE_MS = 300
const encoder = new TextEncoder()
const fetched = async (url: string): Promise<Uint8Array> =>
  new Uint8Array(await (await fetch(url)).arrayBuffer())

interface Counted {
  loads: number
  readonly source: () => Promise<Uint8Array>
}
/** `tool`, which says how it was called, or another program with its own output. */
function counted(url = TOOL_URL): Counted {
  const counted = {
    loads: 0,
    source: (): Promise<Uint8Array> => {
      counted.loads++
      return fetched(url)
    },
  }
  return counted
}
/** A release tells nobody when it is done, so whoever wants the path asks until it is free. */
async function replace(runtime: Runtime, path: string, { source }: Counted): Promise<() => void> {
  for (;;) {
    try {
      return runtime.registerProgram(path, { source })
    } catch (error) {
      if (!(error instanceof ProgramConflictError)) throw error
      await sleep(LOOK_MS)
    }
  }
}
/** What it prints, or how it failed. */
async function run(
  { runtime }: Place,
  path: string,
  args: readonly string[] = [],
): Promise<string> {
  const { exit, stdout } = await runtime.run(path, args, { env: ENV })
  if (exit?.code === 0) return textOf(stdout.bytes)
  return `${exit?.kind} ${exit && "error" in exit ? String(exit.error) : exit?.code}`
}
/** The number of the error that the page gets when it starts `path` itself. */
async function errorAt(place: Place, path: string): Promise<string> {
  const { exit } = await place.runtime.run(path, [], { env: ENV })
  return exit && "error" in exit ? String(exit.error) : `${exit?.kind} ${exit?.code}`
}
const ECHO = "/programs/echo.wasm"
const CAT = "/programs/cat.wasm"
const SPACED = "/tmp/two words"
const ONE_ARGUMENT = `#!${APP} ${SPACED}\n`
const NOT_PLAIN = ["app", "./app", "/usr/../bin/app", "/usr/bin/", "/usr//app", ""]

export const programCases: readonly PageCase[] = [
  {
    name: "programs that start at once share one load, and one that replaces it brings its own bytes",
    right: [["/usr/bin/app x\n", "/usr/bin/app x\n", "/usr/bin/app x\n"], "x\n", 1, 1],
    async got(place) {
      const first = counted()
      const second = counted(ECHO)
      const release = place.runtime.registerProgram(APP, first)
      const said = await Promise.all([1, 2, 3].map(() => run(place, APP, ["x"])))
      release()
      await replace(place.runtime, APP, second)
      return [said, await run(place, APP, ["x"]), first.loads, second.loads]
    },
  },
  {
    name: "a page may change its bytes as soon as a program is registered with them",
    right: "/usr/bin/app x\n",
    async got(place) {
      const source = await fetched(TOOL_URL)
      place.runtime.registerProgram(APP, { source })
      source.fill(0)
      return run(place, APP, ["x"])
    },
  },
  {
    name: "a release that is called again takes nothing from the program that came after it",
    right: ["x\n", "x\n", 0, 1],
    async got(place) {
      const first = counted()
      const second = counted(ECHO)
      const release = place.runtime.registerProgram(APP, first)
      release()
      await replace(place.runtime, APP, second)
      const before = await run(place, APP, ["x"])
      release()
      await sleep(SETTLE_MS)
      return [before, await run(place, APP, ["x"]), first.loads, second.loads]
    },
  },
  {
    name: "a release after the end of the runtime does nothing",
    right: ["released", "hi\n"],
    async got(place) {
      const { runtime } = place
      const release = runtime.registerProgram(APP, counted())
      await place.sh("true")
      await runtime.dispose()
      release()
      return withRuntime({}, async (next) => ["released", await sh(next, "echo hi")])
    },
  },
  {
    name: "a program goes on after its release, and nobody finds it any more",
    right: ["start-failed", true, "kill"],
    async got(place) {
      let said = ""
      const release = place.runtime.registerProgram(APP, counted())
      const running = place.runtime.spawn(APP, ["wait"], {
        env: ENV,
        stdout: { onChunk: (bytes) => void (said += textOf(bytes)) },
      })
      let isOver = false
      void running.result.then(() => (isOver = true))
      await until(() => said !== "")
      release()
      const isGone = async (): Promise<boolean> =>
        (await place.sh(`test -e ${APP} || echo gone`)).out === "gone\n"
      await until(isGone)
      const { exit } = await place.runtime.run(APP)
      await sleep(SETTLE_MS)
      const wentOn = !isOver
      return [exit?.kind, wentOn, (await running.kill()).stopRequested]
    },
  },
  {
    name: "a registered program runs through every path that leads to it, and is loaded once",
    right: [
      ["/bin/../usr/bin/./app 2\n", "/tmp/linked/app 3\n", "/tmp/name 4\n"],
      ["/usr/bin/app 5\n", "./app 6\n", "../usr/bin/app 7\n", "app 8\n"],
      1,
    ],
    async got(place) {
      const app = counted()
      place.runtime.registerProgram(APP, app)
      const root = await place.runtime.filesystem.root("/tmp")
      await root.symlink("/usr/bin", "linked")
      await root.symlink("linked/app", "name")
      const byPage = [
        await run(place, "/bin/../usr/bin/./app", ["2"]),
        await run(place, "/tmp/linked/app", ["3"]),
        await run(place, "/tmp/name", ["4"]),
      ]
      const byShell = await Promise.all(
        [`${APP} 5`, "cd /usr/bin; ./app 6", "cd /tmp; ../usr/bin/app 7", "app 8"].map(
          async (script) => (await place.sh(script)).out,
        ),
      )
      return [byPage, byShell, app.loads]
    },
  },
  {
    // The errors of execve(2) on Linux.
    name: "a path that doesn't lead to a program that may run fails as on Linux, and loads nothing",
    right: ["ENOTDIR", "ENOENT", "ENOTDIR", "EACCES", "EACCES", "ENOEXEC", "ENOENT", 0],
    async got(place) {
      const app = counted()
      const release = place.runtime.registerProgram(APP, app)
      const { filesystem } = place.runtime
      await filesystem.writeFile("/tmp/plain", "nothing", { mode: 0o644 })
      await filesystem.writeFile("/tmp/words", "nothing", { mode: 0o755 })
      const errors = [
        await errorAt(place, `${APP}/`),
        await errorAt(place, "/missing/../usr/bin/app"),
        await errorAt(place, `${APP}/../app`),
        await errorAt(place, "/usr/bin"),
        await errorAt(place, "/tmp/plain"),
        await errorAt(place, "/tmp/words"),
      ]
      release()
      await until(async () => (await errorAt(place, APP)) === "ENOENT")
      return errors.concat(await errorAt(place, APP), app.loads as never)
    },
  },
  {
    // execve(2): behind the interpreter's own argument comes the path of the script.
    name: "a registered program runs a script that names it, with the arguments of Linux",
    right: [`${APP} -x y ${SCRIPT} argument\n`, `${APP} -x y ./script argument\n`, 1],
    async got(place) {
      const app = counted()
      place.runtime.registerProgram(APP, app)
      const text = encoder.encode(`#!${APP} -x y\nnothing\n`)
      await place.runtime.filesystem.writeFile(SCRIPT, text, { mode: 0o755 })
      const byPage = await run(place, SCRIPT, ["argument"])
      const { out } = await place.sh("cd /tmp; ./script argument")
      return [byPage, out, app.loads]
    },
  },
  {
    // execve(2) of Linux: the rest of the first line is one argument, so `cat` finds the file with a space in its name.
    name: "everything behind the interpreter of a script is one argument",
    right: [`one file\n${ONE_ARGUMENT}`, `one file\n${ONE_ARGUMENT}`],
    async got(place) {
      const { filesystem } = place.runtime
      place.runtime.registerProgram(APP, counted(CAT))
      await filesystem.writeFile(SPACED, "one file\n")
      await filesystem.writeFile(SCRIPT, encoder.encode(ONE_ARGUMENT), { mode: 0o755 })
      return [await run(place, SCRIPT), (await place.sh(SCRIPT)).out]
    },
  },
  {
    name: "a path that isn't absolute and plain is refused at once, by its name",
    right: NOT_PLAIN.map((path) => ["TypeError", true, path]),
    async got({ runtime }) {
      const refusal = (path: string): unknown[] => {
        try {
          runtime.registerProgram(path, counted())
          return ["taken", false, path]
        } catch (error) {
          const { name, message } = error as Error
          return [name, message.includes(path), path]
        }
      }
      return NOT_PLAIN.map(refusal)
    },
  },
]
