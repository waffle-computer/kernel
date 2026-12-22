import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { ProcessExitKind, Signal } from "../../proc/types.js"
import type { Runtime } from "../../runtime.js"

// Runs the handler-error guests (handler-error-guests.ts) on a runtime, in Bun or a browser page.

/** The import whose wait runs the handler. */
export const HandlerWait = {
  /** `ppoll` under a temporary mask that lets the signal in. */
  MASKED: "masked",
  /** A blocking `fd_read` on an empty pipe. */
  IMPORT: "import",
  /** The same through `sleep_read`, in a threaded program, which never sleeps. */
  UNSLEEPING: "unsleeping",
  /** `memory.atomic.wait32`. */
  MEMORY: "memory",
} as const
export type HandlerWait = (typeof HandlerWait)[keyof typeof HandlerWait]

/** How the handler ends. */
export const HandlerEnding = {
  TRAP: "trap",
  OVERFLOW: "overflow",
  EXIT: "exit",
} as const
export type HandlerEnding = (typeof HandlerEnding)[keyof typeof HandlerEnding]

/** What a guest's handler passes to `proc_exit`. */
export const HANDLER_EXIT_CODE = 77

export interface HandlerErrorGuest {
  readonly wait: HandlerWait
  readonly ending: HandlerEnding
  readonly bytes: Uint8Array<ArrayBuffer>
}

export interface HandlerErrorOutcome {
  readonly wait: HandlerWait
  readonly ending: HandlerEnding
  readonly kind: string | undefined
  readonly code: unknown
  readonly diagnosed: boolean
}

const guestPath = ({ wait, ending }: HandlerErrorGuest) => `/bin/handler-${ending}-${wait}`
/** Hang cap for one guest; outcomes, never durations, decide the result. */
const HANG_CAP_MS = 30_000

const EXITS = {
  [HandlerEnding.TRAP]: { kind: ProcessExitKind.EXITED, code: 1, diagnosed: true },
  [HandlerEnding.OVERFLOW]: {
    kind: ProcessExitKind.SIGNALED,
    code: Signal.SIGSEGV,
    diagnosed: false,
  },
  [HandlerEnding.EXIT]: {
    kind: ProcessExitKind.EXITED,
    code: HANDLER_EXIT_CODE,
    diagnosed: false,
  },
} as const

/** What a guest must give. A fault in the handler ends the program as one in `_start` does. */
export function expectedOutcome({
  wait,
  ending,
}: Pick<HandlerErrorGuest, "wait" | "ending">): HandlerErrorOutcome {
  return { wait, ending, ...EXITS[ending] }
}

async function runGuest(runtime: Runtime, guest: HandlerErrorGuest): Promise<HandlerErrorOutcome> {
  const decoder = new TextDecoder()
  let errors = ""
  const handle = runtime.spawn(guestPath(guest), [], {
    deadlineMs: HANG_CAP_MS,
    stderr: {
      onChunk: (chunk) => {
        errors += decoder.decode(chunk)
      },
    },
  })
  const { exit } = await handle.result
  return {
    wait: guest.wait,
    ending: guest.ending,
    kind: exit?.kind,
    code: exit && "code" in exit ? exit.code : undefined,
    diagnosed: errors.length > 0,
  }
}

export async function runHandlerErrorGuests(
  runtime: Runtime,
  guests: readonly HandlerErrorGuest[],
): Promise<HandlerErrorOutcome[]> {
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "handler-errors",
      programs: guests.map((guest) => ({
        path: guestPath(guest),
        source: async () => guest.bytes,
      })),
    }),
  ])
  const outcomes: HandlerErrorOutcome[] = []
  for (const guest of guests) outcomes.push(await runGuest(runtime, guest))
  return outcomes
}
