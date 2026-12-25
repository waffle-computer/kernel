/** An open that waits for its file while something happens to its directory or to the program. A lookup keeps the directory that it began in, as on Linux. */
import { Signal } from "../../../proc/types.ts"
import { type Place, sleep } from "../../kernel/page/api/case.ts"
import { Downloads, Fate, LATE, type LateCase, SETTLE_MS, Watched } from "./late-tools.ts"

/** `open-waits.c` */
const OPENS = "/usr/bin/open-waits"
const FILE = `${LATE}/text`
const GO = "/tmp/go"
const HANDLED = "handled\n"
const MOVED = "moved\n"
const encoder = new TextEncoder()
const TEXT = "brought\n"
const { SIGCONT, SIGSTOP, SIGUSR1 } = Signal

async function opening({ runtime }: Place, way: string) {
  const downloads = await Downloads.of(runtime)
  const program = new Watched(runtime, OPENS, [way])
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
const moves = (way: string, name: string): LateCase => ({
  name,
  right: [[Fate.GOES_ON], MOVED + TEXT, 0],
  async got(place) {
    const scene = await opening(place, way)
    await place.runtime.filesystem.writeFile(GO, encoder.encode(""))
    await scene.program.whenSaid(MOVED)
    return readsIt(scene)
  },
})
export const lateOpenCases: readonly LateCase[] = [
  {
    ...moves(
      "chdir",
      "an open from the working directory still finds its file when another thread has left that one",
    ),
    known: "the open looks the name up again when it has come, from where the process is by then",
  },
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
]
