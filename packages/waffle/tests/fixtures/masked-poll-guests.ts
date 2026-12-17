import { EFAULT, EINTR, EINVAL } from "../../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import {
  CLOCK_MONOTONIC,
  EVENTTYPE_CLOCK,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
} from "../../core/wasi/constants.js"
import {
  EventRecord,
  SubscriptionClock,
  SubscriptionFdReadwrite,
  SubscriptionRecord,
} from "../../core/wasi/poll-layout.js"
import { SignalMaskHow } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { compileWat } from "./preview1-runtime.js"
import { MaskedPollGuest, WAITING_LINE, type MaskedPollBinary } from "./masked-poll-run.js"

// Guests for `runtime_proc.ppoll`, the masked `poll_oneoff`. Each checks its own outcomes and exits
// with the number of the first check that failed, or 0. A `__waffle_signal_dispatch` export stands
// in for libc's: it claims SIGUSR1, counts the run and records the mask the handler ran under.

const PAGE_BYTES = 65_536
const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
/** Long enough that a wait which should end on a signal clearly did not end on its clock. */
const FALLBACK_TIMEOUT_NS = 10_000_000_000n
const SHORT_TIMEOUT_NS = 10_000_000n
const STDIN_FD = 0
const STDOUT_FD = 1

/** Guest memory. Each guest keeps its state in the first page. */
const Mem = {
  HANDLER_RUNS: 0,
  HANDLER_MASK: 8,
  USR1_SET: 16,
  EMPTY_SET: 24,
  MASK_OUT: 32,
  PENDING_OUT: 40,
  NEVENTS: 48,
  NEVENTS_AGAIN: 52,
  IOV: 56,
  WRITTEN: 64,
  PIPE: 72,
  SIGINFO: 96,
  WAITING: 128,
  BYTE: 136,
  READY: 1100,
  DONE: 1104,
  THREAD_RC: 1108,
  SUBS: 256,
  EVENTS: 512,
  EVENTS_AGAIN: 768,
} as const

/** The pipe's read and write ends, as `runtime_proc.pipe` stores them. */
const readEnd = `(i32.load (i32.const ${Mem.PIPE}))`
const writeEnd = `(i32.load (i32.const ${Mem.PIPE + 4}))`

/** Numbers each check in order; a failing check exits with its number. */
class Checks {
  readonly labels: string[] = []
  that(condition: string, label: string): string {
    this.labels.push(label)
    return `(if (i32.eqz ${condition}) (then (call $proc_exit (i32.const ${this.labels.length}))))`
  }
  returns(call: string, expected: number, label: string): string {
    return this.that(`(i32.eq ${call} (i32.const ${expected}))`, label)
  }
}

const usr1In = (address: number) =>
  `(i64.ne (i64.and (i64.load (i32.const ${address})) (i64.const ${USR1_BIT})) (i64.const 0))`
const usr1NotIn = (address: number) => `(i32.eqz ${usr1In(address)})`
const handlerRuns = `(i32.load (i32.const ${Mem.HANDLER_RUNS}))`
const readMask = `(drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) (i32.const ${Mem.MASK_OUT})))`
const readPending = `(drop (call $signal_pending (i32.const ${Mem.PENDING_OUT})))`

function fdSubscription(at: number, userdata: number, type: number, fd: string): string {
  return `(i64.store (i32.const ${at}) (i64.const ${userdata}))
    (i32.store8 (i32.const ${at + SubscriptionRecord.Type}) (i32.const ${type}))
    (i32.store (i32.const ${at + SubscriptionFdReadwrite.Fd}) ${fd})`
}

function clockSubscription(at: number, userdata: number, timeoutNs: bigint): string {
  return `(i64.store (i32.const ${at}) (i64.const ${userdata}))
    (i32.store8 (i32.const ${at + SubscriptionRecord.Type}) (i32.const ${EVENTTYPE_CLOCK}))
    (i32.store (i32.const ${at + SubscriptionClock.Id}) (i32.const ${CLOCK_MONOTONIC}))
    (i64.store (i32.const ${at + SubscriptionClock.Timeout}) (i64.const ${timeoutNs}))
    (i32.store16 (i32.const ${at + SubscriptionClock.Flags}) (i32.const 0))`
}

const ppoll = (count: number, mask: number | string, events: number = Mem.EVENTS) =>
  `(call $ppoll (i32.const ${Mem.SUBS}) (i32.const ${events}) (i32.const ${count}) (i32.const ${Mem.NEVENTS}) ${typeof mask === "number" ? `(i32.const ${mask})` : mask})`

const SIGNAL_IMPORTS = `
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "ppoll" (func $ppoll (param i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal_pending" (func $signal_pending (param i32) (result i32)))
  (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))`

/** Shared helpers: printing, the SIGUSR1 sets and the stand-in for libc's dispatcher. */
const SIGNAL_HELPERS = `
  (func $write (param $fd i32) (param $at i32) (param $length i32) (result i32)
    (i32.store (i32.const ${Mem.IOV}) (local.get $at))
    (i32.store (i32.const ${Mem.IOV + 4}) (local.get $length))
    (call $fd_write (local.get $fd) (i32.const ${Mem.IOV}) (i32.const 1) (i32.const ${Mem.WRITTEN})))
  (func $sets
    (i64.store (i32.const ${Mem.USR1_SET}) (i64.const ${USR1_BIT}))
    (i64.store (i32.const ${Mem.EMPTY_SET}) (i64.const 0)))
  (func (export "__waffle_signal_dispatch") (result i32)
    (if (i32.ne (call $claim_signal (i32.const ${Mem.SIGINFO})) (i32.const ${Signal.SIGUSR1}))
      (then (return (i32.const ${DispatchFlags.NONE}))))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) (i32.const ${Mem.HANDLER_MASK})))
    (i32.store (i32.const ${Mem.HANDLER_RUNS}) (i32.add ${handlerRuns} (i32.const 1)))
    (i32.const ${DispatchFlags.RAN}))`

const announceWait = `(drop (call $write (i32.const ${STDOUT_FD}) (i32.const ${Mem.WAITING}) (i32.const ${WAITING_LINE.length})))`

interface ProgramParts {
  readonly imports?: string
  readonly locals?: string
  readonly functions?: string
}

function program(memory: string, body: string, parts: ProgramParts = {}): string {
  return `(module
    ${SIGNAL_IMPORTS}
    ${parts.imports ?? ""}
    ${memory}
    (data (i32.const ${Mem.WAITING}) "W\\0a")
    (data (i32.const ${Mem.BYTE}) "x")
    ${SIGNAL_HELPERS}
    ${parts.functions ?? ""}
    (func (export "_start") ${parts.locals ?? ""}
      (call $sets)
      ${body}
      (call $proc_exit (i32.const 0))))`
}

const MAIN_MEMORY = `(memory (export "memory") 1)`

function unblock(checks: Checks): string {
  return program(
    MAIN_MEMORY,
    `${checks.returns(`(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE}))`, 0, "install the handler")}
    ${checks.returns(`(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${Mem.USR1_SET}) (i32.const 0))`, 0, "block SIGUSR1")}
    ${checks.returns(`(call $pipe (i32.const ${Mem.PIPE}))`, 0, "make a pipe nothing writes")}
    ${fdSubscription(Mem.SUBS, 7, EVENTTYPE_FD_READ, readEnd)}
    ${announceWait}
    ${checks.returns(ppoll(1, Mem.EMPTY_SET), -EINTR, "the unblocking mask ends the wait with EINTR")}
    ${checks.that(`(i32.eq ${handlerRuns} (i32.const 1))`, "the handler ran once")}
    ${checks.that(usr1NotIn(Mem.HANDLER_MASK), "the handler ran under the temporary mask")}
    ${readMask}
    ${checks.that(usr1In(Mem.MASK_OUT), "the call restored the blocking mask")}
    ${readPending}
    ${checks.that(usr1NotIn(Mem.PENDING_OUT), "nothing stays pending")}`,
  )
}

function pending(checks: Checks): string {
  return program(
    MAIN_MEMORY,
    `${checks.returns(`(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE}))`, 0, "install the handler")}
    ${checks.returns(`(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${Mem.USR1_SET}) (i32.const 0))`, 0, "block SIGUSR1")}
    ${checks.returns(`(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.RAISE}))`, 0, "raise the blocked SIGUSR1")}
    ${checks.returns(`(call $pipe (i32.const ${Mem.PIPE}))`, 0, "make a pipe nothing writes")}
    ${clockSubscription(Mem.SUBS, 9, SHORT_TIMEOUT_NS)}
    ${checks.returns(ppoll(1, Mem.USR1_SET), 0, "a blocking mask lets the wait time out")}
    ${checks.that(`(i32.eq (i32.load (i32.const ${Mem.NEVENTS})) (i32.const 1))`, "one event")}
    ${checks.that(`(i64.eq (i64.load (i32.const ${Mem.EVENTS})) (i64.const 9))`, "the clock's event")}
    ${checks.that(`(i32.eq (i32.load8_u (i32.const ${Mem.EVENTS + EventRecord.Type})) (i32.const ${EVENTTYPE_CLOCK}))`, "a clock event")}
    ${checks.that(`(i32.eqz ${handlerRuns})`, "the blocked signal ran no handler")}
    ${readPending}
    ${checks.that(usr1In(Mem.PENDING_OUT), "the signal stays pending")}
    ${fdSubscription(Mem.SUBS, 12, EVENTTYPE_FD_WRITE, writeEnd)}
    ${checks.returns(ppoll(1, Mem.EMPTY_SET), 0, "a ready descriptor wins over the signal the mask lets in")}
    ${checks.that(`(i64.eq (i64.load (i32.const ${Mem.EVENTS})) (i64.const 12))`, "the pipe's event")}
    ${checks.that(`(i32.eqz ${handlerRuns})`, "no handler ran beside the ready descriptor")}
    ${readPending}
    ${checks.that(usr1In(Mem.PENDING_OUT), "the signal is still pending after the ready descriptor")}
    ${fdSubscription(Mem.SUBS, 10, EVENTTYPE_FD_READ, readEnd)}
    ${clockSubscription(Mem.SUBS + SubscriptionRecord.Bytes, 11, FALLBACK_TIMEOUT_NS)}
    ${checks.returns(ppoll(2, Mem.EMPTY_SET), -EINTR, "an unblocking mask delivers the signal that came before the wait")}
    ${checks.that(`(i32.eq ${handlerRuns} (i32.const 1))`, "the handler ran once")}
    ${checks.that(usr1NotIn(Mem.HANDLER_MASK), "the handler ran under the temporary mask")}
    ${readMask}
    ${checks.that(usr1In(Mem.MASK_OUT), "the call restored the blocking mask")}
    ${readPending}
    ${checks.that(usr1NotIn(Mem.PENDING_OUT), "nothing stays pending")}`,
  )
}

function blockDuringWait(checks: Checks): string {
  return program(
    MAIN_MEMORY,
    `${checks.returns(`(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE}))`, 0, "install the handler")}
    ${fdSubscription(Mem.SUBS, 5, EVENTTYPE_FD_READ, `(i32.const ${STDIN_FD})`)}
    ${announceWait}
    ${checks.returns(ppoll(1, Mem.USR1_SET), 0, "the signal the temporary mask blocks leaves the wait running")}
    ${checks.that(`(i32.eq (i32.load (i32.const ${Mem.NEVENTS})) (i32.const 1))`, "one event")}
    ${checks.that(`(i64.eq (i64.load (i32.const ${Mem.EVENTS})) (i64.const 5))`, "the stdin event")}
    ${checks.that(`(i32.eq ${handlerRuns} (i32.const 1))`, "restoring the mask ran the handler before the call returned")}
    ${checks.that(usr1NotIn(Mem.HANDLER_MASK), "the handler ran under the restored mask")}
    ${readMask}
    ${checks.that(usr1NotIn(Mem.MASK_OUT), "the call restored the empty mask")}`,
  )
}

function nullMask(checks: Checks): string {
  const subscriptions = [
    fdSubscription(Mem.SUBS, 1, EVENTTYPE_FD_READ, readEnd),
    fdSubscription(Mem.SUBS + SubscriptionRecord.Bytes, 2, EVENTTYPE_FD_WRITE, writeEnd),
    fdSubscription(Mem.SUBS + 2 * SubscriptionRecord.Bytes, 3, EVENTTYPE_FD_STATE, readEnd),
    clockSubscription(Mem.SUBS + 3 * SubscriptionRecord.Bytes, 4, 0n),
  ].join("\n")
  const count = 4
  /** The zero clock and the pipe holding a byte answer at once. */
  const READY_AT_LEAST = 2
  const recordBytes = `(i32.mul (i32.load (i32.const ${Mem.NEVENTS})) (i32.const ${EventRecord.Bytes}))`
  const compare = `(block $same (loop $next
      (br_if $same (i32.ge_u (local.get $i) ${recordBytes}))
      ${checks.that(
        `(i32.eq (i32.load8_u (i32.add (i32.const ${Mem.EVENTS}) (local.get $i)))
          (i32.load8_u (i32.add (i32.const ${Mem.EVENTS_AGAIN}) (local.get $i))))`,
        "the same event records",
      )}
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))`
  return program(
    MAIN_MEMORY,
    `${checks.returns(`(call $pipe (i32.const ${Mem.PIPE}))`, 0, "make a pipe")}
    ${checks.returns(`(call $write ${writeEnd} (i32.const ${Mem.BYTE}) (i32.const 1))`, 0, "write one byte")}
    ${subscriptions}
    ${checks.returns(`(call $poll_oneoff (i32.const ${Mem.SUBS}) (i32.const ${Mem.EVENTS_AGAIN}) (i32.const ${count}) (i32.const ${Mem.NEVENTS_AGAIN}))`, 0, "poll_oneoff succeeds")}
    ${checks.returns(ppoll(count, 0), 0, "a NULL mask succeeds")}
    ${checks.that(`(i32.eq (i32.load (i32.const ${Mem.NEVENTS})) (i32.load (i32.const ${Mem.NEVENTS_AGAIN})))`, "the same event count")}
    ${checks.that(`(i32.ge_u (i32.load (i32.const ${Mem.NEVENTS})) (i32.const ${READY_AT_LEAST}))`, "the clock and the readable pipe are ready")}
    ${compare}`,
    { locals: "(local $i i32)" },
  )
}

function errors(checks: Checks): string {
  const lastWord = PAGE_BYTES - 4
  const lastEvent = PAGE_BYTES - EventRecord.Bytes + 8
  return program(
    MAIN_MEMORY,
    `${checks.returns(`(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${Mem.USR1_SET}) (i32.const 0))`, 0, "block SIGUSR1")}
    ${clockSubscription(Mem.SUBS, 1, 0n)}
    ${checks.returns(ppoll(0, Mem.EMPTY_SET), -EINVAL, "no subscriptions is EINVAL")}
    ${checks.returns(ppoll(1, lastWord), -EFAULT, "a mask past the end of memory is EFAULT")}
    ${checks.returns(ppoll(1, Mem.EMPTY_SET, lastEvent), -EFAULT, "events past the end of memory are EFAULT")}
    ${readMask}
    ${checks.that(usr1In(Mem.MASK_OUT), "a refused call leaves the mask alone")}
    ${checks.returns(ppoll(1, Mem.EMPTY_SET), 0, "the same records and mask in range succeed")}`,
  )
}

const sendToThread = (checks: Checks) => ({
  setup: "",
  send: checks.returns(
    `(call $thread_kill (local.get $tid) (i32.const ${Signal.SIGUSR1}))`,
    0,
    "send the thread SIGUSR1",
  ),
})

/** Main blocks SIGUSR1 too, so only the thread's temporary mask ever lets it in. */
const sendToProcess = (checks: Checks) => ({
  setup: checks.returns(
    `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${Mem.USR1_SET}) (i32.const 0))`,
    0,
    "block SIGUSR1 in main",
  ),
  send: checks.returns(
    `(call $kill (call $getpid) (i32.const ${Signal.SIGUSR1}))`,
    0,
    "send the process SIGUSR1",
  ),
})

/**
 * Main spawns one thread and sends SIGUSR1 as `sender` says. The thread blocks SIGUSR1 in its
 * own mask, then waits under an unblocking mask. Main checks what the thread recorded.
 */
function thread(checks: Checks, sender = sendToThread): string {
  const { setup, send } = sender(checks)
  const awaitWord = (address: number) => `(block $set (loop $again
      (br_if $set (i32.atomic.load (i32.const ${address})))
      (drop (memory.atomic.wait32 (i32.const ${address}) (i32.const 0) (i64.const -1)))
      (br $again)))`
  const setWord = (address: number) => `(i32.atomic.store (i32.const ${address}) (i32.const 1))
      (drop (memory.atomic.notify (i32.const ${address}) (i32.const 1)))`
  const threadStart = `
    (func (export "wasi_thread_start") (param $tid i32) (param $arg i32)
      (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${Mem.USR1_SET}) (i32.const 0)))
      ${fdSubscription(Mem.SUBS, 7, EVENTTYPE_FD_READ, readEnd)}
      ${setWord(Mem.READY)}
      (i32.store (i32.const ${Mem.THREAD_RC}) ${ppoll(1, Mem.EMPTY_SET)})
      ${readMask}
      ${setWord(Mem.DONE)})`
  return program(
    `(import "env" "memory" (memory 2 512 shared))`,
    `${checks.returns(`(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE}))`, 0, "install the handler")}
      ${setup}
      ${checks.returns(`(call $pipe (i32.const ${Mem.PIPE}))`, 0, "make a pipe nothing writes")}
      (local.set $tid (call $thread_spawn (i32.const 0)))
      ${checks.that(`(i32.gt_s (local.get $tid) (i32.const 0))`, "spawn the thread")}
      ${awaitWord(Mem.READY)}
      ${send}
      ${awaitWord(Mem.DONE)}
      ${checks.that(`(i32.eq (i32.load (i32.const ${Mem.THREAD_RC})) (i32.const ${-EINTR}))`, "the thread's wait ends with EINTR")}
      ${checks.that(`(i32.eq ${handlerRuns} (i32.const 1))`, "the handler ran once")}
      ${checks.that(usr1NotIn(Mem.HANDLER_MASK), "the handler ran under the thread's temporary mask")}
      ${checks.that(usr1In(Mem.MASK_OUT), "the thread's blocking mask was restored")}`,
    {
      imports: `(import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
        (import "runtime_proc" "thread_kill" (func $thread_kill (param i32 i32) (result i32)))
        (import "runtime_proc" "getpid" (func $getpid (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))`,
      locals: "(local $tid i32)",
      functions: threadStart,
    },
  )
}

const builders: Readonly<Record<MaskedPollGuest, (checks: Checks) => string>> = {
  [MaskedPollGuest.UNBLOCK]: unblock,
  [MaskedPollGuest.PENDING]: pending,
  [MaskedPollGuest.BLOCK_DURING_WAIT]: blockDuringWait,
  [MaskedPollGuest.NULL_MASK]: nullMask,
  [MaskedPollGuest.ERRORS]: errors,
  [MaskedPollGuest.THREAD]: thread,
  [MaskedPollGuest.THREAD_PROCESS]: (checks) => thread(checks, sendToProcess),
}

export async function buildMaskedPollGuests(): Promise<MaskedPollBinary[]> {
  const guests = Object.values(MaskedPollGuest)
  return Promise.all(
    guests.map(async (guest) => {
      const checks = new Checks()
      const bytes = await compileWat(`masked-poll-${guest}.wat`, builders[guest](checks))
      return { guest, bytes, checks: checks.labels }
    }),
  )
}
