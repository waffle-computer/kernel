/** A system with a process number 1: what it is, what is left of its output, and how it ends. */
import type { BootedSystem } from "../../../../../kernel/page/types/boot.ts"
import { addDevices } from "../../../../../../../lab/terminals/devices.ts"
import { DASH, ENV, type PageCase, type Place, sleep } from "../case.ts"
import { Looking, messageOf, type } from "../terminals/looking.ts"

const FIRST = "/usr/bin/first"
/** As much as a terminal keeps for its reader. */
const QUEUE = 32_768
const NOTE = "/tmp/printed"
const PROMPT = "$ "
const LOOK_MS = 5
const EXITS_WITH = 42
const exited = (code: number): object => ({
  kind: "init-exited",
  exit: { kind: "exited", code, status: code },
})
const STOPPED = { kind: "stopped" }

const printing = ({ runtime }: Place, end: string, terminal?: string): Promise<BootedSystem> =>
  runtime.boot(FIRST, {
    args: ["letters", String(QUEUE), end, NOTE].concat(terminal ?? []),
  })
async function hasPrinted({ runtime }: Place): Promise<void> {
  while ((await runtime.filesystem.readText(NOTE)) === undefined) await sleep(LOOK_MS)
}
/** Reads what is left until the output ends. */
const rest = (terminal: BootedSystem["console"]): Promise<string> =>
  new Looking(terminal).letters(Infinity)
const WHOLE = `it ends after ${QUEUE}`
const outputAfter = (
  what: string,
  end: string,
  outcome: object,
  work: (system: BootedSystem, place: Place) => Promise<unknown> = async () => {},
): PageCase => ({
  name: `whoever reads only after ${what} gets all that was printed`,
  right: [outcome, WHOLE],
  async got(place) {
    const system = await printing(place, end)
    await work(system, place)
    return [await system.result, await rest(system.console)]
  },
})

export const bootCases: readonly PageCase[] = [
  {
    name: "a program begins as process number 1, on the console",
    right: [
      "pid 1, parent 0, group 1, session 1\r\n" +
        "terminals 111, its own 0\r\n" +
        "in /tmp, given, NAME=value\r\n" +
        "a child: 0\r\n",
      { slavePath: "/dev/pts/0", generation: 1 },
      exited(0),
    ],
    async got({ runtime }) {
      const options = { args: ["about", "given"], cwd: "/tmp", env: { NAME: "value" } }
      const system = await runtime.boot(FIRST, options)
      const said = await new Response(system.console.output).text()
      return [said, await system.console.ready, await system.result]
    },
  },
  {
    name: "/dev/console is the console, and leads to no later terminal",
    right: [
      "/dev/pts/0, device 5:1, mode 20620, group 5\r\n" +
        "its own 0\r\n" +
        "by its path: -1 Bad file descriptor\r\n",
      "/dev/pts/1",
      exited(EXITS_WITH),
    ],
    async got(place) {
      const { runtime } = place
      const system = await runtime.boot(FIRST, { args: ["console"] })
      await hasPrinted(place)
      await system.console.closeAndDrain()
      const { slavePath } = await system.openTerminal().ready
      await runtime.filesystem.writeFile("/tmp/go", "")
      return [await rest(system.console), slavePath, await system.result]
    },
  },
  {
    name: "the older C program: orphans, signals to process number 1 and to all, and switching off",
    right: ["c-console-ok\r\n", { kind: "power-action", action: "poweroff" }],
    async got({ runtime }) {
      const { console, result } = await runtime.boot("/usr/bin/pid1-boot-guest")
      return [await rest(console), await result]
    },
  },
  outputAfter("it has exited", "exit", exited(EXITS_WITH)),
  outputAfter("its crash", "crash", exited(1)),
  outputAfter("the system is off", "off", { kind: "power-action", action: "poweroff" }),
  outputAfter("the page has stopped it", "stay", STOPPED, async (system, place) => {
    await hasPrinted(place)
    await system.forceStop()
  }),
  outputAfter("the end of its runtime", "stay", STOPPED, async (_, place) => {
    await hasPrinted(place)
    await place.runtime.dispose()
  }),
  {
    name: "a further terminal keeps its output too, and the console has none of it",
    right: [
      { slavePath: "/dev/pts/1", generation: 2 },
      exited(EXITS_WITH),
      WHOLE,
      "it ends after 0",
    ],
    async got(place) {
      await place.runtime.filesystem.ready()
      await addDevices(place.files)
      // The second one has to be there before the program looks for it.
      const system = await place.runtime.boot(DASH, {
        args: [
          "-c",
          `while ! test -e /tmp/go; do sleep 0.01; done; exec ${FIRST} letters ${QUEUE} exit ${NOTE} /dev/pts/1`,
        ],
        env: ENV,
      })
      const further = system.openTerminal({ cols: 100, rows: 30 })
      const ready = await further.ready
      await place.runtime.filesystem.writeFile("/tmp/go", "")
      return [ready, await system.result, await rest(further), await rest(system.console)]
    },
  },
  {
    name: "a shell gets the console, and Ctrl-C and its size work there",
    right: ["40 120\r\n", "130\r\n", exited(3), "ended"],
    async got({ runtime }) {
      const { console, result } = await runtime.boot(FIRST, {
        args: ["shell"],
        env: { ...ENV, PS1: PROMPT },
        console: { cols: 120, rows: 40 },
      })
      const screen = new Looking(console)
      const say = async (line: string): Promise<string> => {
        type(console, `${line}\n`)
        await screen.until("\r\n")
        return screen.until(PROMPT)
      }
      await screen.until(PROMPT)
      const size = await say("stty size")
      type(console, "sleep 100\n")
      await screen.until("\r\n")
      await sleep(100)
      type(console, "\x03")
      await screen.until(PROMPT)
      const status = await say("echo $?")
      type(console, "exit 3\n")
      return [size, status, await result, await screen.end()]
    },
  },
  {
    name: "closeAndDrain ends a terminal with its output, also while a reader waits, and once for all who ask",
    right: ["abc", "ended", "Terminal is closed", "stopped"],
    async got(place) {
      await place.runtime.filesystem.ready()
      await addDevices(place.files)
      const system = await place.runtime.boot(DASH, {
        args: [
          "-c",
          "while ! test -e /dev/pts/1 || ! printf abc >/dev/pts/1; do sleep 0.01; done 2>/dev/null; sleep 100",
        ],
        env: ENV,
      })
      const terminal = system.openTerminal()
      const screen = new Looking(terminal)
      await screen.until("abc")
      const end = screen.end()
      await Promise.all([terminal.closeAndDrain(), terminal.closeAndDrain()])
      const closed = messageOf(Promise.resolve().then(() => terminal.write(new Uint8Array(1))))
      return [screen.text, await end, await closed, (await system.forceStop()).kind]
    },
  },
  {
    name: "a runtime boots once, and starts nothing beside its system",
    right: [
      "This runtime was booted before",
      "A booted runtime starts nothing beside its system",
      "A booted runtime starts nothing beside its system",
      "Booted system is stopped",
      "stopped",
    ],
    async got(place) {
      const { runtime } = place
      const system = await printing(place, "stay")
      const said = [
        await messageOf(runtime.boot(FIRST)),
        await messageOf(runtime.run(FIRST)),
        await messageOf(Promise.resolve().then(() => runtime.openTerminal())),
      ]
      const { kind } = await system.forceStop()
      const late = Promise.resolve().then(() => system.openTerminal())
      return said.concat(await messageOf(late), kind)
    },
  },
  {
    name: "a program that isn't there is the end of its system",
    right: { kind: "init-exited", exit: "start-failed" },
    async got({ runtime }) {
      const outcome = await (await runtime.boot("/sbin/nothing")).result
      return { kind: outcome.kind, exit: "exit" in outcome && outcome.exit.kind }
    },
  },
]
