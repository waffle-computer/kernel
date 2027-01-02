/** What a booted system leaves behind, and how many terminals it can have. */
import type { BootedSystem } from "../../../../../kernel/page/types/boot.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { DASH, ENV, type PageCase, sleep } from "../case.ts"
import { inVolume, leftBy, until, withRuntime } from "../life/tools.ts"
import { WaitingPeer } from "./egress.ts"
import { FIRST, hasPrinted, LETTERS, MOST_TERMINALS, NOTE, STOPPED, outputOf } from "./tools.ts"

const KEPT = "/work/starts"
/** In the middle of a start, of which nobody knows how long it takes. */
const PAUSES_MS = [0, 5, 20, 60]
const booted = (runtime: Runtime, end: string): Promise<BootedSystem> =>
  runtime.boot(FIRST, { args: [LETTERS, "10", end, NOTE] })

/** Each begins with a runtime that has just been made, which is disposed when it is over. */
const LIVES: readonly ((runtime: Runtime) => Promise<unknown>)[] = [
  async (runtime) => (await booted(runtime, "exit")).result,
  async (runtime) => (await booted(runtime, "off")).result,
  async (runtime) => (await booted(runtime, "stay")).forceStop(),
  async (runtime) => {
    const system = await booted(runtime, "stay")
    await Promise.all([system.openTerminal().ready, hasPrinted(runtime)])
  },
  async (runtime) => {
    const system = await booted(runtime, "stay")
    system.openTerminal()
    // Nobody waits for the terminal, and its reader goes on.
    void outputOf(system.console)
  },
]
/** Starts the system of the volume, which counts its starts, and answers what it has counted. */
const countStart = (options: Parameters<typeof withRuntime>[0]): Promise<unknown> =>
  withRuntime(options, async (runtime) => {
    const peer = new WaitingPeer()
    const script = `
      echo start >>${KEPT}; wc -l <${KEPT}
      rm -f /tmp/restart
      (crew reboot; : >/tmp/restart) &
      while ! test -e /tmp/restart; do sleep 0.01; done
      exec ${FIRST} ${LETTERS} 0 restart ${NOTE}
    `
    const args = ["-c", script]
    const { console, result } = await runtime.boot(DASH, { args, env: ENV, networkEgress: peer })
    const byte = await Promise.race([peer.sent.promise, result])
    if (!peer.signal || peer.signal.aborted) return [byte, "no open connection"]
    await runtime.filesystem.writeFile("/tmp/restart", "")
    const outcome = await result
    const closed = await until(() => peer.signal?.aborted === true)
    return [await outputOf(console), outcome, byte, closed]
  })
const RESTART = { kind: "power-action", action: "reboot" }

export const bootEndCases: readonly PageCase[] = [
  {
    name: "nothing is left of a system, however it ends",
    right: LIVES.map(() => ({})),
    async got(place) {
      await place.runtime.dispose()
      const left: unknown[] = []
      for (const live of LIVES) left.push(await leftBy(() => withRuntime({}, live)))
      return left
    },
  },
  {
    name: "nor of one whose runtime ends while it starts",
    right: PAUSES_MS.map(() => ({})),
    async got(place) {
      await place.runtime.dispose()
      const left: unknown[] = []
      for (const pauseMs of PAUSES_MS)
        left.push(
          await leftBy(() =>
            withRuntime({}, async (runtime) => {
              // It may have started before that.
              booted(runtime, "stay").catch(() => {})
              await sleep(pauseMs)
            }),
          ),
        )
      return left
    },
  },
  {
    name: "a system that restarts itself finds its files again",
    right: [
      ["1\r\n", RESTART, "x", true],
      ["2\r\n", RESTART, "x", true],
    ],
    async got(place) {
      await place.runtime.dispose()
      const volume = inVolume("boot-again")
      return [await countStart(volume), await countStart(volume)]
    },
  },
  {
    name: "the console counts among the terminals, and one that was closed makes room for another",
    right: [MOST_TERMINALS, "refused", "another", STOPPED],
    async got({ runtime }) {
      const system = await booted(runtime, "stay")
      const paths = new Set([(await system.console.ready).slavePath])
      let last = system.console
      while (paths.size < MOST_TERMINALS) {
        last = system.openTerminal()
        paths.add((await last.ready).slavePath)
      }
      const more = (): Promise<string> =>
        system.openTerminal().ready.then(
          () => "another",
          () => "refused",
        )
      const oneTooMany = await more()
      await last.closeAndDrain()
      return [paths.size, oneTooMany, await more(), await system.forceStop()]
    },
  },
]
