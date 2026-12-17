import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import type { Runtime } from "../../runtime.js"
import { Signal } from "../../proc/types.js"

// Runs the `runtime_proc.ppoll` guests (masked-poll-guests.ts) on a runtime, in Bun or a browser
// page, and plays the host's part: a signal, then input, once a guest prints that it waits.

/** What a guest prints right before the wait the host acts on. */
export const WAITING_LINE = "W\n"

export const MaskedPollGuest = {
  /** The host's SIGUSR1 lands while SIGUSR1 is blocked; an unblocking mask ends the wait. */
  UNBLOCK: "unblock",
  /** A pending SIGUSR1 under a blocking mask, then under an unblocking one. */
  PENDING: "pending",
  /** The host's SIGUSR1 lands while only the temporary mask blocks it. */
  BLOCK_DURING_WAIT: "block-during-wait",
  NULL_MASK: "null-mask",
  ERRORS: "errors",
  /** The unblocking case on a secondary thread, sent with `thread_kill`. */
  THREAD: "thread",
  /** The same wait, for a signal sent to the process that every other mask blocks. */
  THREAD_PROCESS: "thread-process",
} as const
export type MaskedPollGuest = (typeof MaskedPollGuest)[keyof typeof MaskedPollGuest]

const maskedPollPath = (guest: MaskedPollGuest) => `/bin/masked-poll-${guest}`

export interface MaskedPollBinary {
  readonly guest: MaskedPollGuest
  readonly bytes: Uint8Array<ArrayBuffer>
  /** What each check tests, by the exit code that reports it failed (one-based). */
  readonly checks: readonly string[]
}

export async function installMaskedPollGuests(
  runtime: Runtime,
  binaries: readonly MaskedPollBinary[],
): Promise<void> {
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "masked-poll",
      programs: binaries.map(({ guest, bytes }) => ({
        path: maskedPollPath(guest),
        source: async () => bytes,
      })),
    }),
  ])
}

/** How the host takes part in a guest's run. */
const HostAction = {
  NONE: "none",
  SIGNAL: "signal",
  SIGNAL_THEN_INPUT: "signal-then-input",
} as const
type HostAction = (typeof HostAction)[keyof typeof HostAction]

const hostActions: Readonly<Record<MaskedPollGuest, HostAction>> = {
  [MaskedPollGuest.UNBLOCK]: HostAction.SIGNAL,
  [MaskedPollGuest.PENDING]: HostAction.NONE,
  [MaskedPollGuest.BLOCK_DURING_WAIT]: HostAction.SIGNAL_THEN_INPUT,
  [MaskedPollGuest.NULL_MASK]: HostAction.NONE,
  [MaskedPollGuest.ERRORS]: HostAction.NONE,
  [MaskedPollGuest.THREAD]: HostAction.NONE,
  [MaskedPollGuest.THREAD_PROCESS]: HostAction.NONE,
}

/** A guest's outcome: `failed` names the check that failed, if one did. */
export interface MaskedPollOutcome {
  readonly guest: MaskedPollGuest
  readonly exit: unknown
  readonly failed?: string
}

/** Hang cap for one guest; outcomes, never durations, decide the result. */
const HANG_CAP_MS = 30_000
/** Lets the guest enter its wait after it printed, so the signal usually lands inside it. */
const SETTLE_MS = 50
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Run one guest on `runtime`, sending what its case needs once it prints that it waits. */
export async function runMaskedPollGuest(
  runtime: Runtime,
  binary: MaskedPollBinary,
): Promise<MaskedPollOutcome> {
  const decoder = new TextDecoder()
  let output = ""
  let announced: () => void = () => {}
  const waiting = new Promise<void>((resolve) => (announced = resolve))
  const action = hostActions[binary.guest]
  // The runtime cancels the guest's stdin when the guest exits.
  let input: ReadableStreamDefaultController<Uint8Array> | undefined
  const stdin =
    action === HostAction.SIGNAL_THEN_INPUT
      ? new ReadableStream<Uint8Array>({ start: (controller) => (input = controller) })
      : undefined
  const handle = runtime.spawn(maskedPollPath(binary.guest), [], {
    ...(stdin ? { stdin } : {}),
    deadlineMs: HANG_CAP_MS,
    stdout: {
      onChunk: (chunk) => {
        output += decoder.decode(chunk)
        if (output.includes(WAITING_LINE)) announced()
      },
    },
  })
  if (action !== HostAction.NONE) {
    await Promise.race([waiting, handle.result])
    await sleep(SETTLE_MS)
    await handle.signal(Signal.SIGUSR1).catch(() => {})
  }
  if (action === HostAction.SIGNAL_THEN_INPUT) {
    await sleep(SETTLE_MS)
    input!.enqueue(new TextEncoder().encode("x"))
  }
  const { exit } = await handle.result
  const code = exit && "code" in exit ? exit.code : undefined
  const failed =
    exit?.kind === "exited" && typeof code === "number" && code > 0
      ? (binary.checks[code - 1] ?? `exit ${code}`)
      : undefined
  return { guest: binary.guest, exit, ...(failed ? { failed } : {}) }
}
