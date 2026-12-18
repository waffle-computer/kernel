import { DispatchFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { GuestExit, exitReason } from "../../core/control/guest-exit.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { Signal } from "../../proc/types.js"
import {
  call,
  DROP,
  END,
  guestModule,
  i32,
  I32_EQ,
  signal,
  spawnImport,
  store,
  swallow,
  wait32,
  when,
} from "../threads-guest-module.js"
import { createThreadRuntime } from "../threads-runtime-host.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { deadline, until } from "../threads-runtime-regression-controls.js"

// Guests that swallow everything an import throws, in Bun or a browser page. Their memory is
// shared, so the page sees a guest that ran on even when no import of it answers any more.

const PATH = "/bin/swallows"
const EXIT_CODE = 7
const HANDLER_EXIT_CODE = 9
/** A guest stores 1 here when it runs on after the call that should have ended it. */
const RAN_ON = 64
/** A guest stores 1 here right before it blocks. */
const READY = 72
const PARKED = 80
const IOVEC = 96
const NREAD = 104
const BUFFER = 112
/** Where a dispatcher has `claim_signal` write the signal's `siginfo_t`. */
const SIGINFO = 512
const STDIN = 0

const Import = { SPAWN: 0, EXIT: 1, READ: 2, SIGNAL: 3, CLAIM_SIGNAL: 4 } as const
const imports = [
  spawnImport,
  { name: "proc_exit", params: [0x7f], result: false },
  { name: "fd_read", params: [0x7f, 0x7f, 0x7f, 0x7f] },
  { module: "runtime_proc", name: "signal", params: [0x7f, 0x7f] },
  { module: "runtime_proc", name: "claim_signal", params: [0x7f] },
]

const exit = (code: number) => i32(code).concat(call(Import.EXIT))
const runOn = store(RAN_ON, i32(1))
const setSignal = (signum: number, mode: number) =>
  i32(signum).concat(i32(mode), call(Import.SIGNAL), DROP)
const block = store(IOVEC, i32(BUFFER)).concat(
  store(IOVEC + 4, i32(1)),
  signal(READY),
  i32(STDIN),
  i32(IOVEC),
  i32(1),
  i32(NREAD),
  call(Import.READ),
  DROP,
)
/** Runs no import of its own: only the checkpoints in the loop can end it. */
const spin = signal(READY).concat([0x03, 0x40, 0x0c, 0, END])
/** Takes the pending signal and leaves its number on the stack. */
const claim = i32(SIGINFO).concat(call(Import.CLAIM_SIGNAL))
/** SIGUSR1's handler lets signals in as libc does, then swallows what SIGUSR2's handler throws. */
const nestedDispatch = when(
  claim.concat(i32(Signal.SIGUSR2), [I32_EQ]),
  exit(HANDLER_EXIT_CODE),
).concat(
  setSignal(0, RuntimeSignalMode.CRITICAL_EXIT),
  swallow(setSignal(Signal.SIGUSR2, RuntimeSignalMode.RAISE)),
  setSignal(Signal.SIGUSR2, RuntimeSignalMode.HANDLE),
  runOn,
  i32(DispatchFlags.RAN),
)

export interface SwallowingGuest {
  readonly name: string
  readonly source: Uint8Array<ArrayBuffer>
  /** Sent once the guest blocks. */
  readonly send?: number
  readonly exit: { readonly kind: string; readonly code: number }
}

export const swallowingGuests: readonly SwallowingGuest[] = [
  {
    name: "proc_exit",
    source: guestModule({ imports, initial: swallow(exit(EXIT_CODE)).concat(runOn) }),
    exit: { kind: "exited", code: EXIT_CODE },
  },
  {
    name: "proc_exit in a secondary thread",
    source: guestModule({
      imports,
      initial: i32(0).concat(call(Import.SPAWN), DROP, wait32(PARKED)),
      secondary: swallow(exit(EXIT_CODE)).concat(runOn),
    }),
    exit: { kind: "exited", code: EXIT_CODE },
  },
  {
    name: "a fatal signal it raises",
    source: guestModule({
      imports,
      initial: swallow(setSignal(Signal.SIGTERM, RuntimeSignalMode.RAISE)).concat(runOn),
    }),
    exit: { kind: "signaled", code: Signal.SIGTERM },
  },
  {
    name: "a fatal signal that ends a blocking read",
    source: guestModule({ imports, initial: swallow(block).concat(runOn) }),
    send: Signal.SIGTERM,
    exit: { kind: "signaled", code: Signal.SIGTERM },
  },
  {
    name: "an exit in a signal handler",
    source: guestModule({
      imports,
      initial: setSignal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE).concat(swallow(block), runOn),
      dispatch: claim.concat(DROP, exit(HANDLER_EXIT_CODE), i32(DispatchFlags.RAN)),
    }),
    send: Signal.SIGUSR1,
    exit: { kind: "exited", code: HANDLER_EXIT_CODE },
  },
  {
    name: "an exit in a signal handler that interrupts a loop",
    source: guestModule({
      imports,
      initial: setSignal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE).concat(swallow(spin), runOn),
      dispatch: claim.concat(DROP, exit(HANDLER_EXIT_CODE), i32(DispatchFlags.RAN)),
    }),
    send: Signal.SIGUSR1,
    exit: { kind: "exited", code: HANDLER_EXIT_CODE },
  },
  {
    name: "an exit in a handler that ran inside another handler",
    source: guestModule({
      imports,
      initial: setSignal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE).concat(
        setSignal(Signal.SIGUSR2, RuntimeSignalMode.HANDLE),
        swallow(block),
        runOn,
      ),
      dispatch: nestedDispatch,
    }),
    send: Signal.SIGUSR1,
    exit: { kind: "exited", code: HANDLER_EXIT_CODE },
  },
]

/**
 * Run `guest`; `local` runs load the Worker sources directly. Every wait has a limit that names the
 * guest and the step. `report` gets each step before it starts, for a page that stops answering.
 */
export async function runSwallowingGuest(
  guest: SwallowingGuest,
  local: boolean,
  report: (line: string) => void = () => {},
) {
  const step = <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const label = `${guest.name}: ${name}`
    report(label)
    return deadline(work(), `${label} did not finish`)
  }
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(local, errors)
  try {
    const programs = [{ path: PATH, source: async () => guest.source }]
    await step("install", () =>
      installPrograms(runtime, [defineProgramPackage({ name: "swallows", programs })]),
    )
    // Nothing ever arrives on stdin: a read waits until something ends the guest.
    const command = runtime.spawn(PATH, [], { stdin: new ReadableStream<Uint8Array>() })
    const { send } = guest
    if (send !== undefined) {
      await step("reach its blocking call", () =>
        until(() => images.memories.size === 1 && images.word(READY) === 1, "a blocking guest"),
      )
      await step("take the signal", () => command.signal(send))
    }
    const { exit: ended, stderr } = await step("end", () => command.result)
    return {
      exit: { kind: ended?.kind, code: ended && "code" in ended ? ended.code : undefined },
      ranOn: images.word(RAN_ON) === 1,
      stderr: new TextDecoder().decode(stderr.bytes),
      errors,
    }
  } catch (error) {
    // The disposal below can fail too, and its error would replace this one.
    report(`${guest.name}: ${String(error)}`)
    throw error
  } finally {
    restore()
    await step("dispose the runtime", () => runtime.dispose())
  }
}

const text = (value: string) => [value.length].concat(Array.from(new TextEncoder().encode(value)))
const section = (id: number, body: number[]) => [id, body.length].concat(body)
/** `run` calls the import `f` and returns 1 when its `catch_all` caught something, else 0. */
const catcher = (code: number[]) =>
  new Uint8Array(
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
      section(1, [2, 0x60, 0, 0, 0x60, 0, 1, 0x7f]),
      section(2, [1].concat(text("e"), text("f"), [0, 0])),
      section(3, [1, 1]),
      section(7, [1].concat(text("run"), [0, 1])),
      section(10, [1, code.length + 1, 0].concat(code)),
    ),
  )
const catchers = {
  legacy: catcher([0x06, 0x7f, 0x10, 0, 0x41, 0, 0x19, 0x41, 1, 0x0b, 0x0b]),
  try_table: catcher([
    0x02, 0x40, 0x1f, 0x40, 1, 2, 0, 0x10, 0, 0x0b, 0x41, 0, 0x0f, 0x0b, 0x41, 1, 0x0b,
  ]),
}

/** What each encoding's `catch_all` does with an exit and with another JavaScript error. */
export function catchAllOutcomes() {
  const outcome = (bytes: Uint8Array<ArrayBuffer>, thrown: Error) => {
    const f = new GuestExit().boundary(() => {
      throw thrown
    })
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: { f } })
    try {
      return (instance.exports.run as () => number)() === 1 ? "caught" : "returned"
    } catch (error) {
      return exitReason(error) === thrown ? "left with its reason" : String(error)
    }
  }
  return Object.entries(catchers).map(([encoding, bytes]) => ({
    encoding,
    exit: outcome(bytes, new ExecutionUnwind("exit")),
    error: outcome(bytes, new Error("an embedder's error")),
  }))
}
