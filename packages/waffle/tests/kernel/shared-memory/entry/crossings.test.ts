import { expect, test } from "bun:test"
import { DEFAULT_NAMESPACES } from "../../../../core/preview1-abi.ts"
import { Guest } from "../../../../kernel/abi/guest.ts"
import { crossingOf, type Range } from "../../../../kernel/shared-memory/entry/crossings.ts"

const I64 = 0x7e
/** Around these the host itself starts and stops the program. */
const OF_FORKS = [
  "runtime_proc.fork_begin",
  "runtime_proc.fork_call",
  "runtime_proc.fork_exit",
  "runtime_proc.fork_restore",
  "runtime_proc.fork_reserve",
  "runtime_proc.fork_resume",
  "runtime_proc.sleep_reserve",
  "runtime_proc.sleep_resume",
]
/** Somebody has looked at each of these: it writes nothing into the program. A new import that says so has to come here too. */
const WRITE_NOTHING: Readonly<Record<string, string>> = {
  wasi_snapshot_preview1: `
    fd_advise fd_allocate fd_close fd_datasync fd_fdstat_set_flags fd_fdstat_set_rights fd_filestat_set_size
    fd_filestat_set_times fd_renumber fd_sync path_create_directory path_filestat_set_times path_link
    path_remove_directory path_rename path_symlink path_unlink_file proc_exit proc_raise sched_yield sock_shutdown`,
  runtime_fs: `
    chdir cwd_route fchdir fd_add_seals fd_filestat_set_mode fd_flock inotify_add_watch inotify_init1 inotify_rm_watch
    path_access path_create_directory_mode path_filestat_set_mode path_mkfifo path_truncate sync watch_close`,
  runtime_net: "bind connect listen setsockopt shutdown",
  runtime_proc: `
    default_signal dup epoll_create1 eventfd exec_access fd_cloexec fd_dup fd_kind getpgid getpid getsid inherited_fd
    interrupted job_of kill kill_group kill_job parent_process_id pidfd_open probe_process process_id reboot
    release_start_status setpgid setsid signal sigqueue sigsuspend start_status thread_exit thread_id thread_id_of
    thread_kill timer_delete timer_getoverrun timerfd_create write`,
  runtime_gpu: "append close",
  wasi: "thread-spawn",
}
const ALL = Array.from(DEFAULT_NAMESPACES).flatMap(([module, table]) =>
  Array.from(table, ([name, type]) => ({ module, name, key: `${module}.${name}`, ...type })),
)
const named = Object.entries(WRITE_NOTHING).flatMap(([module, names]) =>
  names
    .trim()
    .split(/\s+/)
    .map((name) => `${module}.${name}`),
)

test("every import has its exchange, with the type that programs import it with", () => {
  const missing: string[] = []
  for (const { module, name, key, params, results } of ALL) {
    const crossing = crossingOf({ module, name })
    if (!crossing) {
      missing.push(key)
      continue
    }
    const signature = params.map((type) => (type === I64 ? "I" : "i")).join("")
    expect({ key, signature: crossing.signature }).toEqual({ key, signature })
    expect(crossing.hasResult).toBe(results.length > 0)
  }
  expect(missing.toSorted()).toEqual(OF_FORKS.toSorted())
})

test("every import says where it writes, or is named as one that writes nothing", () => {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  // Every argument is an address with a length behind it, and a length that isn't 0.
  const args = Array.from({ length: 11 }, (_, i) => 64 * (i + 1))
  for (const at of args) guest.view.setUint32(at, 16, true)
  const silent = ALL.filter(({ module, name }) => {
    const crossing = crossingOf({ module, name })
    // Without `writes` everything that is mapped counts as written.
    return crossing?.writes?.(args, guest).every(({ bytes }) => bytes === 0) ?? false
  })
  expect(silent.map(({ key }) => key).toSorted()).toEqual(named.toSorted())
})

test("the graphics card's calls write just what they answer with", () => {
  const guest = new Guest()
  const writes = (name: string, ...args: number[]): readonly Range[] =>
    crossingOf({ module: "runtime_gpu", name })!.writes!(args, guest)
  expect(writes("open", 0, 512)).toEqual([{ from: 512, bytes: 4 }])
  expect(writes("completions", 1, 4096, 100, 512)).toEqual([
    { from: 4096, bytes: 100 },
    { from: 512, bytes: 4 },
  ])
  expect(writes("payload", 1, 64, 8192, 3000)).toEqual([{ from: 8192, bytes: 3000 }])
  expect(writes("append", 1, 4096, 100)).toEqual([])
  expect(writes("close", 1)).toEqual([])
})

test("the places that a call writes come from its arguments", () => {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  const { view } = guest
  const pieces = [
    [4096, 10],
    [8192, 0],
    [100, 7],
  ] as const
  for (const [i, [at, bytes]] of pieces.entries()) {
    view.setUint32(256 + i * 8, at, true)
    view.setUint32(260 + i * 8, bytes, true)
  }
  const writes = (module: string, name: string, ...args: number[]) =>
    crossingOf({ module, name })!.writes?.(args, guest)
  const WASI = "wasi_snapshot_preview1"
  const filled = [
    { from: 4096, bytes: 10 },
    { from: 0, bytes: 0 },
    { from: 100, bytes: 7 },
  ]
  const count = { from: 512, bytes: 4 }
  expect(writes(WASI, "fd_read", 3, 256, 3, 512)).toEqual([count].concat(filled))
  expect(writes(WASI, "fd_pread", 3, 256, 3, 512)).toEqual([count].concat(filled))
  expect(writes(WASI, "fd_write", 3, 256, 3, 512)).toEqual([count])
  expect(writes(WASI, "fd_read", 3, 65532, 3, 512)).toEqual([count])
  expect(writes(WASI, "fd_read", 3, 256, 5000, 512)).toEqual([count])
  expect(writes(WASI, "poll_oneoff", 64, 1024, 3, 512)).toEqual([{ from: 1024, bytes: 96 }, count])
  expect(writes(WASI, "random_get", 64, 9)).toEqual([{ from: 64, bytes: 9 }])
  view.setUint32(600, 16, true)
  expect(writes("runtime_net", "getsockname", 3, 700, 600)).toEqual([
    { from: 700, bytes: 16 },
    { from: 600, bytes: 4 },
  ])
  expect(writes("runtime_proc", "spawn", 64, 100)).toBeUndefined()
})
