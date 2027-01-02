/// <reference lib="webworker" />
/** The thread of one actor. It stays from run to run, and starts the code under test anew for each. */
import type { ProgramGlobals } from "../program.ts"
import { withoutFrames } from "../stacks.ts"
import { Baton, CutOff, Ended, Over, type Timing } from "./baton.ts"
import { type Loaded, loadCode, outsiderOf } from "./code.ts"
import { A, ACTORS_AT, C, type ControlMemory, End, readText, Status } from "./control.ts"
import { globalsFor } from "./globals.ts"
import { live, turn } from "./loop.ts"
import { Mail } from "./mail.ts"
import { guardNatives } from "./natives.ts"
import { enter, Realm } from "./realm.ts"
import { rest } from "./rest.ts"
import type { Context, Subject, WasmContext } from "./subject.ts"
import { watchCopies } from "./views.ts"
import { stepsFor, type WasmParts } from "./wasm.ts"

export interface ActorSetup {
  readonly me: number
  /** The run that was the last one when this thread started. */
  readonly after: number
  readonly control: ControlMemory
  readonly memories: readonly SharedArrayBuffer[]
  readonly code: string
  /** Names that each case brings along. */
  readonly added: readonly string[]
  /** Of the first memory. */
  readonly wasm: (Pick<WasmParts, "codes" | "numbers"> & Pick<WasmContext, "memory">) | undefined
}
/** What the actors read of a case. */
export interface SharedCase extends Timing {
  readonly plan: unknown
  readonly globals: ProgramGlobals
}
type Actor = Omit<ActorSetup, "code" | "added"> &
  Loaded & {
    /** A subject of its own, which nobody sees and whose accesses are no steps. */
    readonly outsider: Subject<unknown>
  }

const FIRST_MEMORY = 1
function wasmOf({ wasm }: Actor, realm: Realm): WasmContext | undefined {
  if (!wasm) return undefined
  const { memory, numbers } = wasm
  const codes = Object.entries(wasm.codes).map(([name, code]) => [
    name,
    { module: code.module, sim: stepsFor(realm, FIRST_MEMORY, memory, code) },
  ])
  return { memory, numbers, codes: Object.fromEntries(codes) as WasmContext["codes"] }
}
function contextOf(actor: Actor, realm: Realm, plan: unknown): Context<unknown> {
  const { me, memories } = actor
  const { baton, mail, mourners } = realm
  return {
    me,
    plan,
    memories,
    wasm: wasmOf(actor, realm),
    note: (kind, a, b, d) => realm.note(kind, a, b, d),
    post: (to, data) => {
      baton.step(C.ATOMIC_ODDS)
      mail.send(me, to, data)
      baton.poke(to)
    },
    receive: (use) => void (realm.receive = use),
    pause: () => baton.step(C.ATOMIC_ODDS),
    busy: (ms) => baton.busy(ms),
    beMainThread: () => realm.beMainThread(),
    terminate: (actor, goesOn) => {
      baton.step(C.ATOMIC_ODDS)
      baton.terminate(actor, goesOn)
    },
    doom: (actor, steps) => {
      baton.step(C.ATOMIC_ODDS)
      baton.doom(actor, steps)
    },
    cutOff: (steps) => baton.cutOff(steps),
    wasCutOff: (error) => error instanceof CutOff,
    wasEnded: (error) => error instanceof Ended,
    atRisk: baton.atRisk,
    isGone: (actor) => baton.statusOf(actor) === Status.DEAD,
    gone: (actor) =>
      new Promise((resolve) => {
        mourners.set(actor, (mourners.get(actor) ?? []).concat(resolve))
      }),
  }
}

async function run(actor: Actor): Promise<void> {
  const { control, me, memories, names, boot, outsider } = actor
  const words = new Int32Array(control.words)
  const { plan, globals, ...timing } = JSON.parse(
    readText(words, C.CASE, control.case),
  ) as SharedCase
  const baton = new Baton(control, me, timing)
  const realm = enter(new Realm(baton, memories, new Mail(words, control.mail), outsider.isQuiet))
  running = realm
  realm.watch = outsider.watch?.({
    note: (kind, a, b, d) => realm.note(kind, a, b, d),
    atRisk: baton.atRisk,
    peek: (address) => baton.peek(FIRST_MEMORY, address),
  })
  tell(words, C.READY)
  try {
    baton.awaitTurn()
    // An error of its loading counts as one of its first step.
    const { subject } = boot(globalsFor(names, true, globals))
    await live(realm, () => subject.act(contextOf(actor, realm, plan))).catch(unlessEnded)
    if (baton.isEnded) baton.die()
    baton.end()
  } catch (error) {
    fail(baton, error)
  }
  // What the code left waiting may still run a little. It reaches nothing any more.
  await turn()
}
/** Its program need not catch that. */
function unlessEnded(error: unknown): void {
  if (!(error instanceof Ended)) throw error
}
function fail(baton: Baton, error: unknown): void {
  // Whoever is over does not have the turn any more, whatever its own code made of that.
  if (baton.over || error instanceof Over) return
  baton.report(error)
  try {
    baton.finish(End.THREW)
  } catch {
    // The end of the run ends this actor too.
  }
}
function tell(words: Int32Array, at: C): void {
  Atomics.add(words, at, 1)
  Atomics.notify(words, at)
}

async function serve(actor: Actor): Promise<never> {
  const words = new Int32Array(actor.control.words)
  for (let number = actor.after + 1; ; number++) {
    while (Atomics.load(words, C.RUN) < number) rest(words, C.RUN, number - 1)
    if (words[ACTORS_AT + actor.me * A.WORDS + A.STATUS] !== Status.ABSENT) await run(actor)
    running = undefined
    tell(words, C.PARKED)
  }
}
let running: Realm | undefined
const LEFT_REJECTED =
  "a promise was rejected, and nobody handled that. `bun test` does not say with which error, `bun run sim` does"
/** Beside the first one when the actor was ended and could still tidy up. */
const MAYBE_ITS_END =
  "This actor was ended. If its end is that error, nothing is wrong, and `bun run sim` passes"
/**
 * Under `bun test`, Bun ends a thread at the first rejection that nobody handles, and the handler below hears nothing of it. That may
 * be an error of the program, or `Over` in a promise that nobody waits for. The thread can still say that it is gone.
 *
 * It may also be `Ended`, which fails no run elsewhere, see `Realm.fail`. Here nothing tells that one from an error that the actor has
 * made while it tidied up, so the run fails, and the message names both.
 */
function tellOfItsEnd({ control, me }: ActorSetup): void {
  if (!running) return
  const { baton } = running
  fail(baton, new Error(baton.isEnded ? `${LEFT_REJECTED}. ${MAYBE_ITS_END}` : LEFT_REJECTED))
  const words = new Int32Array(control.words)
  words[ACTORS_AT + me * A.WORDS + A.LOST] = 1
  tell(words, C.PARKED)
}
// Promises that a run left behind are rejected with its end. Any other failure that nobody handles ends the run.
process.on("unhandledRejection", (error) => {
  if (!(error instanceof Over)) running?.fail(error)
})
/** Loads the code under test, and then runs one case after another for as long as the thread is there. */
async function begin(data: ActorSetup): Promise<never> {
  watchCopies()
  guardNatives()
  process.on("exit", () => tellOfItsEnd(data))
  const { code, added, ...rest } = data
  const { memories, wasm } = rest
  // The buffer that came by itself is another object for the same bytes, and the code under test takes this one.
  const first = wasm?.memory.buffer as unknown as SharedArrayBuffer | undefined
  const buffers = first ? memories.with(0, first) : memories
  const { names, boot } = await loadCode(code)
  const outsider = outsiderOf({ names, boot }, added)
  self.postMessage("ready")
  return serve({ ...rest, memories: buffers, names, boot, outsider })
}
self.onmessage = ({ data }: MessageEvent<ActorSetup>) => void withoutFrames(() => begin(data))
