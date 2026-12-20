import { DispatchFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { ProcessExitKind, Signal } from "../../proc/types.js"
import { block, claim, Import, imports, READY, runOn, RAN_ON, setSignal } from "./guest-exit-run.js"
import {
  call,
  count,
  DROP,
  guestModule,
  i32,
  load,
  store,
  swallow,
  wait32,
  when,
} from "../threads-guest-module.js"
import { createThreadRuntime } from "../threads-runtime-host.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { deadline, until } from "../threads-runtime-regression-controls.js"

// Guests that run out of stack, in Bun or a browser page. The engine decides how deep a guest gets,
// so nothing here depends on the depth: only on how the program ends and what it did before.

const OVERFLOWS = "/bin/overflows"
const SURVIVES = "/bin/survives"
const PARKED = 80
const IOVEC = 96
const WRITTEN = 104
const BUFFER = 112
/** How many writes returned success to the guest. */
const WRITES = 120
/** The last errno a write returned, if any did. */
const ERRNO = 124
/** A guest stores 1 here when its signal handler ran. */
const HANDLED = 128
const STDOUT = 1

const WRITE = imports.length
const overflowImports = imports.concat({ name: "fd_write", params: [0x7f, 0x7f, 0x7f, 0x7f] })
/** The generated module's own functions, numbered after its imports. */
const MAIN = overflowImports.length
const THREAD = MAIN + 1
const DISPATCH = MAIN + 2

const write = store(IOVEC, i32(BUFFER)).concat(
  store(IOVEC + 4, i32(1)),
  store(ERRNO, i32(STDOUT).concat(i32(IOVEC), i32(1), i32(WRITTEN), call(WRITE))),
  when(load(ERRNO), runOn),
  count(WRITES),
)
/** A dispatcher that takes the pending signal, then does `body`. */
const dispatch = (body: number[]) => claim.concat(DROP, body, i32(DispatchFlags.RAN))
/** `body` with `values` words kept on the stack across it, which makes each frame that much larger. */
const holding = (values: number, body: number[]) =>
  Array.from({ length: values }, () => load(BUFFER))
    .flat()
    .concat(body, Array.from({ length: values }, () => DROP).flat())

/** A write in every frame of `self`, under a `catch_all` that should catch nothing. */
const writeAndRecurse = (values: number, self: number[]) =>
  holding(values, write.concat(swallow(self), runOn))

/**
 * Large frames, so that a guest overflows after hundreds of writes and not thousands. Bun 1.4.4 can
 * crash when Workers that wrote thousands of times exit, whether or not their stack ran out.
 */
const FRAME_VALUES = [950, 1200] as const
const MORE_FRAME_VALUES = [400, 410, 420, 430, 450, 480, 530, 610, 740] as const
/** More bytes than any guest here writes. */
const OUTPUT_LIMIT = 1024 ** 2

export interface OverflowingGuest {
  readonly name: string
  readonly source: Uint8Array<ArrayBuffer>
  /** Sent once the guest blocks. */
  readonly send?: number
}

const guest = (name: string, input: Parameters<typeof guestModule>[0], send?: number) => ({
  name,
  source: guestModule({ ...input, imports: overflowImports }),
  ...(send === undefined ? {} : { send }),
})

function writingGuest(values: number): OverflowingGuest {
  return guest(`while it writes, with ${values} more words in each frame`, {
    initial: writeAndRecurse(values, call(MAIN)),
  })
}

export const overflowingGuests: readonly OverflowingGuest[] = [
  guest("in its own code", { initial: call(MAIN).concat(runOn) }),
  guest("under a catch_all in every frame", { initial: swallow(call(MAIN)).concat(runOn) }),
  guest("in a secondary thread", {
    initial: i32(0).concat(call(Import.SPAWN), DROP, wait32(PARKED)),
    secondary: i32(0).concat(i32(0), call(THREAD), runOn),
  }),
  guest(
    "in a signal handler",
    {
      initial: setSignal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE).concat(swallow(block), runOn),
      dispatch: dispatch(holding(95, call(DISPATCH).concat(DROP))),
    },
    Signal.SIGUSR1,
  ),
  guest("with a SIGSEGV handler", {
    // Every frame sets the handler again, so the frames are large: tens of thousands fit otherwise.
    initial: holding(
      FRAME_VALUES[0],
      setSignal(Signal.SIGSEGV, RuntimeSignalMode.HANDLE).concat(call(MAIN), runOn),
    ),
    dispatch: dispatch(store(HANDLED, i32(1))),
  }),
  ...FRAME_VALUES.map(writingGuest),
]

function handlerWritingGuest(values: number): OverflowingGuest {
  const name = `while its signal handler writes, with ${values} more words in each frame`
  const initial = setSignal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE).concat(swallow(block), runOn)
  const body = writeAndRecurse(values, call(DISPATCH).concat(DROP))
  return guest(name, { initial, dispatch: dispatch(body) }, Signal.SIGUSR1)
}

function threadWritingGuest(values: number): OverflowingGuest {
  return guest(`while a thread writes, with ${values} more words in each frame`, {
    initial: i32(0).concat(call(Import.SPAWN), DROP, wait32(PARKED)),
    secondary: writeAndRecurse(values, i32(0).concat(i32(0), call(THREAD))),
  })
}

/**
 * Guests whose stack ends elsewhere in a write. Only browsers run these: Bun never lets a guest
 * catch a stack error, and Firefox does when the runtime handled it first.
 */
export const moreOverflowingGuests = MORE_FRAME_VALUES.map(writingGuest).concat(
  FRAME_VALUES.map(handlerWritingGuest),
  FRAME_VALUES.map(threadWritingGuest),
)

/**
 * Run `guest`, then a program that only exits. `local` runs load the Worker sources directly, and
 * `preview1` replaces the guest Worker's.
 */
export async function runOverflowingGuest(guest: OverflowingGuest, local: boolean, preview1?: URL) {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(local, errors, undefined, preview1)
  try {
    const programs = [
      { path: OVERFLOWS, source: async () => guest.source },
      { path: SURVIVES, source: async () => guestModule({ imports: overflowImports }) },
    ]
    await installPrograms(runtime, [defineProgramPackage({ name: "overflows", programs })])
    // Nothing ever arrives on stdin: a read waits until something ends the guest.
    const command = runtime.spawn(OVERFLOWS, [], {
      stdin: new ReadableStream<Uint8Array>(),
      stdout: { limitBytes: OUTPUT_LIMIT },
    })
    if (guest.send !== undefined) {
      await until(() => images.memories.size === 1 && images.word(READY) === 1, "a blocking guest")
      await command.signal(guest.send)
    }
    const { exit, stdout, stderr } = await deadline(command.result, "the guest did not end")
    // Read before the second program adds its own memory.
    const outcome = {
      exit: { kind: exit?.kind, code: exit && "code" in exit ? exit.code : undefined },
      ranOn: images.word(RAN_ON) === 1,
      handled: images.word(HANDLED) === 1,
      // The stack can end after a write took effect and before the guest counted it.
      writesLost: stdout.bytes.length < images.word(WRITES),
      stderr: new TextDecoder().decode(stderr.bytes),
    }
    const next = await deadline(runtime.spawn(SURVIVES, []).result, "the next program did not end")
    return { ...outcome, next: next.exit?.kind, errors }
  } finally {
    restore()
    await runtime.dispose()
  }
}

/** What `runOverflowingGuest` returns for every guest. */
export const overflowOutcome = {
  exit: { kind: ProcessExitKind.SIGNALED, code: Signal.SIGSEGV },
  ranOn: false,
  handled: false,
  writesLost: false,
  stderr: "",
  next: ProcessExitKind.EXITED,
  errors: [] as string[],
}
