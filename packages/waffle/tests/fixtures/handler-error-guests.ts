import { DispatchFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { EVENTTYPE_FD_READ } from "../../core/wasi/constants.js"
import { SubscriptionFdReadwrite, SubscriptionRecord } from "../../core/wasi/poll-layout.js"
import { SignalMaskHow } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import {
  HANDLER_EXIT_CODE,
  HandlerEnding,
  HandlerWait,
  type HandlerErrorGuest,
} from "./handler-error-run.js"
import { compileWat } from "./preview1-runtime.js"

// Guests whose signal handler does not return. Each makes SIGUSR1 pending where no handler can run
// yet, then enters one wait, so the wait is what runs the handler.

const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
const Mem = {
  USR1_SET: 8,
  EMPTY_SET: 16,
  COUNT: 32,
  PIPE: 40,
  IOV: 48,
  BYTE: 56,
  WORD: 64,
  SIGINFO: 96,
  SUBS: 256,
  EVENTS: 512,
} as const

const at = (address: number) => `(i32.const ${address})`
const signal = (number: number, mode: number) =>
  `(call $signal (i32.const ${number}) (i32.const ${mode}))`
const raise = signal(Signal.SIGUSR1, RuntimeSignalMode.RAISE)
const pipeRead = `(i32.load ${at(Mem.PIPE)}) ${at(Mem.IOV)} (i32.const 1) ${at(Mem.COUNT)}`

const waits: Readonly<Record<HandlerWait, string>> = {
  [HandlerWait.MASKED]: `(call $ppoll ${at(Mem.SUBS)} ${at(Mem.EVENTS)} (i32.const 1) ${at(Mem.COUNT)} ${at(Mem.EMPTY_SET)})`,
  [HandlerWait.IMPORT]: `(call $fd_read ${pipeRead})`,
  [HandlerWait.UNSLEEPING]: `(call $sleep_read ${pipeRead})`,
  [HandlerWait.MEMORY]: `(memory.atomic.wait32 ${at(Mem.WORD)} (i32.const 0) (i64.const -1))`,
}

/** Leaves SIGUSR1 pending: blocked by the caller's mask, or deferred by libc's critical section. */
function pend(wait: HandlerWait): string {
  if (wait === HandlerWait.MASKED)
    return `(drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) ${at(Mem.USR1_SET)} (i32.const 0)))
      (drop ${raise})`
  return `(drop ${signal(0, RuntimeSignalMode.CRITICAL_ENTER)})
    (drop ${raise})
    (drop ${signal(0, RuntimeSignalMode.CRITICAL_EXIT)})`
}

const endings: Readonly<Record<HandlerEnding, string>> = {
  [HandlerEnding.TRAP]: "unreachable",
  [HandlerEnding.OVERFLOW]: "(drop (call $recurse (i32.const 0)))",
  [HandlerEnding.EXIT]: `(call $proc_exit (i32.const ${HANDLER_EXIT_CODE}))`,
}

function guest(wait: HandlerWait, ending: HandlerEnding): string {
  return `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "sleep_read" (func $sleep_read (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "ppoll" (func $ppoll (param i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
    (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
    (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
    (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
    (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
    (import "env" "memory" (memory 2 512 shared))
    (func $recurse (param $depth i32) (result i32)
      (i32.add (call $recurse (i32.add (local.get $depth) (i32.const 1))) (i32.const 1)))
    (func (export "__waffle_signal_dispatch") (result i32)
      (if (i32.ne (call $claim_signal ${at(Mem.SIGINFO)}) (i32.const ${Signal.SIGUSR1}))
        (then (return (i32.const ${DispatchFlags.NONE}))))
      ${endings[ending]}
      (i32.const ${DispatchFlags.RAN}))
    (func (export "wasi_thread_start") (param i32 i32))
    (func (export "_start")
      (i64.store ${at(Mem.USR1_SET)} (i64.const ${USR1_BIT}))
      (i32.store ${at(Mem.IOV)} ${at(Mem.BYTE)})
      (i32.store ${at(Mem.IOV + 4)} (i32.const 1))
      (drop ${signal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)})
      (drop (call $pipe ${at(Mem.PIPE)}))
      (i32.store8 ${at(Mem.SUBS + SubscriptionRecord.Type)} (i32.const ${EVENTTYPE_FD_READ}))
      (i32.store ${at(Mem.SUBS + SubscriptionFdReadwrite.Fd)} (i32.load ${at(Mem.PIPE)}))
      ${pend(wait)}
      (drop ${waits[wait]})))`
}

export function buildHandlerErrorGuests(): Promise<HandlerErrorGuest[]> {
  const pairs = Object.values(HandlerWait).flatMap((wait) =>
    Object.values(HandlerEnding).map((ending) => ({ wait, ending })),
  )
  return Promise.all(
    pairs.map(async ({ wait, ending }) => {
      const bytes = await compileWat(`handler-${ending}-${wait}.wat`, guest(wait, ending))
      return { wait, ending, bytes }
    }),
  )
}
