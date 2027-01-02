/** Programs that bring JavaScript along, in a real browser: what gets their adapter, and what never does. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { AdapterOptions } from "../../../../../kernel/page/types/programs.ts"
import { ActsAs } from "../../../../../kernel/core/shared-numbers.ts"
import { Steps } from "../../../../../kernel/page/own/files/steps.ts"
import { type PageCase, type Place, sleep, textOf } from "../case.ts"
import { builtProgram, saved, until, Watch, withOptions } from "../catalog/cases.ts"
import { ASKED, GUARDED_RUNNER, SCRIPTS } from "./asked.ts"

const TOOL_URL = "/tool.wasm"
const TOOL = "/usr/bin/tool"
/** Whatever starts with the adapter of `marking` ends with this status, and `tool` ends with 0 by itself. */
const MARK = 42
const MARKING = `export default () => ({ imports: {}, after: async () => ${MARK} })`
const OWN_EXIT = `export default () => ({ imports: { wasi_snapshot_preview1: { proc_exit() {} } }, after: async () => ${MARK} })`
/** As a program that nothing can run. */
export const REFUSED = "start-failed 8"
/** As one that isn't there. */
const MISSING = "start-failed 2"
/** What a shell answers for one that nothing can run. */
export const CANNOT_START = 126
export const LANE_WORKERS = ["/lane-worker.js", "/runner.js"]
/** Those of them that the page has started. */
export const lanesIn = ({ urls }: Watch): string[] =>
  LANE_WORKERS.filter((path) => urls.includes(new URL(path, location.href).href))
const SWAPS = 300
/** So long it goes on for a file that none of those starts has met. */
const SWAPS_MORE_S = 25
const OTHER = "the other file"
const REGISTERED = "the registered one"
/** What a shell sees of a start of each. */
const RAN = { [OTHER]: "x 0", [REGISTERED]: `./tool x ${MARK}` } as const
const SWAPPING = "they changed places until the end"
/** What a shell answers for one that a SIGTERM has ended. */
const TERMINATED = 143
const LOOK_MS = 5
/** Only its errors have a `line`. The runtime asks for something else. */
export const IN_WEBKIT = "line" in new Error()
export const moduleOf = (text: string): string =>
  URL.createObjectURL(new Blob([text], { type: "text/javascript" }))
export const bytesAt = async (url: string): Promise<Uint8Array> =>
  new Uint8Array(await (await fetch(url)).arrayBuffer())

const BIN_TOOL = "/work/bin/tool"
const HARD_LINK = "/work/bin/hard"
const SYMBOLIC_LINK = "/work/bin/node"
function linkTool({ files }: Place): Promise<number> {
  const rust = files.inRust!
  return new Steps(files).step(HARD_LINK, () =>
    rust.sure(rust.link(BIN_TOOL, HARD_LINK, { acts: ActsAs.Itself })),
  )
}

/** Registers `tool` so that whatever starts with its adapter can be told by its status. */
async function mark({ runtime }: Place, path = TOOL, url = moduleOf(MARKING)) {
  const adapter = `adapter of ${path}`
  runtime.registerAdapter(adapter, url)
  return installPrograms(runtime, [
    { name: path, programs: [{ path, adapter, source: () => bytesAt(TOOL_URL) }] },
  ])
}
/** Registers `jsguest`, which runs scripts, as another name. */
export async function addScripts(
  { runtime }: Place,
  path: string,
  options?: AdapterOptions,
): Promise<void> {
  const { bytes, receipt } = await builtProgram("jsguest")
  const adapter = `scripts of ${path}`
  runtime.registerAdapter(adapter, new URL(SCRIPTS, location.href), options)
  await installPrograms(runtime, [
    { name: path, programs: [{ path, adapter, source: bytes, prepared: receipt }] },
  ])
}
export async function endOf({ runtime }: Place, path: string): Promise<string> {
  const { exit } = await runtime.run(path)
  return `${exit!.kind} ${exit!.code}`
}
const outOf = async (place: Place, script: string): Promise<string> => (await place.sh(script)).out

/** What a script gets without asking a server, and what it has to ask one for. */
const OWN = ["a module from text", "WebAssembly"]
const FROM_SITES = ["a module", "another site's module", "JSON", "text", "another site's text"]
/** Names what of these it can load. */
const loading = (origin: string): string => `
  const here = "${origin}"
  const there = here.replace("127.0.0.1", "localhost")
  const [module, data] = ${JSON.stringify([ASKED.module, ASKED.data])}
  const text = new Blob(["export default 1"], { type: "text/javascript" })
  const empty = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
  const loads = {
    "a module from text": () => import(URL.createObjectURL(text)),
    WebAssembly: () => WebAssembly.compile(empty),
    "a module": () => import(here + module),
    "another site's module": () => import(there + module),
    JSON: () => import(here + data, { with: { type: "json" } }),
    text: () => import(here + data, { with: { type: "text" } }),
    "another site's text": () => import(there + data, { with: { type: "text" } }),
  }
  const tryAll = async () => {
    const loaded = []
    for (const [name, load] of Object.entries(loads))
      await load().then(() => loaded.push(name), () => {})
    os.write(loaded.join())
  }
  return tryAll()`
async function loadsOf(place: Place): Promise<string> {
  await addScripts(place, "/usr/bin/js")
  const { stdout } = await place.runtime.run("/usr/bin/js", ["-e", loading(location.origin)])
  return textOf(stdout.bytes)
}

const startCases: readonly PageCase[] = [
  {
    name: "a program runs the JavaScript of its adapter, with files and children",
    right: ["6 times 7 is 42\n", "/etc\n0\n", "one two\n"],
    async got(place) {
      await addScripts(place, "/usr/bin/js")
      const run = async (script: string): Promise<string> =>
        textOf((await place.runtime.run("/usr/bin/js", ["-e", script])).stdout.bytes)
      return [
        await run("os.write(`6 times 7 is ${6 * 7}\\n`)"),
        await run("const { status, out } = os.run('cd /etc; pwd'); os.write(`${out}${status}\\n`)"),
        await outOf(place, "js -e 'os.write(\"one two\\n\")' | cat"),
      ]
    },
  },
  {
    name: "links to a program have its adapter, and a copy of it has not",
    right: `${MARK} ${MARK} ${MARK} 0\n`,
    async got(place) {
      await place.sh("mkdir /work/bin")
      await mark(place, BIN_TOOL)
      const { files } = place
      const rust = files.inRust!
      await new Steps(files).step(SYMBOLIC_LINK, () =>
        rust.sure(rust.symlink("tool", SYMBOLIC_LINK, { acts: ActsAs.Itself })),
      )
      await linkTool(place)
      const { out, err } = await place.sh(
        `cd /work/bin; all=
        for name in tool node hard; do ./$name > /dev/null; all="$all $?"; done
        cp tool copy; ./copy > /dev/null; echo $all $?`,
      )
      return err === "" ? out : err
    },
  },
  {
    name: "a script whose first line names such a program starts it",
    right: `${MARK}\n`,
    async got(place) {
      await mark(place)
      await place.runtime.filesystem.writeFile("/tmp/script", `#!${TOOL}\n`, { mode: 0o755 })
      return outOf(place, "/tmp/script > /dev/null; echo $?")
    },
  },
  {
    name: "the same bytes as a program of the system: only the registered file has the adapter",
    right: [REFUSED, "exited 0", ["it is here"]],
    async got(place) {
      const heard: string[] = []
      const onError = (error: unknown): void =>
        void heard.push(/it is here|$/.exec(String(error))![0])
      return withOptions(place, { onError }, async (own) => {
        own.runtime.registerAdapter("throwing", moduleOf("throw new Error('it is here')"))
        const source = await bytesAt("/programs/echo.wasm")
        await installPrograms(own.runtime, [
          { name: "/opt/echo", programs: [{ path: "/opt/echo", adapter: "throwing", source }] },
        ])
        const ends = [await endOf(own, "/opt/echo"), await endOf(own, "/usr/bin/echo")]
        await until(() => heard.length > 0)
        return [...ends, heard]
      })
    },
  },
  {
    name: "Workers that run already hear of a new program with an adapter",
    right: [" 8 0\n", ` 8 ${MARK}\n`],
    async got(place) {
      // All at once, so in several Workers.
      const many = (path: string): string =>
        `for i in 1 2 3 4 5 6 7 8; do { ${path} > /dev/null; echo $?; } & done | sort | uniq -c | tr -s ' '; wait`
      await installPrograms(place.runtime, [
        {
          name: "/usr/bin/plain",
          programs: [{ path: "/usr/bin/plain", source: () => bytesAt(TOOL_URL) }],
        },
      ])
      const before = await outOf(place, many("plain"))
      await mark(place)
      return [before, await outOf(place, many(TOOL))]
    },
  },
]
const headerCases: readonly PageCase[] = [
  {
    name: "with the guide's header a program runs its scripts, and they can load nothing from any site",
    right: [OWN.concat(FROM_SITES).join(), OWN.join()],
    async got(place) {
      const open = await loadsOf(place)
      const guarded = { workers: { runner: GUARDED_RUNNER } }
      return [open, await withOptions(place, guarded, loadsOf)]
    },
  },
]
const swapCases: readonly PageCase[] = [
  {
    name: "a second visit to a saved volume installs the adapter on the same file again",
    right: [`exited ${MARK}`, `exited ${MARK}`],
    async got(place) {
      const options = saved("adapter-again")
      const visit = () =>
        withOptions(place, options, async (own) => {
          await mark(own)
          return endOf(own, TOOL)
        })
      return [await visit(), await visit()]
    },
  },
  {
    name: "whoever takes the place of a program doesn't get its adapter",
    right: ["mine 0\n", `${MARK}\n`],
    async got(place) {
      await place.sh("mkdir /work/bin; cp /usr/bin/echo /work/own")
      await mark(place, "/work/bin/tool")
      await place.sh("/work/bin/tool")
      const own = "cd /work/bin; mv tool moved; mv ../own tool; out=$(./tool mine); echo $out $?"
      return [await outOf(place, own), await outOf(place, "/work/bin/moved > /dev/null; echo $?")]
    },
  },
  {
    name: "a file that is written to loses the adapter",
    right: [`exited ${MARK}`, "exited 0", "exited 0"],
    async got(place) {
      const { filesystem } = place.runtime
      await mark(place)
      const before = await endOf(place, TOOL)
      await filesystem.writeFile(TOOL, await bytesAt("/programs/echo.wasm"))
      const other = await endOf(place, TOOL)
      // Also with the very bytes that it had.
      await filesystem.writeFile(TOOL, await bytesAt(TOOL_URL))
      return [before, other, await endOf(place, TOOL)]
    },
  },
  {
    name: "two files change places again and again while they start, and only the registered one ever has the adapter",
    right: [[], [OTHER, REGISTERED], SWAPPING],
    async got(place) {
      await place.sh("mkdir /work/bin; cp /usr/bin/echo /work/bin/own")
      await mark(place, "/work/bin/tool")
      // How often each of the two is there at a start is up to chance: it goes on until both were. A run lasts until all that it
      // has started is over, so it ends an `mv` that stands still too.
      const { out, err } = await place.sh(
        `cd /work/bin; ./tool > /dev/null
        (while mv tool a && mv own tool && mv a own; do echo >&3; done) > /dev/null 2> /work/said 3> /work/swaps & swaps=$!
        start() {
          out=$(./tool x 2> /dev/null); line="$out $?"; echo "$line"
          case $line in "${RAN[OTHER]}") other=1;; "${RAN[REGISTERED]}") registered=1;; esac
        }
        i=0; while [ $i -lt ${SWAPS} ]; do start; i=$((i + 1)); done
        end=$(($(date +%s) + ${SWAPS_MORE_S}))
        until [ "$other$registered" = 11 ] || [ $(date +%s) -ge $end ]; do start; done
        kill $swaps; wait $swaps; echo $?; wc -l < /work/swaps; cat /work/said >&2
        kill -KILL 0`,
      )
      const lines = out.trimEnd().split("\n")
      const [ended, swaps] = lines.splice(-2)
      const seen = Array.from(new Set(lines))
      // There is a moment without any file at that name.
      const possible: readonly string[] = [...Object.values(RAN), " 127"]
      const wrong = seen.filter((line) => !possible.includes(line))
      const files = Object.entries(RAN).flatMap(([file, line]) =>
        seen.includes(line) ? [file] : [],
      )
      const isSwapping = Number(ended) === TERMINATED && files.length === 2
      return [wrong, files, isSwapping ? SWAPPING : `${swaps} swaps, ended with ${ended}: ${err}`]
    },
  },
]
const endCases: readonly PageCase[] = [
  {
    name: "a program ends although its adapter has an exit of its own that does nothing",
    right: `exited ${MARK}`,
    async got(place) {
      await mark(place, TOOL, moduleOf(OWN_EXIT))
      return endOf(place, TOOL)
    },
  },
  {
    name: "a program that runs goes on when it and its adapter are taken back",
    right: ["late words\n", 0, MISSING],
    async got(place) {
      const { runtime } = place
      const { bytes, receipt } = await builtProgram("jsguest")
      const freeName = runtime.registerAdapter("scripts", SCRIPTS)
      const program = { path: "/usr/bin/js", adapter: "scripts", source: bytes, prepared: receipt }
      const { dispose } = await installPrograms(runtime, [{ name: "js", programs: [program] }])
      const input = new TransformStream<Uint8Array, Uint8Array>()
      const script = "os.run('echo > /tmp/up'); os.write(os.read('/dev/stdin'))"
      const running = runtime.run("/usr/bin/js", ["-e", script], { stdin: input.readable })
      while ((await runtime.filesystem.readText("/tmp/up")) === undefined) await sleep(LOOK_MS)
      const removed = dispose()
      freeName()
      while (await runtime.filesystem.stat(program.path)) await sleep(LOOK_MS)
      const missing = await endOf(place, program.path)
      const writer = input.writable.getWriter()
      await writer.write(new TextEncoder().encode("late words\n"))
      await writer.close()
      const { stdout, exit } = await running
      await removed
      return [textOf(stdout.bytes), exit!.code, missing]
    },
  },
  {
    name: "a link that stays after the program is taken back starts no adapter",
    right: ["0\n"],
    async got(place) {
      await place.sh("mkdir /work/bin")
      const { dispose } = await mark(place, BIN_TOOL)
      await place.sh(BIN_TOOL)
      await linkTool(place)
      await dispose()
      return [await outOf(place, "/work/bin/hard > /dev/null; echo $?")]
    },
  },
  {
    name: "an adapter that can't be loaded, or is none, fails the start, and `onError` says why",
    right: ["missing", "throwing", "number", "nameless"].flatMap((name) => [
      REFUSED,
      `${CANNOT_START}\n`,
      name,
    ]),
    got: async (place) => {
      const heard: string[] = []
      const onError = (error: unknown): void => void heard.push(String(error))
      const urls = {
        missing: "/no-such-module.js",
        throwing: moduleOf("throw new Error('this one throws')"),
        number: moduleOf("export default 7"),
        nameless: moduleOf("export default () => { throw Object.create(null) }"),
      }
      const reasons = {
        missing: /no-such-module\.js\) failed: \w+/,
        throwing: /failed: Error: this one throws$/,
        number: /failed: TypeError: its default export is no function$/,
        nameless: /failed: something without a text was thrown$/,
      }
      return withOptions(place, { onError }, async (own) => {
        const seen: string[] = []
        for (const name of ["missing", "throwing", "number", "nameless"] as const) {
          const path = `/usr/bin/${name}`
          await mark(own, path, urls[name])
          seen.push(await endOf(own, path), await outOf(own, `${path} 2> /dev/null; echo $?`))
          await until(() => heard.length === 2)
          const isTold = heard.splice(0).every((text) => {
            return text.startsWith(`Error: ${path} can't run`) && reasons[name].test(text)
          })
          seen.push(isTold ? name : heard.join())
        }
        return seen
      })
    },
  },
  {
    name: "a page has no Worker for lanes before the first program with an adapter runs, and none after its end",
    right: [[], true, 0],
    async got(place) {
      await place.runtime.dispose()
      const watch = new Watch()
      try {
        return await withOptions(place, {}, async (own) => {
          await mark(own)
          await own.sh("ls /usr/bin | head -n 3")
          const before = lanesIn(watch)
          await endOf(own, TOOL)
          const after = lanesIn(watch).length === LANE_WORKERS.length
          await own.runtime.dispose()
          return [before, after, watch.workers.size]
        })
      } finally {
        watch.stop()
      }
    },
  },
]
export const adapterCases = startCases.concat(headerCases, swapCases, endCases)
