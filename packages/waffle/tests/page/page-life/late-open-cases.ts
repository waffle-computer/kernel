/** An open that waits for its file while something happens to its directory or to the program. A lookup keeps the directory that it began in, as on Linux. */
import { Signal } from "../../../proc/types.ts"
import { type PageCase, type Place, sleep } from "../../kernel/page/api/case.ts"
import { Downloads, Fate, LATE, SETTLE_MS, Watched } from "./late-tools.ts"

/** `open-waits.c` */
const OPENS = "/usr/bin/open-waits"
const FILE = `${LATE}/text`
const GO = "/tmp/go"
const HANDLED = "handled\n"
const MOVED = "moved\n"
const encoder = new TextEncoder()
const TEXT = "brought\n"
const { SIGALRM, SIGCHLD, SIGCONT, SIGINT, SIGSTOP, SIGUSR1 } = Signal

async function opening({ runtime }: Place, ...way: string[]) {
  const downloads = await Downloads.of(runtime)
  const program = new Watched(runtime, OPENS, way)
  await downloads.whenAsked(FILE)
  return { downloads, program }
}
/** What the program says when the file comes, and what became of the download before that. */
async function readsIt({ downloads, program }: Awaited<ReturnType<typeof opening>>) {
  await sleep(SETTLE_MS)
  const fates = downloads.fates(FILE)
  await downloads.bring(FILE, encoder.encode(TEXT))
  return [fates].concat((await program.ended()) as never)
}
/** Each one once the handler of the last one has run. */
async function sendAll(program: Watched, signals: readonly Signal[]): Promise<void> {
  for (const [at, signal] of signals.entries()) {
    await program.send(signal)
    await program.whenSaid(HANDLED.repeat(at + 1))
  }
}
const moves = (way: string, name: string): PageCase => ({
  name,
  right: [[Fate.GOES_ON], MOVED + TEXT, 0],
  async got(place) {
    const scene = await opening(place, way)
    await place.runtime.filesystem.writeFile(GO, encoder.encode(""))
    await scene.program.whenSaid(MOVED)
    return readsIt(scene)
  },
})
/** Calls that wait for a name, how `open-waits` makes them, and what it says when the file is there. */
const CALLS = [
  ["open", "plain", TEXT],
  ["stat", "stat", `${TEXT.length} bytes\n`],
  ["unlink", "unlink", "removed\n"],
] as const
/** The handlers have no SA_RESTART. */
const ONCE = "once"

const signalled = CALLS.flatMap(([call, way, found]): PageCase[] => [
  {
    name: `${call} waits for the same download while handlers with SA_RESTART take one signal after the other`,
    right: [[Fate.GOES_ON], HANDLED.repeat(3) + found, 0],
    async got(place) {
      const scene = await opening(place, way)
      await sendAll(scene.program, [SIGINT, SIGCHLD, SIGALRM])
      return readsIt(scene)
    },
  },
  {
    name: `${call} goes on waiting after SIGCHLD and SIGALRM, whatever their handlers say`,
    right: [[Fate.GOES_ON], HANDLED.repeat(2) + found, 0],
    async got(place) {
      const scene = await opening(place, way, ONCE)
      await sendAll(scene.program, [SIGCHLD, SIGALRM])
      return readsIt(scene)
    },
  },
  {
    name: `${call} ends with EINTR, and so does the download, when a handler without SA_RESTART takes SIGINT`,
    right: [`${HANDLED}EINTR\n`, 0, [Fate.ABORTED]],
    async got(place) {
      const { downloads, program } = await opening(place, way, ONCE)
      await program.send(SIGINT)
      await downloads.whenAborted(FILE)
      return (await program.ended()).concat([downloads.fates(FILE)])
    },
  },
])
const NO_CHILD = "no child\n"
export const lateOpenCases: readonly PageCase[] = signalled.concat([
  {
    name: "posix_spawn with a file that comes late goes on after SIGCHLD, and its child reads the file",
    right: [[Fate.GOES_ON], HANDLED + TEXT + HANDLED + NO_CHILD, 0],
    async got(place) {
      const scene = await opening(place, "spawn", ONCE)
      await sendAll(scene.program, [SIGCHLD])
      return readsIt(scene)
    },
  },
  {
    name: "SIGINT ends such a posix_spawn with EINTR, and no child is left",
    right: [`${HANDLED}EINTR\n${NO_CHILD}`, 0, [Fate.ABORTED]],
    async got(place) {
      const { downloads, program } = await opening(place, "spawn", ONCE)
      await program.send(SIGINT)
      await downloads.whenAborted(FILE)
      return (await program.ended()).concat([downloads.fates(FILE)])
    },
  },
  moves(
    "chdir",
    "an open from the working directory still finds its file when another thread has left that one",
  ),
  moves(
    "reuse",
    "an open through a descriptor still finds its file when another thread gave the number to another directory",
  ),
  {
    // An open of a FIFO on Linux does the same: after a handler with SA_RESTART it begins again, with its arguments.
    name: "an open that begins again after a handler closed its directory says EBADF",
    right: [`${HANDLED}EBADF\n`, 0],
    async got(place) {
      const { program } = await opening(place, "closes")
      await program.send(SIGUSR1)
      return program.ended()
    },
  },
  {
    name: "a program that is stopped while it opens a file keeps the download",
    right: [[Fate.GOES_ON], TEXT, 0],
    async got(place) {
      const scene = await opening(place, "plain")
      await scene.program.send(SIGSTOP)
      await sleep(SETTLE_MS)
      await scene.program.send(SIGCONT)
      return readsIt(scene)
    },
  },
  {
    name: "so does one that is stopped after a handler has run",
    right: [[Fate.GOES_ON], HANDLED + TEXT, 0],
    async got(place) {
      const scene = await opening(place, "plain")
      await scene.program.send(SIGUSR1)
      await scene.program.whenSaid(HANDLED)
      await scene.program.send(SIGSTOP)
      await sleep(SETTLE_MS)
      await scene.program.send(SIGCONT)
      return readsIt(scene)
    },
  },
])
