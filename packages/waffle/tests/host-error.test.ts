import { expect, test } from "bun:test"
import { CommandContinuation, type LiveBindings } from "../browser/worker/continuation.js"
import { ContinuationFailure } from "../browser/worker/completion.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { ENOMEM, EPERM, EPIPE } from "../core/control/errno.js"
import { ExitCompletionError } from "../core/control/errors.js"
import { FilesystemError } from "../core/filesystem.js"
import { WasmForkImport } from "../memory/wasm-format.js"
import { ProcessSignalExit } from "../proc/abi.js"
import { hostErrorErrno } from "../proc/abi/host-error.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

// Guest code shares the realm with the host imports, so it can change what `instanceof` answers.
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

const realms = [
  ["an unchanged realm", <T>(action: () => T) => action()],
  ["a replaced RangeError", withReplacedRangeError],
  ["a hooked Error", withHookedError],
] as const

const mapped = [
  ["a process error", new ProcessError(ProcessErrno.PERM, "refused"), EPERM],
  ["a filesystem error", new FilesystemError(EPIPE), EPIPE],
  ["a failed allocation", new NativeRangeError("Array buffer allocation failed"), ENOMEM],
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
] as const

for (const [realm, run] of realms) {
  test(`host errors keep their errnos in ${realm}`, () => {
    const errnos = run(() => mapped.map(([, error]) => hostErrorErrno(error)))
    expect(errnos).toEqual(mapped.map(([, , errno]) => errno))
  })

  test(`every other throw has no errno in ${realm}`, () => {
    const errnos = run(() => propagated.map(([, error]) => hostErrorErrno(error)))
    expect(errnos).toEqual(propagated.map(() => undefined))
  })
}

test("a fork reservation rethrows a failed continuation when the guest replaced RangeError", async () => {
  const failure = new ContinuationFailure("replay diverged")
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
    client: {
      continuationReserve: () => {
        throw failure
      },
    },
    dispatcher: { dispatchAfterEffect: () => {} },
    checkActive: () => {},
  } as unknown as LiveBindings)
  const reserve = imports.runtime_proc![WasmForkImport.Reserve] as () => number
  let caught: unknown
  withReplacedRangeError(() => {
    try {
      reserve()
    } catch (error) {
      caught = error
    }
  })
  expect(caught).toBe(failure)
})
