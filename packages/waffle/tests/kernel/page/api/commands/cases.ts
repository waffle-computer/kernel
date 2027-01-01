/** Commands with the real programs, in a real browser. */
import { DASH, ENV, type PageCase, type Place, sleep, textOf } from "../case.ts"

const TREE = "/usr/bin/command-tree"
const KILLS = 60
const READERS = 30
const COMMANDS = 30
const TERM = 15
const LEADER_EXIT = 3
const DAEMON_MS = 400
const DEADLINE_MS = 1000
const LOOP = "while :; do :; done"
const exited = (code: number): object => ({ kind: "exited", code, status: code })
const signaled = (code: number): object => ({ kind: "signaled", code, status: 128 + code })
const failed = (code: number, error: string): object => ({
  kind: "start-failed",
  code,
  error,
  status: null,
})
const encoder = new TextEncoder()
type Spawned = ReturnType<Place["runtime"]["spawn"]>

/** Settled when the program has printed something, which `command-tree` does when its first process is over. */
async function onceItRuns(
  { runtime }: Place,
  path: string,
  args: readonly string[],
  options = {},
): Promise<Spawned> {
  const said = Promise.withResolvers<void>()
  const stdout = { onChunk: (): undefined => void said.resolve() }
  const command = runtime.spawn(path, args, { env: ENV, stdout, ...options })
  await Promise.race([said.promise, command.result])
  return command
}
async function killed(command: Spawned): Promise<unknown> {
  const { exit, stopRequested } = await command.kill()
  return [exit, stopRequested]
}
/** There is no `chmod`, but a copy of a program may be run, and keeps that when it gets other contents. */
async function writeProgram({ runtime }: Place, path: string, data: string | Uint8Array) {
  const stdin = typeof data === "string" ? encoder.encode(data) : data
  const args = ["-c", 'cp /usr/bin/echo "$0" && cat >"$0"', path]
  const { exit, stderr } = await runtime.run(DASH, args, { env: ENV, stdin })
  if (exit?.status !== 0) throw new Error(`cannot write ${path}: ${textOf(stderr.bytes)}`)
}

export const commandCases: readonly PageCase[] = [
  {
    name: "the leader PID agrees with the shell before and after exec",
    right: [exited(0), true],
    async got({ runtime }) {
      const script = `echo $$; exec ${DASH} -c 'echo $$'`
      const command = runtime.spawn("/usr/bin/bash", ["-c", script], { env: ENV })
      const pid = await command.pid
      const { stdout, exit } = await command.result
      return [exit, textOf(stdout.bytes) === `${pid}\n${pid}\n`]
    },
  },
  {
    name: "a refused signal rejects while the command runs and is harmless after exit",
    right: ["signal: errno 28", signaled(9)],
    async got(place) {
      const command = await onceItRuns(place, DASH, ["-c", `echo on; ${LOOP}`])
      const reason = await command.signal(35).catch((error: Error) => error.message)
      const { exit } = await command.kill()
      await command.signal(35)
      return [reason, exit]
    },
  },
  {
    name: "arguments, environment, folder, output and exit code",
    right: ["a b|1|/tmp\n", "bad\n", exited(3)],
    async got(place) {
      const script = 'echo "$1|$X|$(pwd)"; echo bad >&2; exit 3'
      const { exit, stdout, stderr } = await place.runtime.run(DASH, ["-c", script, "sh", "a b"], {
        cwd: "/tmp",
        env: { ...ENV, X: "1" },
      })
      return [textOf(stdout.bytes), textOf(stderr.bytes), exit]
    },
  },
  {
    name: "a script starts the program in its first line",
    right: ["-/tmp/script- -one-\n", exited(0)],
    async got(place) {
      await writeProgram(place, "/tmp/script", `#!${DASH}\necho "-$0- -$1-"\n`)
      const { exit, stdout } = await place.runtime.run("/tmp/script", ["one"])
      return [textOf(stdout.bytes), exit]
    },
  },
  {
    name: "why a start failed",
    right: [
      failed(2, "ENOENT"),
      failed(13, "EACCES"),
      failed(20, "ENOTDIR"),
      failed(40, "ELOOP"),
      failed(8, "ENOEXEC"),
      failed(2, "ENOENT"),
      failed(2, "ENOENT"),
      {},
    ],
    async got(place) {
      const { runtime } = place
      const exits: unknown[] = []
      const fail = async (path: string, options = {}): Promise<void> => {
        exits.push((await runtime.run(path, [], options)).exit)
      }
      await runtime.filesystem.writeFile("/tmp/plain", "not to be run")
      await writeProgram(place, "/tmp/loop", "#!/tmp/loop\n")
      await writeProgram(place, "/tmp/text", "echo hi\n")
      await writeProgram(place, "/tmp/lost", "#!/usr/bin/none\n")
      const left = await place.left(async () => {
        await fail("/usr/bin/none")
        await fail("/tmp/plain")
        await fail("/tmp/plain/more")
        await fail("/tmp/loop")
        await fail("/tmp/text")
        await fail("/tmp/lost")
        await fail(DASH, { cwd: "/none" })
      })
      return exits.concat(left)
    },
  },
  {
    name: "a broken program fails to start",
    right: [failed(8, "ENOEXEC"), exited(0)],
    async got(place) {
      const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
      await writeProgram(place, "/tmp/broken", new Uint8Array(header.concat(1, 200, 7)))
      const { exit } = await place.runtime.run("/tmp/broken")
      return [exit, (await place.sh("exit 0")).exit]
    },
  },
  {
    name: "a signal goes to the program, which may handle it",
    right: ["on\ngot it\n", exited(4), null],
    async got(place) {
      const script = `trap 'echo got it; exit 4' TERM; echo on; ${LOOP}`
      const command = await onceItRuns(place, DASH, ["-c", script])
      await command.signal(TERM)
      const { stdout, exit, stopRequested } = await command.result
      return [textOf(stdout.bytes), exit, stopRequested ?? null]
    },
  },
  {
    name: "a signal sent right after the call reaches the program",
    right: signaled(TERM),
    async got({ runtime }) {
      const command = runtime.spawn("/usr/bin/sleep", ["3"])
      await command.signal(TERM)
      return (await command.result).exit
    },
  },
  {
    name: "a signal reaches a whole pipeline",
    right: signaled(TERM),
    async got(place) {
      const command = await onceItRuns(place, DASH, ["-c", `echo on; ${LOOP} | cat`])
      await command.signal(TERM)
      return (await command.result).exit
    },
  },
  {
    name: "a deadline ends a loop",
    right: [signaled(9), "deadline"],
    async got(place) {
      // Time runs from the call on, and the first start is slow.
      await place.sh("true")
      const options = { env: ENV, deadlineMs: DEADLINE_MS }
      const { exit, stopRequested } = await place.runtime.run(DASH, ["-c", LOOP], options)
      return [exit, stopRequested]
    },
  },
  {
    name: "kill of a pipeline",
    right: [signaled(9), "kill"],
    got: async (place) => killed(await onceItRuns(place, DASH, ["-c", `echo on; ${LOOP} | cat`])),
  },
  {
    name: "a killed program is signaled, however fast it notices the end of its input",
    right: [],
    async got(place) {
      const wrong: unknown[] = []
      for (let i = 0; i < READERS; i++) {
        const stdin = new ReadableStream<Uint8Array>()
        const script = "echo on; read line; exit 5"
        const command = await onceItRuns(place, DASH, ["-c", script], { stdin })
        const { exit } = await command.kill()
        if (exit?.kind !== "signaled") wrong.push(exit)
      }
      return wrong
    },
  },
  {
    name: "kills at any moment of a start leave nothing behind",
    right: {},
    got: (place) =>
      place.left(async () => {
        for (let i = 0; i < KILLS; i++) {
          const command = place.runtime.spawn(DASH, ["-c", `echo on; ${LOOP} | cat`], { env: ENV })
          await sleep(i / 4)
          const { stopRequested } = await command.kill()
          if (stopRequested !== "kill") throw new Error(`the ${i}th was not killed`)
        }
      }),
  },
  {
    name: "the result comes when a child in another session is over too",
    right: [exited(LEADER_EXIT), "done"],
    async got({ runtime }) {
      const { exit } = await runtime.run(TREE, ["daemon", String(DAEMON_MS), "/tmp/noted"])
      return [exit, (await runtime.filesystem.readText("/tmp/noted")) ?? "nothing"]
    },
  },
  {
    name: "with stop, the first program's end ends the rest",
    right: [exited(LEADER_EXIT), null, "nothing", {}],
    async got(place) {
      const { runtime } = place
      const seen: unknown[] = []
      const left = await place.left(async () => {
        const options = { onLeaderExit: "stop" } as const
        const args = ["daemon", String(DAEMON_MS), "/tmp/noted"]
        const { exit, stopRequested } = await runtime.run(TREE, args, options)
        await sleep(2 * DAEMON_MS)
        seen.push(exit, stopRequested ?? null)
        seen.push((await runtime.filesystem.readText("/tmp/noted")) ?? "nothing")
      })
      return seen.concat(left)
    },
  },
  ...["stubborn", "runner", "row"].map((what): PageCase => ({
    name: `kill ends children in sessions of their own: ${what}`,
    right: [[exited(LEADER_EXIT), "kill"], {}],
    async got(place) {
      let end: unknown
      const left = await place.left(async () => {
        const command = await onceItRuns(place, TREE, [what])
        end = await killed(command)
      })
      return [end, left]
    },
  })),
  {
    name: "a command and its tree are nobody else's",
    right: [exited(0), "hello"],
    async got(place) {
      const input = Promise.withResolvers<string>()
      const other = place.runtime.spawn("/usr/bin/cat", [], { stdin: late(input.promise) })
      await other.pid
      await killed(await onceItRuns(place, TREE, ["row"]))
      input.resolve("hello")
      const { exit, stdout } = await other.result
      return [exit, textOf(stdout.bytes)]
    },
  },
  {
    name: "a first start beside a busy one",
    right: "1\n2\n3\n",
    async got(place) {
      const busy = await onceItRuns(place, DASH, ["-c", `echo on; ${LOOP}`])
      const { stdout } = await place.runtime.run("/usr/bin/seq", ["3"])
      await busy.kill()
      return textOf(stdout.bytes)
    },
  },
  {
    name: "many at once",
    right: true,
    async got(place) {
      const all = await Promise.all(
        Array.from({ length: COMMANDS }, (_, at) => place.sh(`echo ${at}`)),
      )
      return all.every(({ out }, at) => out === `${at}\n`)
    },
  },
  {
    name: "the end of a runtime ends its commands",
    right: "Runtime was disposed while running a command",
    async got(place) {
      const { result } = await onceItRuns(place, DASH, ["-c", `echo on; ${LOOP}`])
      await place.runtime.dispose()
      return result.then(
        () => "it ended",
        (error: Error) => error.message,
      )
    },
  },
]
/** Keeps the command waiting for input until the case supplies it. */
function late(text: Promise<string>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(await text))
      controller.close()
    },
  })
}
