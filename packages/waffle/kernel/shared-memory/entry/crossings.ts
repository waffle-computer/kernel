/** What each import of a program is for its shared mappings: whether others can see that it was called, and where it writes. */
import { type Guest, MOST_PIECES } from "../../abi/guest.ts"
import type { GuestImport } from "../../abi/imports.ts"
import { Kind, type Part, type Shape, SHAPES } from "../../lane/shapes.ts"

/** Bytes that a call may write. */
export interface Range {
  readonly from: number
  readonly bytes: number
}
/** What a call may write, from its i32 arguments. A pointer to nowhere is the call's own business. */
type Writes = (args: readonly number[], guest: Guest) => readonly Range[]
export interface Crossing {
  /** One letter for each argument, `i` or `I`. */
  readonly signature: string
  readonly hasResult: boolean
  /** Nobody else can tell when it was called, so nothing has to be exchanged for it. */
  readonly isQuiet: boolean
  /** Undefined: that is not known, so it may be anywhere. */
  readonly writes: Writes | undefined
}

export const MMAP_SHARED = "runtime_fs.mmap_shared"
export const ATOMIC = "runtime_proc.__waffle_atomic"
const NO_WRITES: Writes = () => []
const POINTER_BYTES = 4
/** Pointer and length, as in `iovec`. */
const LIST_AT = 1

/**
 * Around every other call mapped bytes are exchanged: what this program has stored goes out first, and what others have stored comes in
 * after it. Nobody else can tell when one of these was called, so nobody can expect that of them.
 */
const QUIET: ReadonlySet<string> = new Set([
  "wasi_snapshot_preview1.clock_time_get",
  "wasi_snapshot_preview1.clock_res_get",
  "wasi_snapshot_preview1.random_get",
  "runtime_proc.getpid",
  "runtime_proc.process_id",
  "runtime_proc.thread_id",
])
const NO_RESULT: ReadonlySet<string> = new Set(["wasi_snapshot_preview1.proc_exit"])
/** Their shapes leave out what they write through pointers inside of what they are given. */
const DEEP: ReadonlySet<string> = new Set([
  "runtime_proc.exec",
  "runtime_proc.spawn",
  "runtime_proc.poll",
])
const LISTS: ReadonlySet<string> = new Set([
  "wasi_snapshot_preview1.fd_read",
  "wasi_snapshot_preview1.fd_pread",
])

const fixed =
  (at: number, bytes: number): Writes =>
  (args) => [{ from: args[at]!, bytes }]
const counted =
  (at: number, count: number, bytes = 1): Writes =>
  (args) => [{ from: args[at]!, bytes: args[count]! * bytes }]
const together =
  (all: readonly Writes[]): Writes =>
  (args, guest) =>
    all.flatMap((each) => each(args, guest))

type Added = readonly [signature: string, writes?: Writes]
const WASI: Readonly<Record<string, Added>> = {
  args_get: ["ii"],
  args_sizes_get: ["ii", (args) => args.map((from) => ({ from, bytes: POINTER_BYTES }))],
  environ_get: ["ii"],
  environ_sizes_get: ["ii", (args) => args.map((from) => ({ from, bytes: POINTER_BYTES }))],
  clock_time_get: ["iIi", fixed(1, 8)],
  fd_fdstat_set_rights: ["iII", NO_WRITES],
  proc_raise: ["i", NO_WRITES],
  random_get: ["ii", counted(0, 1)],
  sock_accept: ["iii", fixed(2, POINTER_BYTES)],
  sock_recv: ["iiiiii"],
  sock_send: ["iiiii", fixed(4, POINTER_BYTES)],
  sock_shutdown: ["ii", NO_WRITES],
}
const FS: Readonly<Record<string, Added>> = {
  path_open_cooperative: ["iiiiiIIiIi", fixed(6, POINTER_BYTES)],
  fd_reopen_alias: ["iiiIi"],
  path_permissions_get: ["iiiii"],
  path_realpath: ["iiiiii"],
  path_probe: ["iiiii"],
  watch_open: ["iii"],
  watch_ready: [""],
  watch_read: ["iiii"],
  watch_next: ["iiii"],
  watch_close: ["i", NO_WRITES],
  mmap_shared: ["iiIiiiiiiii", fixed(9, 20)],
  sem_attach: ["ii"],
  sem_detach: ["i"],
  sem_wait: ["iiI"],
  sem_post: ["i"],
  sem_getvalue: ["ii"],
}
/** Those of a fork are not here: whoever stops and starts its programs exchanges for them. */
const PROC: Readonly<Record<string, Added>> = {
  thread_exit: ["", NO_WRITES],
  sleep_read: ["iiii"],
  sleep_ppoll: ["iiiii"],
  spawn_error: ["iii"],
  fill_stdio: ["i"],
  fd_kind: ["i", NO_WRITES],
  fd_reopen: ["iiiIi"],
  read: ["iii", counted(1, 2)],
  write: ["iii", NO_WRITES],
  sigqueue: ["iii", NO_WRITES],
  default_signal: ["i", NO_WRITES],
  timer_create: ["iiiiii"],
  timer_settime: ["iiii"],
  timer_gettime: ["ii"],
  timer_getoverrun: ["i", NO_WRITES],
  timer_delete: ["i", NO_WRITES],
}
const SHM: Readonly<Record<string, Added>> = {
  group_grow: ["i"],
  shm_create: ["iii"],
  shm_attach: ["ii"],
  shm_detach: ["i"],
  shm_pin: ["ii"],
  shm_route: ["ii"],
  shm_route_group: ["i"],
  shm_accept: ["ii"],
  shm_unpin: ["i"],
  shm_publish: ["iiiii"],
  shm_publication_open: ["iii"],
  shm_withdraw: ["i"],
  futex_wait32: ["iiI"],
  futex_wait64: ["iII"],
  futex_wake: ["ii"],
  futex_watch: ["iii"],
  futex_unwatch: ["i"],
  parallelism: [""],
}
const AUDIO: Readonly<Record<string, Added>> = {
  open: ["ii"],
  write: ["iii"],
  read: ["iii"],
  wait: ["iiIi"],
  status: ["ii"],
  control: ["iii"],
  close: ["i"],
}
const MEDIA: Readonly<Record<string, Added>> = {
  open: ["ii"],
  append: ["iii"],
  completions: ["iiiIi"],
  arena_write: ["iiii"],
  arena_read: ["iiii"],
  close: ["i"],
}
/** The lane's shapes copy nothing for these, because no program behind a lane has the graphics card. */
const GPU: Readonly<Record<string, Added>> = {
  open: ["ii", fixed(1, POINTER_BYTES)],
  append: ["iii", NO_WRITES],
  completions: ["iiiIi", together([counted(1, 2), fixed(3, POINTER_BYTES)])],
  payload: ["iiii", counted(2, 3)],
  close: ["i", NO_WRITES],
}
const THREADS: Readonly<Record<string, Added>> = { "thread-spawn": ["i", NO_WRITES] }

function added(key: string, [signature, writes]: Added): Crossing {
  return { signature, hasResult: !NO_RESULT.has(key), isQuiet: QUIET.has(key), writes }
}
const ADDED: ReadonlyMap<string, Crossing> = new Map(
  Object.entries({
    wasi_snapshot_preview1: WASI,
    runtime_fs: FS,
    runtime_proc: PROC,
    runtime_shm: SHM,
    runtime_audio: AUDIO,
    runtime_media: MEDIA,
    runtime_gpu: GPU,
    wasi: THREADS,
  }).flatMap(([module, calls]) =>
    Object.entries(calls).map(([name, call]): [string, Crossing] => {
      const key = `${module}.${name}`
      return [key, added(key, call)]
    }),
  ),
)

/** What one part of a shape may write. `place` is where an argument is among those of 32 bits. */
function writesOf(part: Part, place: (at: number) => number): Writes {
  const [at, count] = [place(part.at), place(part.count)]
  switch (part.kind) {
    case Kind.Fixed:
      return fixed(at, part.bytes)
    case Kind.Output:
    case Kind.Partial:
      return counted(at, count, part.bytes)
    case Kind.Sized:
      return (args, guest) => {
        const length = args[count]!
        if (!guest.holds(length, POINTER_BYTES)) return []
        const bytes = guest.view.getUint32(length, true)
        return [
          { from: args[at]!, bytes },
          { from: length, bytes: POINTER_BYTES },
        ]
      }
    case Kind.I32:
    case Kind.I64:
    case Kind.Input:
      return NO_WRITES
  }
}
/** Where the pieces of a list are that a call fills. Too long a list is an error of the call. */
const listed: Writes = (args, guest) => {
  const count = args[LIST_AT + 1]!
  const pieces = count > MOST_PIECES ? undefined : guest.pieces(args[LIST_AT]!, count)
  if (!pieces) return []
  return Array.from({ length: count }, (_, i) => ({
    from: pieces[i * 2]!,
    bytes: pieces[i * 2 + 1]!,
  }))
}
function fromShape(key: string, { parts, wide }: Shape): Crossing {
  const place = (at: number): number => wide.slice(0, at).filter((isWide) => !isWide).length
  const all = parts.map((part) => writesOf(part, place)).concat(LISTS.has(key) ? listed : [])
  return {
    signature: wide.map((isWide) => (isWide ? "I" : "i")).join(""),
    hasResult: !NO_RESULT.has(key),
    isQuiet: QUIET.has(key),
    writes: DEEP.has(key) ? undefined : together(all),
  }
}

const known = new Map<string, Crossing | undefined>()
/** Undefined for an import that stays as it is: waits in private memory, those of a fork, and what nobody knows. */
export function crossingOf({ module, name }: GuestImport): Crossing | undefined {
  const key = `${module}.${name}`
  if (known.has(key)) return known.get(key)
  const shape = SHAPES.get(key)
  const crossing = ADDED.get(key) ?? (shape && fromShape(key, shape))
  known.set(key, crossing)
  return crossing
}
