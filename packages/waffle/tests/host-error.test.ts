import { expect, test } from "bun:test"
import { capture } from "../browser/worker/capture.js"
import { CommandContinuation } from "../browser/worker/continuation.js"
import type { LiveBindings, Runner } from "../browser/worker/continuation-types.js"
import { ContinuationFailure } from "../browser/worker/completion.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { EAGAIN, EIO, ENOMEM, EPERM, EPIPE } from "../core/control/errno.js"
import { ExitCompletionError } from "../core/control/errors.js"
import { recordHandlerError } from "../core/control/handler-error.js"
import { FilesystemError } from "../core/filesystem.js"
import { WafflifyMemoryError } from "../interrupt/wafflify.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { WasmForkImport } from "../memory/wasm-format.js"
import { ProcessSignalExit } from "../proc/abi.js"
import { hostErrorErrno } from "../proc/abi/host-error.js"
import { spawnError, startFailure } from "../proc/start-failure.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { isFailedAllocation } from "../proc/intrinsics.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { callGuest } from "./fixtures/publication-wasm.js"

// Guest code shares the realm with the host imports, so it can change what `instanceof` answers
// and what any error inherits from.
const NativeRangeError = RangeError
const claimsEverything = { value: () => true, configurable: true }

/** Run `action` after the guest made `instanceof RangeError` always true. */
function withReplacedRangeError<T>(action: () => T): T {
  class Impostor extends NativeRangeError {
    static [Symbol.hasInstance](): boolean {
      return true
    }
  }
  globalThis.RangeError = Impostor as unknown as RangeErrorConstructor
  try {
    return action()
  } finally {
    globalThis.RangeError = NativeRangeError
  }
}

/** Run `action` after the guest hooked `Error`, whose static members every host error inherits. */
function withHookedError<T>(action: () => T): T {
  Object.defineProperty(Error, Symbol.hasInstance, claimsEverything)
  try {
    return action()
  } finally {
    Reflect.deleteProperty(Error, Symbol.hasInstance)
  }
}

/** Run `action` while each `[object, prototype]` pair has that prototype, then put them back. */
function withPrototypes<T>(
  changes: readonly (readonly [object, object | null])[],
  action: () => T,
): T {
  const before = changes.map(([object]) => Object.getPrototypeOf(object) as object | null)
  for (const [object, prototype] of changes) Object.setPrototypeOf(object, prototype)
  try {
    return action()
  } finally {
    for (const [index, [object]] of Array.from(changes.entries()).toReversed())
      Object.setPrototypeOf(object, before[index]!)
  }
}

/** Run `action` after the guest put `RangeError.prototype` behind every Wasm exception. */
const withRetargetedException = <T>(action: () => T): T =>
  withPrototypes([[WebAssembly.Exception.prototype, RangeError.prototype]], action)

/** Run `action` after the guest put `RangeError.prototype` behind every other error. */
const withRetargetedError = <T>(action: () => T): T =>
  withPrototypes(
    [
      [RangeError.prototype, null],
      [Error.prototype, RangeError.prototype],
    ],
    action,
  )

/** What this engine throws for an allocation it cannot make. */
function failedAllocation(): unknown {
  try {
    return new ArrayBuffer(Number.MAX_SAFE_INTEGER)
  } catch (error) {
    return error
  }
}

const realms = [
  ["an unchanged realm", <T>(action: () => T) => action()],
  ["a replaced RangeError", withReplacedRangeError],
  ["a hooked Error", withHookedError],
  ["a retargeted WebAssembly.Exception", withRetargetedException],
  ["a retargeted Error", withRetargetedError],
] as const

const mapped = [
  ["a process error", new ProcessError(ProcessErrno.PERM, "refused"), EPERM],
  ["a filesystem error", new FilesystemError(EPIPE), EPIPE],
  ["a failed allocation", failedAllocation(), ENOMEM],
  ["a failed allocation in Firefox", "out of memory", ENOMEM],
  [
    "a failed exit notice",
    new ExitCompletionError(new Error("revoked"), new FilesystemError(EPIPE)),
    EPIPE,
  ],
] as const

const propagated = [
  ["a process exit", new ProcessSignalExit(Signal.SIGKILL)],
  ["a siglongjmp", new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), [])],
  ["a failed continuation", new ContinuationFailure("replay diverged")],
  ["a runtime bug", new TypeError("service went away")],
  ["a thrown null", null],
  ["a thrown string", "stop"],
] as const

/** What `hostErrorErrno` throws for `error`. */
function thrownBy(error: unknown): { readonly error: unknown } | undefined {
  try {
    hostErrorErrno(error)
  } catch (thrown) {
    return { error: thrown }
  }
  return undefined
}

for (const [realm, run] of realms) {
  test(`host errors keep their errnos in ${realm}`, () => {
    const errnos = run(() => mapped.map(([, error]) => hostErrorErrno(error)))
    expect(errnos).toEqual(mapped.map(([, , errno]) => errno))
  })

  test(`every other throw goes on in ${realm}`, () => {
    const same = run(() => propagated.map(([, error]) => thrownBy(error)?.error === error))
    expect(same).toEqual(propagated.map(() => true))
  })
}

/** The errno `capture` finishes a fork with when publishing its snapshot throws `thrown`. */
function captureErrno(thrown: unknown): number {
  const { header, chunk, record, static_arena: region } = ContinuationAbi
  const memory = new WebAssembly.Memory({ initial: 2 })
  const view = new DataView(memory.buffer)
  const capacity = region.bytes - header.bytes
  const fields = [
    [header.magic, ContinuationAbi.arena_magic],
    [header.abi_revision, ContinuationAbi.abi_revision],
    [header.generation, 1],
    [header.first_chunk_base, header.bytes],
    [header.first_chunk_capacity, capacity],
    [header.top, header.bytes + chunk.bytes + record.trailer_bytes],
    [header.top_chunk_base, header.bytes],
    [header.bytes + chunk.capacity, capacity],
  ] as const
  for (const [offset, value] of fields) view.setUint32(offset, value, true)
  let finished = 0
  const live = {
    checkActive: () => {},
    wasi: { state: { rootedSnapshot: {} } },
    client: {
      continuationFinish: (_id: number, errno: number) => {
        finished = errno
        return 0
      },
    },
  } as unknown as LiveBindings
  const post = () => {
    throw thrown
  }
  capture({ memory, arena: () => 0 } as unknown as Runner, 1, live, post, true)
  return finished
}

for (const [realm, run] of realms) {
  test(`a fork capture reports ENOMEM only for a failed allocation in ${realm}`, () => {
    const bug = new TypeError("service went away")
    const errnos = run(() => [captureErrno(failedAllocation()), captureErrno(bug)])
    expect(errnos).toEqual([ENOMEM, EAGAIN])
  })
}

/** A command that can fork, whose owner answers a reservation with `answer`. */
async function forkingCommand(answer: () => number) {
  const bytes = await compileWat(
    "fork-reserve.wat",
    `(module (import "runtime_proc" "${WasmForkImport.Reserve}" (func (result i32))))`,
  )
  const continuation = new CommandContinuation(
    {
      module: new WebAssembly.Module(bytes),
      args: [],
      env: {},
      continuation: { executable: "/bin/fork" },
      runtimeProcess: { cwd: "/" },
    } as unknown as RuntimeWorkerRequest,
    () => {},
  )
  const imports = continuation.imports(undefined)
  continuation.bind({ exports: {} }, {
    client: { continuationReserve: answer },
    dispatcher: { dispatchAfterEffect: () => {} },
    checkActive: () => {},
  } as unknown as LiveBindings)
  const reserve = imports.runtime_proc![WasmForkImport.Reserve] as () => number
  return { continuation, reserve }
}

/** What a fork reservation returns or throws when the owner's reply throws `failure`. */
async function reservationOutcome(
  failure: unknown,
  realm: (action: () => void) => void,
  beforeThrow: () => void = () => {},
): Promise<unknown> {
  const { reserve } = await forkingCommand(() => {
    beforeThrow()
    throw failure
  })
  let outcome: unknown
  realm(() => {
    try {
      outcome = callGuest(reserve)
    } catch (error) {
      outcome = error
    }
  })
  return outcome
}

for (const [realm, run] of realms) {
  test(`a fork reservation rethrows a failed continuation in ${realm}`, async () => {
    const failure = new ContinuationFailure("replay diverged")
    expect(await reservationOutcome(failure, run)).toBe(failure)
  })
}

test("a fork reservation rethrows what left a handler, even a failed allocation", async () => {
  const failure = failedAllocation()
  const leaveHandler = () => recordHandlerError(failure)
  expect(await reservationOutcome(failure, (action) => action(), leaveHandler)).toBe(failure)
})

test("a stack that ends while a fork is captured stays a stack overflow", async () => {
  const { continuation, reserve } = await forkingCommand(() => 1)
  expect(callGuest(reserve)).toBe(0)
  const overflow = new RangeError("Maximum call stack size exceeded.")
  expect(continuation.failure(overflow)).toBe(overflow)
  expect(continuation.failure(new Error("lost"))).toBeInstanceOf(ContinuationFailure)
})

test("a string that left an earlier handler does not hide a fork's failed allocation", async () => {
  recordHandlerError("out of memory")
  expect(await reservationOutcome("out of memory", (action) => action())).toBe(-ENOMEM)
})

for (const [name, error] of [
  ["a failed allocation", failedAllocation()],
  ["a failed allocation in Firefox", "out of memory"],
  [
    "a module the preparation tool has no memory for",
    new WafflifyMemoryError("module too large", 1, 1),
  ],
] as const) {
  test(`${name} fails a start and a spawn with ENOMEM`, () => {
    expect(startFailure(error).error).toBe("ENOMEM")
    expect(spawnError(error).errno).toBe(ENOMEM)
  })
}

test("a revoked proxy is no failed allocation and fails a start and a spawn with EIO", () => {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  expect(isFailedAllocation(proxy)).toBe(false)
  expect(startFailure(proxy).error).toBe("EIO")
  expect(spawnError(proxy).errno).toBe(EIO)
})

test("making a runtime error hands it to no setter guest code put on Error.prototype", () => {
  const seen: unknown[] = []
  const before = Object.getOwnPropertyDescriptor(Error.prototype, "name")!
  Object.defineProperty(Error.prototype, "name", {
    configurable: true,
    get: () => "Error",
    set(this: unknown) {
      seen.push(this)
    },
  })
  try {
    const made = [
      new ProcessError(ProcessErrno.PERM, "refused"),
      new ProcessSignalExit(Signal.SIGKILL),
      new ExitCompletionError(new Error("revoked"), new Error("notice")),
    ]
    expect(made.map((error) => error.name)).toEqual([
      "ProcessError",
      "ProcessSignalExit",
      "ExitCompletionError",
    ])
  } finally {
    Object.defineProperty(Error.prototype, "name", before)
  }
  expect(seen).toEqual([])
})
