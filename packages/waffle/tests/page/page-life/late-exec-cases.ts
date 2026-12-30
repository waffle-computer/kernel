/**
 * Signals for a program that waits for the file of the next one. Linux has no such wait, so what is right stands in
 * `docs/host-abi.md` under "Signals during a download".
 */
import { Signal } from "../../../proc/types.ts"
import { Errno } from "../../../vfs/errno.ts"
import { ENV, type PageCase, type Place, sleep, textOf } from "../../kernel/page/api/case.ts"
import {
  Act,
  Downloads,
  Fate,
  type Handling,
  LATE,
  NO_HANDLER,
  OTHER,
  SETTLE_MS,
  TOOL,
  until,
  type Watched,
  waiterIn,
} from "./late-tools.ts"

const { SIGALRM, SIGCHLD, SIGCONT, SIGHUP, SIGINT, SIGKILL, SIGQUIT, SIGSTOP, SIGTERM, SIGUSR1 } =
  Signal
/** They ask a program to end. */
const ENDING = [SIGINT, SIGTERM, SIGHUP, SIGQUIT] as const
const OTHERS = [SIGCHLD, SIGALRM, SIGUSR1] as const
const HANDLED = "handled\n"
const INTERRUPTED = "interrupted\n"
const DONE = "tool done\n"
/** What a program says that goes on after it. */
const STAYS = "stays\n"
const STAYING = new TextEncoder().encode(`#!/usr/bin/dash\necho ${STAYS}/usr/bin/sleep 1000\n`)
const word = (signal: Signal): string => (signal === SIGINT ? INTERRUPTED : HANDLED)
/** What the child of a handler says in its own program, where no SIGTERM ends it. */
const CHILD_RUNS = "child runs\n"
/** What the handler gives to `_exit`. */
const EXITED = 5
const nameOf = (signal: Signal): string =>
  Object.entries(Signal).find(([, number]) => number === signal)![0]

interface Scene {
  readonly downloads: Downloads
  readonly waiter: Watched
}
/** The page has been asked for the program, and brings nothing yet. */
async function waiting({ runtime }: Place, handling: Handling): Promise<Scene> {
  const downloads = await Downloads.of(runtime)
  const waiter = waiterIn(runtime, handling)
  await downloads.whenAsked(TOOL)
  return { downloads, waiter }
}
/** Brings the program after a moment in which nothing else happens. Answers what became of the downloads, and of the program. */
async function goesOn({ downloads, waiter }: Scene): Promise<readonly unknown[]> {
  await sleep(SETTLE_MS)
  const fates = downloads.fates(TOOL)
  await downloads.bring(TOOL)
  return [fates].concat((await waiter.ended()) as never)
}

const endingCases = ENDING.map((signal): PageCase => ({
  name: `a handler for ${nameOf(signal)} ends an exec that waits for a download`,
  right: [`${word(signal)}EINTR\ngoes on\n`, [Fate.ABORTED]],
  async got(place) {
    const { downloads, waiter } = await waiting(place, { signals: [signal] })
    await waiter.send(signal)
    await waiter.whenSaid("goes on\n")
    await downloads.whenAborted(TOOL)
    return [await waiter.kill(), downloads.fates(TOOL)]
  },
}))
const otherCases = OTHERS.map((signal): PageCase => ({
  name: `a handler for ${nameOf(signal)} runs during the download, and the exec goes on`,
  right: [[Fate.GOES_ON], `${HANDLED}${HANDLED}${DONE}`, 0],
  async got(place) {
    const scene = await waiting(place, { signals: [signal] })
    await scene.waiter.send(signal)
    await scene.waiter.whenSaid(HANDLED)
    await sleep(SETTLE_MS)
    await scene.waiter.send(signal)
    await scene.waiter.whenSaid(HANDLED + HANDLED)
    return goesOn(scene)
  },
}))

export const lateExecCases: readonly PageCase[] = endingCases.concat(otherCases, [
  {
    name: "a signal without a handler ends the program and its download",
    right: ["", 128 + SIGTERM, [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, NO_HANDLER)
      await waiter.send(SIGTERM)
      const ended = await waiter.ended()
      await downloads.whenAborted(TOOL)
      return ended.concat([downloads.fates(TOOL)])
    },
  },
  {
    name: "with SA_RESTART an exec goes on after SIGINT too",
    right: [[Fate.GOES_ON], `${INTERRUPTED}${DONE}`, 0],
    async got(place) {
      const scene = await waiting(place, { signals: [SIGINT], restarts: true })
      await scene.waiter.send(SIGINT)
      await scene.waiter.whenSaid(INTERRUPTED)
      return goesOn(scene)
    },
  },
  {
    name: "SIGINT still ends an exec that has gone on after another signal",
    right: [`${HANDLED}${INTERRUPTED}EINTR\ngoes on\n`, [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, { signals: [SIGUSR1, SIGINT] })
      await waiter.send(SIGUSR1)
      await waiter.whenSaid(HANDLED)
      await sleep(SETTLE_MS)
      await waiter.send(SIGINT)
      await waiter.whenSaid("goes on\n")
      await downloads.whenAborted(TOOL)
      return [await waiter.kill(), downloads.fates(TOOL)]
    },
  },
  {
    name: "a program that is stopped during the download keeps it, and goes on after SIGCONT",
    right: [[Fate.GOES_ON], [Fate.GOES_ON], DONE, 0],
    async got(place) {
      const scene = await waiting(place, NO_HANDLER)
      await scene.waiter.send(SIGSTOP)
      await sleep(SETTLE_MS)
      const stopped = scene.downloads.fates(TOOL)
      await scene.waiter.send(SIGCONT)
      return [stopped].concat((await goesOn(scene)) as never)
    },
  },
  {
    name: "a file that comes while the program is stopped is run after SIGCONT, not before",
    right: ["", DONE, 0],
    async got(place) {
      const { downloads, waiter } = await waiting(place, NO_HANDLER)
      await waiter.send(SIGSTOP)
      await sleep(SETTLE_MS)
      await downloads.bring(TOOL)
      await sleep(SETTLE_MS)
      const { said } = waiter
      await waiter.send(SIGCONT)
      return [said].concat((await waiter.ended()) as never)
    },
  },
  {
    name: "a handler that runs another program drops the download of the first one",
    right: [`${HANDLED}tool other\n`, 0, [Fate.ABORTED], [Fate.OVER]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, {
        signals: [SIGUSR1],
        act: Act.RUNS_OTHER,
      })
      await waiter.send(SIGUSR1)
      await downloads.whenAsked(OTHER)
      await downloads.bring(OTHER)
      const ended = await waiter.ended()
      await downloads.whenAborted(TOOL)
      return ended.concat([downloads.fates(TOOL), downloads.fates(OTHER)])
    },
  },
  {
    name: "and that ends while the other program still runs",
    right: [`${HANDLED}${STAYS}`, [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, {
        signals: [SIGUSR1],
        act: Act.RUNS_OTHER,
      })
      await waiter.send(SIGUSR1)
      await downloads.whenAsked(OTHER)
      await downloads.bring(OTHER, STAYING)
      await waiter.whenSaid(STAYS)
      await downloads.whenAborted(TOOL)
      return [await waiter.kill(), downloads.fates(TOOL)]
    },
  },
  {
    name: "an exec in a handler keeps its own download through more signals, and the outer one too",
    right: [[Fate.GOES_ON], [Fate.GOES_ON], `${HANDLED}${HANDLED}tool other\n`, 0],
    async got(place) {
      const { downloads, waiter } = await waiting(place, {
        signals: [SIGUSR1, SIGALRM],
        act: Act.RUNS_OTHER,
      })
      await waiter.send(SIGUSR1)
      await downloads.whenAsked(OTHER)
      await waiter.send(SIGALRM)
      await waiter.whenSaid(HANDLED + HANDLED)
      await sleep(SETTLE_MS)
      const fates = [downloads.fates(TOOL), downloads.fates(OTHER)]
      await downloads.bring(OTHER)
      return fates.concat((await waiter.ended()) as never)
    },
  },
  {
    name: "an exec that fails in a handler leaves the outer download alone",
    right: [[Fate.GOES_ON], `${HANDLED}other: ENOENT\n${DONE}`, 0],
    async got(place) {
      const scene = await waiting(place, { signals: [SIGUSR1], act: Act.RUNS_OTHER })
      await scene.waiter.send(SIGUSR1)
      await scene.downloads.whenAsked(OTHER)
      // Time for the page to end a download that nobody waits for.
      await sleep(SETTLE_MS)
      scene.downloads.fail(OTHER, Errno.ENOENT)
      await scene.waiter.whenSaid("other: ENOENT\n")
      return goesOn(scene)
    },
  },
  {
    name: "so does one that a signal went through before it failed",
    right: [[Fate.GOES_ON], `${HANDLED}${HANDLED}other: ENOENT\n${DONE}`, 0],
    async got(place) {
      const scene = await waiting(place, { signals: [SIGUSR1, SIGALRM], act: Act.RUNS_OTHER })
      await scene.waiter.send(SIGUSR1)
      await scene.downloads.whenAsked(OTHER)
      await scene.waiter.send(SIGALRM)
      await scene.waiter.whenSaid(HANDLED + HANDLED)
      await sleep(SETTLE_MS)
      scene.downloads.fail(OTHER, Errno.ENOENT)
      await scene.waiter.whenSaid("other: ENOENT\n")
      return goesOn(scene)
    },
  },
  {
    name: "a child that a handler starts doesn't keep the outer download",
    right: [HANDLED + CHILD_RUNS, false, [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, {
        signals: [SIGUSR1],
        act: Act.STARTS_CHILD,
      })
      await waiter.send(SIGUSR1)
      await waiter.whenSaid(CHILD_RUNS)
      await waiter.send(SIGTERM)
      await downloads.whenAborted(TOOL)
      await sleep(SETTLE_MS)
      // A command isn't over as long as a child of it runs.
      const { isOver } = waiter
      return [await waiter.kill(), isOver, downloads.fates(TOOL)]
    },
  },
  {
    name: "a handler that exits lets the download go",
    right: [HANDLED, EXITED, [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, { signals: [SIGUSR1], act: Act.EXITS })
      await waiter.send(SIGUSR1)
      const ended = await waiter.ended()
      await downloads.whenAborted(TOOL)
      return ended.concat([downloads.fates(TOOL)])
    },
  },
  {
    name: "a handler that jumps out of the exec lets its download go, and the program goes on",
    right: [`${HANDLED}jumped\ngoes on\n`, [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, { signals: [SIGUSR1], act: Act.JUMPS })
      await waiter.send(SIGUSR1)
      await waiter.whenSaid("goes on\n")
      await downloads.whenAborted(TOOL)
      return [await waiter.kill(), downloads.fates(TOOL)]
    },
  },
  {
    name: "a kill stops the downloads of an exec and of the one in its handler",
    right: [HANDLED, 128 + SIGKILL, [Fate.ABORTED], [Fate.ABORTED]],
    async got(place) {
      const { downloads, waiter } = await waiting(place, {
        signals: [SIGUSR1],
        act: Act.RUNS_OTHER,
      })
      await waiter.send(SIGUSR1)
      await downloads.whenAsked(OTHER)
      await waiter.send(SIGKILL)
      const ended = await waiter.ended()
      await downloads.whenAborted(TOOL)
      await downloads.whenAborted(OTHER)
      return ended.concat([downloads.fates(TOOL), downloads.fates(OTHER)])
    },
  },
  {
    name: "a download that another program waits for too outlives the exec that let go of it",
    right: [[Fate.GOES_ON], `${INTERRUPTED}EINTR\ngoes on\n`, DONE, 0],
    async got(place) {
      const { downloads, waiter } = await waiting(place, { signals: [SIGINT] })
      const second = waiterIn(place.runtime, NO_HANDLER)
      // It has asked by then, and shares the download.
      await sleep(SETTLE_MS)
      await waiter.send(SIGINT)
      await waiter.whenSaid("goes on\n")
      const said = await waiter.kill()
      const [fates, ...ended] = await goesOn({ downloads, waiter: second })
      return [fates, said].concat(ended as never)
    },
  },
  {
    name: "a program that looks whether the file may run waits for it too, through a signal",
    right: ["alive\nyes\n", 1],
    async got({ runtime }) {
      const downloads = await Downloads.of(runtime)
      let said = ""
      const script = `trap 'echo alive' USR1; test -x ${TOOL} && echo yes`
      const running = runtime.spawn("/usr/bin/dash", ["-c", script], {
        env: ENV,
        stdout: { onChunk: (bytes) => void (said += textOf(bytes)) },
      })
      await downloads.whenAsked(TOOL)
      await running.signal(SIGUSR1)
      await sleep(SETTLE_MS)
      await downloads.bring(TOOL)
      await running.result
      await until("its words", () => said.includes("yes"))
      return [said, downloads.count(TOOL)]
    },
  },
  {
    name: "a shell looks in the next folder of PATH when the page can't bring the program from the first",
    right: ["found\n", "", 1],
    async got(place) {
      const downloads = await Downloads.of(place.runtime)
      await place.runtime.filesystem.writeFile("/tmp/text", "found\n")
      const over = place.sh(`PATH=${LATE}:/usr/bin; cat /tmp/text`)
      const first = `${LATE}/cat`
      await downloads.whenAsked(first)
      downloads.fail(first, Errno.EIO)
      const { out, err } = await over
      return [out, err, downloads.count(first)]
    },
  },
])
