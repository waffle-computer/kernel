// Exact function imports of the final links. Entries with the same import set share a row.
// Names within a namespace are sorted so import numbering can change under optimization.
export type LinkedImportContract = readonly [readonly string[], Readonly<Record<string, string>>]

export function buildLinkedImports(
  entries: readonly LinkedImportContract[],
): Map<string, readonly string[]> {
  const result = new Map<string, readonly string[]>()
  for (const [names, namespaces] of entries) {
    const imports = Object.entries(namespaces).flatMap(([namespace, fields]) =>
      fields.split(" ").map((field) => namespace + "." + field),
    )
    imports.sort()
    for (const name of names) {
      if (result.has(name)) throw new Error("duplicate import contract for " + name)
      result.set(name, imports)
    }
  }
  return result
}

const kernelContracts: readonly LinkedImportContract[] = [
  [
    ["patched", "patched-start", "stock", "stock-start"],
    {
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_open proc_exit",
    },
  ],
  [
    ["socket"],
    {
      wasi_snapshot_preview1:
        "args_get args_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_open poll_oneoff proc_exit sock_recv sock_send sock_shutdown",
    },
  ],
  [
    ["wasi-command-guest"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["command-cwd-c", "command-cwd-c-opt"],
    {
      runtime_fs: "chdir cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_rename poll_oneoff proc_exit",
    },
  ],
  [
    ["command-cwd-rust", "command-cwd-rust-opt"],
    {
      runtime_fs: "chdir cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_filestat_get path_open path_rename proc_exit",
    },
  ],
  [["reactor-cwd"], {}],
  [
    ["posix-modes"],
    {
      runtime_fs:
        "chdir cwd_route fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd memfd_create mmap_shared_attach mmap_shared_detach path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode path_truncate sem_attach sem_detach sem_getvalue sem_post sem_wait sync umask",
      runtime_net: "bind socket",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup job_of process_id signal signal_mask spawn tty_ioctl tty_openpt wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_link path_open path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["libc-mmap-shared"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_get_seals getcwd memfd_create mmap_shared_attach mmap_shared_detach nprocessors path_open_mode",
      runtime_proc: "fd_cloexec fd_dup prlimit process_id signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open path_unlink_file proc_exit sched_yield",
    },
  ],
  [
    ["posix-modes-plain"],
    {
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_link path_open path_symlink path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["signal-guest"],
    {
      runtime_proc: "claim_signal exec job_of signal signal_mask signal_pending spawn wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["signal-members"],
    {
      runtime_proc: "claim_signal getpid job_of kill signal signal_mask spawn wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["signal-pthreads"],
    {
      runtime_proc: "claim_signal signal signal_mask",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_seek fd_write proc_exit sched_yield",
    },
  ],
  [["abort-guest"], { wasi_snapshot_preview1: "proc_exit" }],
  [["abort-command"], { runtime_proc: "signal", wasi_snapshot_preview1: "proc_exit" }],
  [
    ["libc-process"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_flock fd_get_seals fd_lock getcwd nprocessors path_open_mode uname_release",
      runtime_proc:
        "claim_signal clock_nanosleep dup exec fd_cloexec fd_dup kill kill_group parent_process_id pipe2 prlimit probe_process process_id signal signal_mask signal_pending spawn waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["process-groups"],
    {
      runtime_fs: "cwd_route getcwd path_mkfifo path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep getpgid getsid job_of kill kill_group probe_process process_id setpgid setsid signal signal_mask spawn wait_job waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["tty-libc"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup pipe2 process_id setsid signal signal_mask spawn tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_readlink path_symlink poll_oneoff proc_exit",
    },
  ],
  [
    ["job-control-shell"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status setpgid setsid signal signal_mask spawn start_status tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["tty-rust-layout"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc: "clock_nanosleep signal tty_ioctl tty_openpt",
      wasi_snapshot_preview1:
        "environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-posix-spawn-exec"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup job_of pipe2 poll process_id release_start_status signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_open path_remove_directory path_symlink path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-spawn-startup-obs"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc:
        "claim_signal clock_nanosleep job_of poll release_start_status signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["spawn-builders-stock", "libc-sockets-stock"],
    { wasi_snapshot_preview1: "fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit" },
  ],
  [["libc-sjlj-legacy", "libc-sjlj"], { wasi_snapshot_preview1: "fd_write poll_oneoff proc_exit" }],
  [
    ["libc-cloexec-stock"],
    {
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-sockets"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd memfd_create",
      runtime_net:
        "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt shutdown socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-udp"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_net:
        "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt socket socketpair",
      runtime_proc:
        "clock_nanosleep job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-udp-egress"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_net:
        "connect getpeername getsockname getsockopt recv recvfrom send sendto setsockopt socket",
      runtime_proc:
        "clock_nanosleep job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-dns"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_net:
        "bind connect getpeername getsockname getsockopt recv recvfrom recvmsg send sendmsg sendto setsockopt socket",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-udp-relay"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_net:
        "bind connect getpeername getsockname getsockopt recv recvfrom recvmsg send sendmsg sendto setsockopt socket",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-egress-spawner"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc:
        "clock_nanosleep job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-sockets-gc-unused"],
    {
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-sockets-pair-only"],
    { runtime_net: "recv send socketpair", wasi_snapshot_preview1: "poll_oneoff proc_exit" },
  ],
  [
    ["kill-only", "kill-only-reordered"],
    {
      runtime_proc: "clock_nanosleep kill kill_group probe_process process_id signal",
      wasi_snapshot_preview1: "fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["threads-waffle"],
    {
      runtime_fs:
        "chdir cwd_route fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "prlimit signal thread_exit",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_filestat_get path_open path_rename proc_exit sched_yield",
    },
  ],
  [
    [
      "libc-fork-s2q-O0",
      "libc-fork-s2q-O2",
      "libc-fork-s2q-Oz-lto",
      "libc-fork-s2q-O0-opt",
      "libc-fork-s2q-O2-opt",
      "libc-fork-s2q-Oz-lto-opt",
    ],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_proc:
        "clock_nanosleep exec fd_cloexec fd_dup fork_begin fork_exit fork_restore parent_process_id process_id signal waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-start-command"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_begin fork_exit fork_restore kill kill_group parent_process_id pipe2 probe_process process_id signal signal_mask signal_pending spawn_error waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_create_directory path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    [
      "libc-fork-single-opt",
      "libc-fork-legacy",
      "libc-fork-bad-join",
      "libc-fork-bad-helper-boundary",
      "libc-fork-bad-eh-alloca",
    ],
    { runtime_proc: "fork_begin fork_exit fork_restore", wasi_snapshot_preview1: "proc_exit" },
  ],
  [
    ["s1b-fork-sendmsg"],
    {
      runtime_net: "getsockopt sendmsg socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep fork_begin fork_exit fork_restore signal signal_mask waitid",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["s2b-sigpipe"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_net: "getsockopt send sendmsg socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup fork_begin fork_exit fork_restore job_of pipe2 poll release_start_status signal signal_mask signal_pending spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-udp"],
    {
      runtime_net: "bind getpeername getsockname getsockopt recv recvfrom send sendto socket",
      runtime_proc: "clock_nanosleep fork_begin fork_exit fork_restore signal waitid",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-egress"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_net: "connect recv send socket",
      runtime_proc:
        "clock_nanosleep exec fd_cloexec fd_dup fork_begin fork_exit fork_restore job_of pipe2 poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-proc"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals fd_lock getcwd path_open_mode",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup fork_begin fork_exit fork_restore signal waitid",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-self"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_get_seals fd_lock getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup fork_begin fork_exit fork_restore parent_process_id process_id signal waitid",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-limits"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc: "clock_nanosleep exec fork_begin fork_exit fork_restore prlimit signal waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["procfs-comm"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_open_mode path_truncate",
      runtime_proc: "clock_nanosleep fork_begin fork_exit fork_restore process_id signal waitid",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-wrapper-O2", "libc-fork-wrapper-Oz-lto-opt"],
    {
      runtime_proc: "clock_nanosleep fork_begin fork_exit fork_restore signal",
      wasi_snapshot_preview1: "fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-proc-threads"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal thread_exit",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open proc_exit sched_yield",
    },
  ],
  [
    ["tty-edge-events"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_proc: "clock_nanosleep epoll_create1 epoll_ctl epoll_pwait fd_cloexec fd_dup job_of poll release_start_status signal spawn start_status thread_exit tty_ioctl tty_openpt waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1: "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["thread-signal-mask"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc:
        "job_of poll release_start_status signal signal_mask spawn start_status thread_exit waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_seek fd_write proc_exit sched_yield",
    },
  ],
  [
    ["libc-ppoll-threads"],
    {
      runtime_proc:
        "claim_signal clock_nanosleep pipe2 ppoll signal signal_mask sigsuspend thread_exit thread_kill",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["thread-kill-signals"],
    {
      runtime_fs: "cwd_route fd_flock getcwd path_open_mode",
      runtime_net: "accept4 bind connect listen recvmsg socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep epoll_create1 epoll_pwait job_of kill kill_group pipe2 poll probe_process process_id release_start_status signal signal_mask signal_pending sigsuspend spawn start_status thread_exit thread_id thread_id_of thread_kill tty_ioctl tty_openpt waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["close-visibility"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_mkfifo path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep epoll_create1 epoll_ctl epoll_pwait fd_cloexec fd_dup pipe2 signal signal_mask thread_exit thread_id tty_ioctl tty_openpt",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["pipe-reads"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_proc:
        "fd_cloexec fd_dup job_of pipe2 poll release_start_status signal spawn start_status thread_exit thread_id waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["pipe-short-reads"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_mkfifo path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep epoll_create1 epoll_ctl epoll_pwait fd_cloexec fd_dup job_of pipe2 poll release_start_status signal signal_mask spawn start_status thread_exit tty_ioctl waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["pipe-unread-bytes"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_mkfifo path_open_mode",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup job_of pipe2 poll release_start_status signal spawn start_status thread_exit tty_ioctl tty_openpt waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit sched_yield",
    },
  ],
  [
    ["libc-device-plain"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "clock_nanosleep dup exec fd_cloexec fd_dup job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_pread fd_prestat_dir_name fd_prestat_get fd_pwrite fd_seek fd_tell fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-device"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "dup fd_cloexec fd_dup job_of poll release_start_status signal spawn start_status thread_exit waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_pread fd_prestat_dir_name fd_prestat_get fd_pwrite fd_seek fd_tell fd_write path_filestat_get path_open proc_exit sched_yield",
    },
  ],
  [
    ["s3-sleep-waffle"],
    { runtime_proc: "clock_nanosleep", wasi_snapshot_preview1: "poll_oneoff proc_exit" },
  ],
  [["s3-sleep-stock"], { wasi_snapshot_preview1: "poll_oneoff proc_exit" }],
  [
    ["sigtimedwait-guest"],
    {
      runtime_proc: "clock_nanosleep pipe2 signal signal_mask signal_pending sigtimedwait",
      wasi_snapshot_preview1: "fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["sigprocmask-only"],
    { runtime_proc: "signal signal_mask", wasi_snapshot_preview1: "proc_exit" },
  ],
  [
    ["libc-posix-wiring"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup itimer_set process_id signal",
      wasi_snapshot_preview1:
        "clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_renumber fd_write path_create_directory path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-proc"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd nprocessors path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep getpgid job_of poll prlimit process_id release_start_status setsid signal signal_mask spawn start_status tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-pipe-fstat"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_mkfifo path_open_mode",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_filestat_get path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fifo-reopen"],
    {
      runtime_fs: "cwd_route getcwd path_mkfifo path_open_mode",
      runtime_proc: "clock_nanosleep signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-descriptor-io"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_create_directory_mode path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup pipe2 signal",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_renumber fd_seek fd_write path_create_directory path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-pipe-handoff"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup job_of pipe2 poll release_start_status signal spawn start_status tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_read fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-pipe-writable"],
    {
      runtime_fs: "fd_add_seals fd_get_seals",
      runtime_proc:
        "clock_nanosleep epoll_create1 epoll_ctl epoll_pwait fd_cloexec fd_dup pipe2 signal",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_read fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-socket-poll"],
    {
      runtime_fs: "fd_add_seals fd_get_seals",
      runtime_net:
        "accept4 bind connect getsockname getsockopt listen send setsockopt shutdown socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup pipe2 process_id signal signal_mask write",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-socket-unconnected"],
    {
      runtime_net: "bind connect getsockname listen send socket",
      runtime_proc: "claim_signal clock_nanosleep signal signal_mask",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-socket-refused-connect"],
    {
      runtime_net: "bind connect getsockname getsockopt listen recv shutdown socket",
      runtime_proc: "clock_nanosleep signal",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-poll-fd-state"],
    {
      runtime_fs: "cwd_route getcwd path_open_mode",
      runtime_net:
        "accept4 bind connect getsockname listen recv send setsockopt shutdown socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep dup itimer_set pipe2 ppoll signal signal_mask sigsuspend tty_ioctl tty_openpt",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["s1b-signal-dispatch"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_net:
        "accept4 bind connect getpeername getsockname listen recv recvfrom recvmsg send setsockopt socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep job_of kill kill_group pipe2 poll probe_process process_id release_start_status signal signal_mask sigsuspend spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["s2a-sigchld-waitid"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status setpgid setsid signal signal_mask signal_pending spawn start_status tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["s3-timers-sleep"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc:
        "claim_signal clock_nanosleep exec itimer_get itimer_set kill kill_group probe_process process_id signal signal_mask signal_pending sigsuspend timer_create timer_delete timer_getoverrun timer_gettime timer_settime",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["continuation-threaded"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode sem_attach sem_detach sem_post sem_wait",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume kill kill_group parent_process_id pipe2 probe_process process_id signal signal_mask signal_pending thread_exit thread_kill waitid",
      wafflify: "suspend",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_link path_open path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["continuation-semaphores"],
    {
      runtime_fs:
        "cwd_route fd_filestat_ext getcwd path_open_mode sem_attach sem_detach sem_getvalue sem_post sem_wait",
      runtime_proc:
        "claim_signal clock_nanosleep exec fork_reserve fork_resume kill kill_group probe_process process_id signal signal_mask sigsuspend waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_write path_link path_open path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["libc-pty-parity"],
    {
      runtime_fs: "chdir cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup fork_reserve fork_resume getsid pipe2 process_id setsid signal signal_mask tty_ioctl tty_openpt waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit",
    },
  ],
  [
    ["continuation-fork", "continuation-fork-fixed"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_flock fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_mkfifo path_open_mode umask",
      runtime_net: "socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep dup exec fd_cloexec fd_dup fork_reserve fork_resume getpgid itimer_set kill kill_group parent_process_id pipe2 probe_process process_id setpgid signal signal_mask signal_pending timer_create timer_delete timer_gettime timer_settime waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_pwrite fd_read fd_write path_create_directory path_filestat_get path_open path_remove_directory path_rename path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["libc-memfd-seals"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd memfd_create path_open_mode",
      runtime_net: "getsockopt recvmsg sendmsg socketpair",
      runtime_proc: "clock_nanosleep epoll_create1 epoll_ctl fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_write path_open path_readlink poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-linux-events"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_get_seals getcwd memfd_create path_mkfifo path_open_mode",
      runtime_net: "bind connect getsockname recv send shutdown socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep epoll_create1 epoll_ctl epoll_pwait eventfd fd_cloexec fd_dup job_of pipe2 poll ppoll release_start_status signal signal_mask signalfd spawn start_status timerfd_create timerfd_gettime timerfd_settime waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_res_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_write path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-opath-parity"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal tty_ioctl tty_openpt",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_write path_create_directory path_filestat_get path_open path_remove_directory path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-statfs-parity"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_get_seals fd_statfs getcwd nprocessors path_create_directory_mode path_open_mode path_statfs sysinfo",
      runtime_net: "socketpair",
      runtime_proc: "clock_nanosleep eventfd fd_cloexec fd_dup pipe2 prlimit signal",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_open path_remove_directory poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["libc-signals-parity"],
    {
      runtime_proc:
        "claim_signal clock_nanosleep process_id signal signal_mask signal_pending sigqueue sigtimedwait",
      wasi_snapshot_preview1: "fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-ppoll"],
    {
      runtime_proc:
        "claim_signal clock_nanosleep dup itimer_set pipe2 ppoll signal signal_mask signal_pending sigsuspend",
      wasi_snapshot_preview1:
        "fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-sched-parity"],
    {
      runtime_proc: "clock_nanosleep getsid prlimit process_id signal thread_id",
      wasi_snapshot_preview1: "fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-clock-parity"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "clock_res_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-resource-limits"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd nprocessors",
      runtime_proc:
        "clock_nanosleep dup exec fd_cloexec fd_dup job_of poll prlimit release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_write poll_oneoff proc_exit",
    },
  ],
]

export const kernelLinkedImports: ReadonlyMap<string, readonly string[]> =
  buildLinkedImports(kernelContracts)

export const linkedImports: ReadonlyMap<string, readonly string[]> = kernelLinkedImports
