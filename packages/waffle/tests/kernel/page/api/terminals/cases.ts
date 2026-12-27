/** Terminals with real programs in a real browser: long output, slow readers, keys and sizes that come meanwhile, and the end. */
import { DASH, ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import type { SpawnCommandOptions } from "../../../../../kernel/page/types/commands.ts"
import { count } from "../files/leftovers.ts"
import {
  begin,
  ENDS_OF_A_START,
  endOf,
  exitOf,
  GLASS,
  lettersOf,
  Looking,
  messageOf,
  type,
  typeAll,
} from "./looking.ts"

const MB = 1_000_000
const HANG_MS = 10_000
/** Commands whose terminal another program has opened. Each has a file that says so. */
let shared = 0
const CTRL_C = "\x03"
const CTRL_D = "\x04"
const [HUP, INT] = [1, 2]
const MOST_TERMINALS = 32
const PROMPT = "$ "
/** The steps of a start on the page are fewer. */
const START_ROUNDS = 40
/** What `glass over` prints for each: what it has waited for, what its read answers, and that it is a terminal. */
const ENDS_OF_INPUT = {
  off: "0 1\n",
  quiet: "0 1\n",
  other: "0 1\n",
  raw: "0 1\n",
  nonblock: "0 1\n",
  poll: "in 1 out 1 hup 0, 0 1\n",
  epoll: "in 1 hup 0, 0 1\n",
  child: "0 1\n",
}
const SETTLE_LOOKS = 100
const LOOK_MS = 20
const exited = (code: number): object => ({ kind: "exited", code, status: code })
const signaled = (code: number): object => ({ kind: "signaled", code, status: 128 + code })

/** A shell that a person uses. */
async function shell({ runtime }: Place) {
  const terminal = runtime.openTerminal()
  const screen = new Looking(terminal)
  const command = runtime.spawn(DASH, ["-i"], { terminal, env: { ...ENV, PS1: PROMPT } })
  await screen.until(PROMPT)
  return {
    terminal,
    screen,
    command,
    /** What a command prints. */
    async say(line: string): Promise<string> {
      type(terminal, `${line}\n`)
      await screen.until("\r\n")
      return screen.until(PROMPT)
    },
  }
}

/**
 * A command with `terminal: true` prints, and another program opens its terminal by name. `goesOn` and `other` are what the
 * two do then. Answers what each has printed.
 */
async function sharing(
  { runtime }: Place,
  [goesOn, other]: readonly [string, string],
  { isKilled = false, ...options }: SpawnCommandOptions & { readonly isKilled?: boolean } = {},
): Promise<string[]> {
  const file = `/tmp/held-${shared++}`
  const [here, held] = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const tells = ({ resolve }: typeof here) => ({
    onChunk: (bytes: Uint8Array): undefined => void resolve(textOf(bytes)),
  })
  const waits = `echo here; until [ -e ${file} ]; do sleep 0.02; done; ${goesOn}`
  const command = runtime.spawn(DASH, ["-c", waits], {
    env: ENV,
    terminal: true,
    stdout: tells(here),
    ...options,
  })
  await here.promise
  const opens = `exec 3<>/dev/pts/0; : >${file}; echo held; ${other}`
  const output = { stdout: tells(held), stderr: tells(held) }
  const holder = runtime.spawn(DASH, ["-c", opens], { env: ENV, ...output })
  const first = await held.promise
  if (isKilled) void command.kill()
  const said = command.result.then(({ stdout }) => textOf(stdout.bytes))
  const { promise: nothing, resolve: giveUp } = Promise.withResolvers<string>()
  const limit = setTimeout(giveUp, HANG_MS, "nothing")
  const all = [first, await Promise.race([said, nothing])]
  clearTimeout(limit)
  await holder.kill()
  return all
}

export const terminalCases: readonly PageCase[] = [
  {
    name: "closeAndDrain keeps the final write of a shell that has exited",
    right: [exited(0), "final"],
    async got({ runtime }) {
      const terminal = runtime.openTerminal()
      const command = runtime.spawn("/usr/bin/bash", ["-c", "printf final"], { terminal })
      const { exit } = await command.result
      const drain = terminal.closeAndDrain()
      await Promise.all([drain, runtime.dispose()])
      return [exit, await new Response(terminal.output).text()]
    },
  },
  {
    name: "a shell runs programs, and a signal from the keyboard ends only those",
    right: ["one two\r\n", "^C\r\n", "still here\r\n", exited(0)],
    async got(place) {
      const { terminal, screen, command, say } = await shell(place)
      const first = await say("echo one two")
      type(terminal, "sh -c 'echo now; sleep 100'\n")
      await screen.until("\r\nnow\r\n")
      type(terminal, CTRL_C)
      const interrupted = await screen.until(PROMPT)
      const second = await say("echo still here")
      type(terminal, CTRL_D)
      return [first, interrupted, second, await exitOf(command)]
    },
  },
  {
    name: "10 MB that nobody reads wait in the program, and are whole later",
    right: ["still running", "whole", exited(0)],
    async got(place) {
      // The system has started then, so the next program prints for all of the half second.
      await place.runtime.run(GLASS, ["letters", "1"])
      const { screen, command } = begin(place, ["letters", `${10 * MB}`])
      const isOver = command.result.then(() => "over")
      const early = await Promise.race([isOver, sleep(500).then(() => "still running")])
      return [early, await screen.letters(10 * MB), await exitOf(command)]
    },
  },
  {
    name: "40 MB come as fast as they can, and the page does other things meanwhile",
    right: ["whole", exited(0), true],
    async got(place) {
      const { screen, command } = begin(place, ["letters", `${40 * MB}`])
      let turns = 0
      const timer = setInterval(() => turns++, 1)
      const read = await screen.letters(40 * MB)
      clearInterval(timer)
      return [read, await exitOf(command), turns > 10]
    },
  },
  {
    name: "whoever reads slowly gets everything",
    right: ["whole", exited(0)],
    async got(place) {
      const { screen, command } = begin(place, ["letters", `${3 * MB}`])
      return [await screen.letters(3 * MB, () => sleep(5)), await exitOf(command)]
    },
  },
  {
    name: "a program hears of each new size while it prints",
    right: ["30 by 100", "37 by 111", exited(0)],
    async got(place) {
      const { terminal, screen, command } = begin(place, ["sizes", "37"])
      await screen.until("xyz")
      terminal.resize(100, 30)
      await screen.until("<")
      const first = await screen.until(">")
      terminal.resize(111, 37)
      await screen.until("<")
      return [first, await screen.until(">"), await exitOf(command)]
    },
  },
  {
    name: "Ctrl-C ends a program that prints without a pause, and the terminal is free again",
    right: [signaled(INT), exited(0), true],
    async got(place) {
      const { terminal, screen, command } = begin(place, ["forever"])
      for (let seen = 0; seen < 2 * MB;) seen += (await screen.reader.read()).value!.length
      type(terminal, CTRL_C)
      const late = (await screen.until("^C")).length
      const exit = await exitOf(command)
      const next = place.runtime.spawn(GLASS, ["keys"], { terminal })
      // The first one has left a full queue.
      await screen.until("ready")
      type(terminal, "q")
      // The key waits for room to show itself, and the program may take that first, again and again. Some pieces come before it, but not megabytes.
      return [exit, await exitOf(next), late < MB]
    },
  },
  {
    name: "a program that prints hears that its terminal is closed, and the output ends",
    right: ["ended", exited(5), "hung up"],
    async got(place) {
      const { terminal, screen, command } = begin(place, ["until-hung-up", "/tmp/note"])
      await screen.until("xyz")
      terminal.close()
      const end = await screen.end()
      const exit = await exitOf(command)
      return [end, exit, await place.runtime.filesystem.readText("/tmp/note")]
    },
  },
  {
    name: "a closed terminal ends a program that waits for somebody to read",
    right: signaled(HUP),
    async got(place) {
      const { terminal, screen, command } = begin(place, ["forever"])
      await screen.reader.read()
      await sleep(100)
      terminal.close()
      return exitOf(command)
    },
  },
  {
    name: "a long paste arrives whole at a program that shows nothing of it",
    right: ["whole", exited(0)],
    async got(place) {
      const { terminal, screen, command } = begin(place, ["paste", `${MB}`])
      await screen.until("ready")
      const said = screen.until("whole").then(() => "whole")
      await typeAll(terminal, lettersOf(MB))
      return [await said, await exitOf(command)]
    },
  },
  {
    name: "every key is answered, also while another terminal prints without a pause",
    right: ["abcdefghij", exited(0)],
    async got(place) {
      const loud = begin(place, ["forever"])
      const drained = loud.screen.end()
      const quiet = begin(place, ["keys"])
      await quiet.screen.until("ready")
      let answers = ""
      for (const key of "abcdefghij") {
        type(quiet.terminal, key)
        await quiet.screen.until(key)
        answers += key
      }
      loud.terminal.close()
      await drained
      type(quiet.terminal, "q")
      // On Linux the signal ends it. Here its next write may fail before that, and then it ends by itself with 1.
      await exitOf(loud.command)
      return [answers, await exitOf(quiet.command)]
    },
  },
  {
    name: "of two commands that start at once the first one has the terminal",
    right: [exited(0), "Terminal is busy with another command"],
    async got({ runtime }) {
      const terminal = runtime.openTerminal()
      // The first one also needs a pipe, so it takes longer.
      const first = runtime.run(GLASS, ["letters", "1"], { terminal, stdin: new Uint8Array(1) })
      const second = runtime.run(GLASS, ["letters", "1"], { terminal })
      const refused = await messageOf(second)
      return [(await first).exit, refused]
    },
  },
  {
    name: "a program that isn't there leaves the terminal free",
    right: ["start-failed", exited(0)],
    async got({ runtime }) {
      const terminal = runtime.openTerminal()
      const { exit } = await runtime.run("/bin/nothing", [], { terminal })
      const next = await runtime.run(GLASS, ["letters", "1"], { terminal })
      return [exit?.kind, next.exit]
    },
  },
  {
    name: "a command with its own input has the terminal for the rest",
    right: ["011 10\r\nerror\r\n", exited(3)],
    async got({ runtime }) {
      const terminal = runtime.openTerminal()
      const screen = new Looking(terminal)
      const stdin = new Uint8Array(1)
      const { exit } = await runtime.run(GLASS, ["about"], { terminal, stdin })
      const said = await screen.until("error\r\n")
      return [`${said}error\r\n`, exit]
    },
  },
  {
    name: "terminal: true makes terminals of all three, and keeps both outputs apart",
    right: [["111 00\n", "error\n"], ["011 10\n", "error\n"], ["110 00\n", ""], exited(3)],
    async got({ runtime }) {
      const about = async (options: object) => {
        const options_ = { terminal: true, ...options }
        const { exit, stdout, stderr } = await runtime.run(GLASS, ["about"], options_)
        return { exit, said: [textOf(stdout.bytes), textOf(stderr.bytes)] }
      }
      const all = await about({})
      const withInput = await about({ stdin: new Uint8Array(1) })
      const withoutErrors = await about({ stderr: "closed" })
      return [all.said, withInput.said, withoutErrors.said, all.exit]
    },
  },
  {
    name: "the input of terminal: true is over, whatever a program does with its settings",
    right: Object.values(ENDS_OF_INPUT),
    async got({ runtime }) {
      const said: string[] = []
      for (const how of Object.keys(ENDS_OF_INPUT)) {
        const { stdout, exit } = await runtime.run(GLASS, ["over", how], {
          terminal: true,
          deadlineMs: 5000,
          stdout: { limitBytes: 100 },
        })
        const { kind } = exit ?? { kind: "never began" }
        said.push(kind === "exited" ? textOf(stdout.bytes) : `${kind}: ${textOf(stdout.bytes)}`)
      }
      return said
    },
  },
  {
    name: "a command ends when its terminal closes while it starts, and the next terminal is free",
    right: { ends: ENDS_OF_A_START, strays: [] },
    async got({ runtime }) {
      const ends = new Set<string>()
      const strays: string[] = []
      for (let round = 0; round < START_ROUNDS; round++) {
        const first = runtime.openTerminal()
        type(first, "x")
        await new Looking(first).until("x")
        const command = runtime.spawn(GLASS, ["stray"], { terminal: first })
        for (let step = 0; step < round; step++) await Promise.resolve()
        first.close()
        const second = runtime.openTerminal()
        const screen = new Looking(second)
        ends.add(await endOf(command))
        await runtime.run(GLASS, ["letters", "3"], { terminal: second })
        const before = await screen.until("abc")
        if (before !== "") strays.push(before)
        second.close()
      }
      return { ends: Array.from(ends).toSorted(), strays }
    },
  },
  {
    name: "terminal: true gives every byte of a long output to its callback",
    right: [5 * MB, 5 * MB, exited(0)],
    async got({ runtime }) {
      let heard = 0
      const onChunk = (bytes: Uint8Array): undefined => void (heard += bytes.length)
      const stdout = { limitBytes: 6 * MB, onChunk }
      const args = ["letters", `${5 * MB}`]
      const result = await runtime.run(GLASS, args, { terminal: true, stdout })
      return [result.stdout.bytes.length, heard, result.exit]
    },
  },
  {
    name: "a stopped command with terminal: true waits for no program that has opened its terminal by name",
    right: [
      ["held\n", "here\n"],
      ["held\n", "here\nbye\n"],
      ["held\n", "here\nlater\n"],
    ],
    got: async (place) => [
      await sharing(place, ["exec sleep 100", "exec sleep 100"], { isKilled: true }),
      await sharing(place, ["echo bye", "exec sleep 100"], { onLeaderExit: "stop" }),
      // Nobody stops this one, so it gets the output of both.
      await sharing(place, [":", "sleep 0.5; echo later >&3"]),
    ],
  },
  {
    name: "terminals and commands on them leave nothing in the kernel",
    right: {},
    got: (place) =>
      place.left(async () => {
        const { runtime } = place
        for (let round = 0; round < 40; round++) {
          const { terminal, screen, command } = begin(place, ["letters", "10"])
          await screen.letters(10)
          await command.result
          terminal.close()
        }
        await runtime.run(GLASS, ["about"], { terminal: true })
        await runtime.run("/bin/nothing", [], { terminal: true })
        await runtime.spawn(GLASS, ["forever"], { terminal: true }).kill()
      }),
  },
  {
    name: "there is an end to how many terminals a page has, and a closed one makes room",
    right: ["all are open", "no terminal: errno 51", "no terminal: errno 51", "open"],
    async got({ runtime }) {
      const all = Array.from({ length: MOST_TERMINALS }, () => runtime.openTerminal())
      const use = async (terminal: (typeof all)[number]): Promise<string> => {
        const screen = new Looking(terminal)
        type(terminal, "x")
        await screen.until("x")
        return "open"
      }
      const states = await Promise.all(all.map(use))
      const more = runtime.openTerminal()
      const refused = await messageOf(more.output.getReader().read())
      const written = await messageOf(more.writable())
      all[7]!.close()
      const isAll = states.every((state) => state === "open")
      return [isAll ? "all are open" : states, refused, written, await use(runtime.openTerminal())]
    },
  },
  {
    name: "nothing is left of any terminal after dispose()",
    right: ["ended", "ended", "Runtime is disposed", { workers: 0, timers: 0 }],
    async got(place) {
      await place.runtime.dispose()
      const counting = count()
      try {
        const seen = await endBusy(new Place())
        for (let look = 0; look < SETTLE_LOOKS; look++) {
          const { workers, timers } = counting.left
          if (workers + timers === 0) break
          await counting.unseen(() => sleep(LOOK_MS))
        }
        return seen.concat(counting.left)
      } finally {
        counting.stop()
      }
    },
  },
]
/** Ends a runtime while one terminal is read, one isn't, and one waits for room. Answers what those hear who wait. */
export async function endBusy(own: Place): Promise<unknown[]> {
  const read = begin(own, ["forever"])
  await read.screen.until("xyz")
  begin(own, ["forever"])
  const idle = own.runtime.openTerminal()
  while (idle.write(new Uint8Array(100_000)) > 0);
  const room = messageOf(idle.writable())
  const ends = [read.screen.end(), new Looking(idle).end()]
  await own.runtime.dispose()
  return [...(await Promise.all(ends)), await room]
}
