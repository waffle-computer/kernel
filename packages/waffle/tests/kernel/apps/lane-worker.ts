/** The Worker that answers all lanes, without the browser's locks. The test plays the page. */
import "../../../kernel/core-install.ts"
import type { NumberedAdapter } from "../../../kernel/lane/adapters.ts"
import { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import { LaneHost } from "../../../kernel/lane/lane-host.ts"
import type {
  FromLaneWorker,
  RunnerLost,
  RunnerNews,
  ToLaneWorker,
} from "../../../kernel/lane/messages.ts"
import type { CoreModules, RustCore } from "../../../kernel/core.ts"
import { LANES } from "../../../kernel/tables/layout.ts"
import { LaneCore } from "../../../kernel/core/lane-core.ts"
import { type ImageData, SystemImage } from "../../../kernel/late/system-image.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { BellOf } from "../../../kernel/tables/process.ts"
import { Files, type Kernel } from "../core.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { Hold } from "./lane-hold.ts"
import { type AnyRustCore, BIRTH, fixtureBinding, ownCore } from "./own-core.ts"

export interface LaneStart {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** The core in Rust that the page has, if it has one. */
  readonly core?: CoreModules | undefined
  /** What makes the calls of lanes in it. */
  readonly module?: WebAssembly.Module | undefined
  readonly bell: BellOf
  readonly image: ImageData
  /** What the page had told of before this Worker started. */
  readonly adapters: readonly NumberedAdapter[]
  readonly spins?: number | undefined
  /** No byte of a program's file ever comes from the disk. */
  readonly isStuck?: boolean | undefined
  /** One word, see `Hold`. */
  readonly hold?: Int32Array | undefined
}
/** Ends the turn that is held. */
export interface TurnEnds {
  readonly turnEnds: true
}
export type ToLane =
  | LaneStart
  | TurnEnds
  | Extract<ToLaneWorker, { compiled: unknown } | { adapter: unknown } | { unused: unknown }>
  | RunnerLost
export interface Failed {
  readonly failed: string
}
export type FromLane = Failed | RunnerNews | Extract<FromLaneWorker, { compiled: unknown }>

/** Longer than this Worker looks for something to do before it sleeps. Else it would be luck whether it is asleep by then. */
const COMPILE_MS = 50
const post = (message: FromLane, moved: Transferable[] = []): void => postMessage(message, moved)
class StuckFiles extends Files {
  constructor(
    private readonly kernel: Kernel,
    at: KernelLayout,
  ) {
    super(kernel.memory, at, LANES + 1)
  }
  /** It waits as for a real disk. With `BLOCK` alone it would ask again at once and for ever, and no message would get a turn. */
  override waited(): number {
    return this.kernel.blockUntil(this.waiter)
  }
}
/** The same with the core in Rust, which reads a program's file by itself. */
const stuck = (OfBuild: AnyRustCore): AnyRustCore =>
  class extends OfBuild {
    override readProgram(...given: Parameters<RustCore["readProgram"]>): number {
      const [, , , , { waiter }] = given
      if (!(this.around instanceof WorkerInRust)) throw new Error("no lane owner")
      return this.around.blockUntil(waiter)
    }
  }
/** Stops this Worker here, when the test wants it, until the test lets it go on. */
function stopHere(hold: Int32Array | undefined, wanted: Hold, held: Hold): void {
  if (hold && Atomics.compareExchange(hold, 0, wanted, held) === (wanted as number))
    Atomics.wait(hold, 0, held)
}
const holdsWakes = (hold: Int32Array | undefined): typeof LaneHost =>
  class extends LaneHost {
    protected override mayRun(p: Task): boolean {
      stopHere(hold, Hold.WakeWanted, Hold.WakeHeld)
      return super.mayRun(p)
    }
  }
/** Ends the turn that is held. */
let endTurn = (): void => {}
const turnsWith =
  (hold: Int32Array | undefined) =>
  (turn: () => void): void => {
    const isWanted =
      hold && Atomics.compareExchange(hold, 0, Hold.Wanted, Hold.Held) === (Hold.Wanted as number)
    if (isWanted) endTurn = turn
    else setImmediate(turn)
  }
let host: LaneHost | undefined
function start(given: LaneStart): void {
  const { memory, at, core, module, bell, image, adapters, spins, isStuck, hold } = given
  const { coreOf } = ownCore(isStuck ? stuck : (Usual) => Usual)
  const binding = fixtureBinding(
    { memory, at, number: LANES, bell, birth: BIRTH },
    core,
    coreOf,
    (kernel) => (isStuck ? new StuckFiles(kernel, at) : new Files(memory, at, LANES + 1)),
  )
  host = new (holdsWakes(hold))(binding, new SystemImage(image), {
    spare: 1,
    awaitsFirst: adapters.length === 0,
    spins,
    LaneCore,
    module,
    askTurn: turnsWith(hold),
    // It asks for this once a call was made.
    get traceLanes() {
      stopHere(hold, Hold.AnswerWanted, Hold.AnswerHeld)
      return false
    },
    compile: async (id, source, checked, signal) => {
      await Bun.sleep(COMPILE_MS)
      // As in a page, the tool that checks a stranger is loaded with the first one.
      return compile(id, source, { admitter }, checked, signal)
    },
    companion: () => Promise.reject(new Error("no program forks here")),
    share: (compiled) => post({ compiled }),
    onWanted: (wanted, init) => post({ wanted, init }, [init.port]),
    onStarting: (starting) => post({ starting }),
    onSpent: (spent) => post({ spent }),
    onRefused: (refused) => post({ refused }),
    onUnneeded: (unneeded) => post({ unneeded }),
    diagnostic: (text) => console.error(text),
  })
  for (const adapter of adapters) host.hearOf(adapter)
  // Bun tells nobody of a rejection here, and the test would wait for ever.
  host.open().catch((error: unknown) => post({ failed: String(error) }))
}
const admitter = async () =>
  (await import("../../../interrupt/rewriter-internal.ts")).rewriteInterruptsOwned
function turnEnds(): void {
  endTurn()
  endTurn = () => {}
}
function lose(lost: RunnerLost): void {
  host!.lose(lost)
  turnEnds()
}
onmessage = ({ data }: MessageEvent<ToLane>) => {
  if ("lost" in data) lose(data)
  else if ("turnEnds" in data) turnEnds()
  else if ("compiled" in data) host!.learn(data.compiled)
  else if ("adapter" in data) host!.hearOf(data.adapter)
  else if ("unused" in data) host!.forget(data.unused)
  else start(data)
}
