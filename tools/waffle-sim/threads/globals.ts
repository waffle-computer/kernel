/** The names that a program for several threads finds. */
import { type GlobalName, GLOBALS, GlobalSource } from "../allowlist.ts"
import { decodeBase64 } from "../engine-errors.ts"
import { functionConstructor, globalObject, LOGICAL_CORES, webAssembly } from "../globals.ts"
import type { ProgramGlobals } from "../program.ts"
import { engineErrors } from "../stacks.ts"
import { below, C } from "./control.ts"
import { realm } from "./realm.ts"
import { accesses, atomics, plainAccesses, views } from "./views.ts"

const EPOCH_MS = Date.UTC(2026, 0, 1)
/** How long a message to the sender's own event loop is on its way. */
const MESSAGE_MS = 0.005

/** Only for messages that come back to the same event loop. */
class Channel {
  readonly port1: {
    onmessage: ((event: { readonly data: unknown }) => void) | undefined
    close(): void
  } = { onmessage: undefined, close: () => void (this.port1.onmessage = undefined) }
  readonly port2 = {
    postMessage: (data: unknown) =>
      void realm.later(this, MESSAGE_MS, () => this.port1.onmessage?.({ data })),
    close: () => {},
  }
}
const dateWith = (clock: () => number): typeof Date => {
  const now = (): number => EPOCH_MS + Math.floor(clock())
  return class extends Date {
    constructor(...args: [] | [value: string | number | Date]) {
      super(args.length === 0 ? now() : args[0])
    }
    static override now(): number {
      return now()
    }
  } as typeof Date
}
/** What a microtask throws reaches nobody and would end the thread, also when it is only the end of the run. */
function soon(run: () => void): void {
  const here = realm
  queueMicrotask(() => {
    try {
      run()
    } catch (error) {
      here.fail(error)
    }
  })
}
const fraction = (): number => below(realm.baton.c, C.FAULTS, 2 ** 32) / 2 ** 32
const mathWith = (random: () => number): Math =>
  Object.create(Math, { random: { value: random } }) as Math
const simulated: ProgramGlobals = {
  ...engineErrors,
  ...accesses,
  ...views,
  // Code that is bundled along names these two, and nothing here calls them.
  console: undefined,
  crypto: undefined,
  navigator: { hardwareConcurrency: LOGICAL_CORES },
  Atomics: atomics,
  Function: functionConstructor(),
  WebAssembly: webAssembly(),
  atob: decodeBase64,
  performance: { now: () => realm.baton.clock, timeOrigin: EPOCH_MS },
  Date: dateWith(() => realm.baton.clock),
  Math: mathWith(fraction),
  queueMicrotask: soon,
  reportError: (error: unknown) => realm.fail(error),
  setTimeout: (callback: () => void, ms?: number, ...args: unknown[]) =>
    realm.setTimeout(callback, ms, ...args),
  clearTimeout: (id: number) => void realm.timers.delete(id),
  MessageChannel: Channel,
}
/** What the setup and the checks see. Nobody else runs then, no time passes and nothing is left to chance, so that two runs leave the same bytes behind. */
const still: ProgramGlobals = {
  ...simulated,
  ...plainAccesses,
  ...Object.fromEntries(Object.keys(views).map((name) => [name, Reflect.get(globalThis, name)])),
  Atomics,
  performance: { now: () => 0, timeOrigin: EPOCH_MS },
  Date: dateWith(() => 0),
  Math: mathWith(() => 0),
}
/** The language's own, and `undefined` for what only a browser has. The build has looked that all names are listed. */
function listedValue(name: GlobalName): unknown {
  const source: GlobalSource = GLOBALS[name]
  if (source === GlobalSource.NATIVE) return Reflect.get(globalThis, name)
  if (source !== GlobalSource.SIMULATED) return undefined
  throw new Error(`The simulator has no ${name} for several threads`)
}
/** For the names that a program uses. `added` are those that the suite brings along. */
export function globalsFor(
  names: readonly string[],
  isWatched: boolean,
  added: ProgramGlobals,
): ProgramGlobals {
  const own: Record<string, unknown> = { ...(isWatched ? simulated : still), ...added }
  const valueOf = (name: string): unknown =>
    Object.hasOwn(own, name) ? own[name] : listedValue(name as GlobalName)
  own.globalThis = globalObject(valueOf)
  return Object.fromEntries(names.map((name) => [name, valueOf(name)]))
}
