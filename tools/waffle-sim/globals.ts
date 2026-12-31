import {
  GLOBALS,
  GlobalSource,
  isListed,
  UnlistedGlobalError,
  type BrowserName,
  type GlobalName,
  type SimulatedName,
} from "./allowlist.ts"
import { decodeBase64 } from "./engine-errors.ts"
import type { ActorHost } from "./host.ts"
import { SimMessageEvent, SimMessagePort, structuredCloneFor, type Channels } from "./ports.ts"
import type { ProgramGlobals } from "./program.ts"
import type { RandomStream } from "./random.ts"
import { errorsWithStacks } from "./stacks.ts"
import { dateFor, performanceFor, Timers } from "./time.ts"
import type { WaiterTable } from "./waits.ts"

const MAX_RANDOM_BYTES = 65_536
export const LOGICAL_CORES = 4

/** What the actors of one world share. */
export interface SharedServices {
  readonly channels: Channels
  readonly waiters: WaiterTable
}

/** `target` with some members replaced, and the rest inherited. */
function withOverrides(target: object, overrides: object): object {
  return Object.assign(Object.create(target) as object, overrides)
}

function notSimulated(api: string): () => never {
  return () => {
    throw new Error(`${api} is not simulated`)
  }
}

function randomUuid(entropy: RandomStream): string {
  const bytes = new Uint8Array(16)
  entropy.fill(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return bytes.toHex().replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")
}

function cryptoFor(actor: ActorHost): object {
  return {
    getRandomValues<T extends ArrayBufferView>(view: T): T {
      actor.enter("crypto.getRandomValues")
      if (view.byteLength > MAX_RANDOM_BYTES) {
        throw new DOMException("Too many random bytes", "QuotaExceededError")
      }
      actor.entropy.fill(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
      return view
    },
    randomUUID(): string {
      actor.enter("crypto.randomUUID")
      return randomUuid(actor.entropy)
    },
  }
}

/** A program that logs an error has nobody left to tell, so the run fails as with an uncaught one. */
function consoleFor(actor: ActorHost): object {
  return {
    error(...logged: readonly unknown[]): void {
      actor.enter("console.error")
      actor.failed(new Error(logged.map(String).join(" ")))
    },
  }
}

/** Compiling off the thread would finish at a time the host picks. */
export function webAssembly(): object {
  return withOverrides(WebAssembly, {
    compile: notSimulated("WebAssembly.compile"),
    compileStreaming: notSimulated("WebAssembly.compileStreaming"),
    instantiate: notSimulated("WebAssembly.instantiate"),
    instantiateStreaming: notSimulated("WebAssembly.instantiateStreaming"),
  })
}

/** The engine names object URLs at random, and keeps them for the whole process. */
function urlConstructor(): object {
  const refused: Partial<Record<PropertyKey, unknown>> = {
    createObjectURL: notSimulated("URL.createObjectURL"),
    revokeObjectURL: notSimulated("URL.revokeObjectURL"),
  }
  return new Proxy(URL, {
    get: (target, key) => refused[key] ?? (Reflect.get(target, key) as unknown),
  })
}

/** Code from a string would run outside the allowlist. */
export function functionConstructor(): object {
  const refuse = notSimulated("The Function constructor")
  return new Proxy(Function, { apply: refuse, construct: refuse })
}

type Bindings = Record<GlobalName, unknown>

/** What the browser an actor lives in adds to its globals. */
export interface BrowserGlobals extends Partial<Record<BrowserName, unknown>> {
  /** Members of `navigator`, such as `locks` and `storage`. */
  readonly navigator?: object
}

/** Holds its target for good: when the engine's own lets go is up to its collector. */
class StrongRef<T extends object> {
  constructor(private readonly target: T) {}

  deref(): T {
    return this.target
  }
}

/** Never says that a target is gone, for the same reason. */
class SilentRegistry {
  register(): void {}

  unregister(): boolean {
    return false
  }
}

/**
 * `globalThis` as a program sees it: the same names, and an error for any other. Under a symbol a
 * program may keep something of its own there, such as the mark of the one runtime of a page.
 */
export function globalObject(valueOf: (name: GlobalName) => unknown): object {
  const own = Object.create(null) as Record<symbol, unknown>
  const lookUp = (name: PropertyKey): unknown => {
    if (typeof name === "symbol") return own[name]
    if (!isListed(name)) throw new UnlistedGlobalError([String(name)])
    return valueOf(name)
  }
  return new Proxy(own, {
    get: (_, name) => lookUp(name),
    has: (_, name) => lookUp(name) !== undefined,
    set: (_, name, value) => {
      if (typeof name === "symbol") return Reflect.set(own, name, value)
      throw new UnlistedGlobalError([`assignment to ${String(name)}`])
    },
  })
}

/** Everything `actor`'s program may name. */
export function globalsFor(
  actor: ActorHost,
  shared: SharedServices,
  browser: BrowserGlobals = {},
): ProgramGlobals {
  const timers = new Timers(actor)
  const simulated: Omit<Record<SimulatedName, unknown>, "globalThis"> = {
    ...errorsWithStacks,
    AbortSignal: timers.abortSignal(),
    Atomics: shared.waiters.atomicsFor(actor),
    Date: dateFor(actor),
    FinalizationRegistry: SilentRegistry,
    Function: functionConstructor(),
    Math: withOverrides(Math, {
      random: () => {
        actor.enter("Math.random")
        return actor.entropy.fraction()
      },
    }),
    MessageChannel: shared.channels.constructorFor(actor),
    MessageEvent: SimMessageEvent,
    MessagePort: SimMessagePort,
    URL: urlConstructor(),
    WeakRef: StrongRef,
    WebAssembly: webAssembly(),
    atob: decodeBase64,
    clearInterval: timers.clear,
    clearTimeout: timers.clear,
    console: consoleFor(actor),
    crypto: cryptoFor(actor),
    navigator: { hardwareConcurrency: LOGICAL_CORES, ...browser.navigator },
    performance: performanceFor(actor),
    // Nobody listens for the event that it makes in a browser.
    reportError: (error: unknown) => {
      actor.enter("reportError")
      actor.failed(error)
    },
    setInterval: timers.setRepeating,
    setTimeout: timers.set,
    structuredClone: structuredCloneFor(actor),
  }
  const names = Object.keys(GLOBALS) as GlobalName[]
  const bindings = Object.fromEntries(
    names.map((name) => [name, bindingOf(name, { simulated, browser })]),
  ) as Bindings
  bindings.globalThis = globalObject((name) => bindings[name])
  return bindings
}

interface Suppliers {
  readonly simulated: Partial<Bindings>
  readonly browser: Partial<Bindings>
}

function bindingOf(name: GlobalName, { simulated, browser }: Suppliers): unknown {
  const source: GlobalSource = GLOBALS[name]
  if (source === GlobalSource.SIMULATED) return simulated[name]
  if (source === GlobalSource.BROWSER) return browser[name]
  return source === GlobalSource.NATIVE ? Reflect.get(globalThis, name) : undefined
}
