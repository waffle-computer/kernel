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
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open proc_exit",
    },
  ],
  [
    ["command-cwd-c", "command-cwd-c-opt"],
    {
      runtime_fs: "chdir cwd_route getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_rename proc_exit",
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
        "chdir cwd_route fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd memfd_create mmap_shared_attach mmap_shared_detach path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode path_truncate umask",
      runtime_net: "bind socket",
      runtime_proc:
        "claim_signal exec fd_cloexec fd_dup job_of signal signal_mask spawn tty_ioctl tty_openpt wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_link path_open path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["libc-mmap-shared"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_get_seals getcwd memfd_create mmap_shared_attach mmap_shared_detach nprocessors path_open_mode",
      runtime_proc: "fd_cloexec fd_dup process_id signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open path_unlink_file proc_exit sched_yield",
    },
  ],
  [
    ["posix-modes-plain"],
    {
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_link path_open path_symlink path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["signal-guest"],
    {
      runtime_proc: "claim_signal exec job_of signal signal_mask signal_pending spawn wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["signal-members"],
    {
      runtime_proc: "claim_signal getpid job_of kill signal signal_mask spawn wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_seek fd_write proc_exit",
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
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup kill kill_group parent_process_id pipe2 probe_process process_id signal signal_mask signal_pending spawn waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["process-groups"],
    {
      runtime_fs: "cwd_route getcwd path_mkfifo path_open_mode",
      runtime_proc:
        "claim_signal getpgid getsid job_of kill kill_group probe_process process_id setpgid setsid signal signal_mask spawn wait_job waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open path_unlink_file proc_exit",
    },
  ],
  [
    ["tty-libc"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc:
        "claim_signal fd_cloexec fd_dup pipe2 process_id setsid signal signal_mask spawn tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_open path_symlink poll_oneoff proc_exit",
    },
  ],
  [
    ["job-control-shell"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_proc:
        "claim_signal fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status setpgid setsid signal signal_mask spawn start_status tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["tty-rust-layout"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc: "signal tty_ioctl tty_openpt",
      wasi_snapshot_preview1:
        "clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-posix-spawn-exec"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal exec fd_cloexec fd_dup job_of pipe2 poll process_id release_start_status signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_open path_remove_directory path_symlink path_unlink_file proc_exit",
    },
  ],
  [
    ["libc-spawn-startup-obs"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc:
        "claim_signal job_of poll release_start_status signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["spawn-builders-stock", "libc-sockets-stock", "libc-sjlj-legacy", "libc-sjlj"],
    { wasi_snapshot_preview1: "clock_time_get fd_close fd_fdstat_get fd_seek fd_write proc_exit" },
  ],
  [
    ["libc-cloexec-stock"],
    {
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open proc_exit",
    },
  ],
  [
    ["libc-sockets"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd memfd_create",
      runtime_net:
        "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt shutdown socket socketpair",
      runtime_proc:
        "claim_signal exec fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-udp"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_net:
        "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt socket socketpair",
      runtime_proc: "job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-udp-egress"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_net:
        "connect getpeername getsockname getsockopt recv recvfrom send sendto setsockopt socket",
      runtime_proc: "job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-dns"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_net:
        "bind connect getpeername getsockname getsockopt recv recvfrom recvmsg send sendmsg sendto setsockopt socket",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-udp-relay"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_open_mode",
      runtime_net:
        "bind connect getpeername getsockname getsockopt recv recvfrom recvmsg send sendmsg sendto setsockopt socket",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-egress-spawner"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc: "job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["libc-sockets-gc-unused"],
    {
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["libc-sockets-pair-only"],
    {
      runtime_net: "recv send socketpair",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["kill-only", "kill-only-reordered"],
    {
      runtime_proc: "kill kill_group probe_process process_id signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["threads-waffle"],
    {
      runtime_fs:
        "chdir cwd_route fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "signal",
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
        "exec fd_cloexec fd_dup fork_begin fork_exit fork_restore parent_process_id process_id signal waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open proc_exit",
    },
  ],
  [
    ["libc-fork-start-command"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal exec fd_cloexec fd_dup fork_begin fork_exit fork_restore kill kill_group parent_process_id pipe2 probe_process process_id signal signal_mask signal_pending spawn_error waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_open proc_exit",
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
      runtime_proc: "claim_signal fork_begin fork_exit fork_restore signal signal_mask waitid",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["s2b-sigpipe"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_net: "getsockopt send sendmsg socketpair",
      runtime_proc:
        "claim_signal fd_cloexec fd_dup fork_begin fork_exit fork_restore job_of pipe2 poll release_start_status signal signal_mask signal_pending spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write proc_exit",
    },
  ],
  [
    ["libc-fork-udp"],
    {
      runtime_net: "bind getpeername getsockname getsockopt recv recvfrom send sendto socket",
      runtime_proc: "fork_begin fork_exit fork_restore signal waitid",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["libc-egress"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_net: "connect recv send socket",
      runtime_proc:
        "exec fd_cloexec fd_dup fork_begin fork_exit fork_restore job_of pipe2 poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write proc_exit",
    },
  ],
  [
    ["libc-fork-proc"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals fd_lock getcwd path_open_mode",
      runtime_proc:
        "clock_nanosleep fd_cloexec fd_dup fork_begin fork_exit fork_restore signal waitid",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-fork-self"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_get_seals fd_lock getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "fd_cloexec fd_dup fork_begin fork_exit fork_restore parent_process_id process_id signal waitid",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink proc_exit",
    },
  ],
  [
    ["procfs-comm"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_open_mode path_truncate",
      runtime_proc: "fork_begin fork_exit fork_restore process_id signal waitid",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open proc_exit",
    },
  ],
  [
    ["libc-fork-wrapper-O2", "libc-fork-wrapper-Oz-lto-opt"],
    {
      runtime_proc: "fork_begin fork_exit fork_restore signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit",
    },
  ],
  [
    ["libc-proc-threads"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open proc_exit sched_yield",
    },
  ],
  [
    ["thread-signal-mask"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc: "job_of poll release_start_status signal signal_mask spawn start_status waitid",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write proc_exit sched_yield",
    },
  ],
  [
    ["libc-device-plain"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "exec fd_cloexec fd_dup job_of poll release_start_status signal spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_pread fd_prestat_dir_name fd_prestat_get fd_pwrite fd_seek fd_tell fd_write path_filestat_get path_open proc_exit",
    },
  ],
  [
    ["libc-device"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "fd_cloexec fd_dup job_of poll release_start_status signal spawn start_status waitid",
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
    ["libc-posix-wiring"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_get_seals getcwd path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup itimer_set process_id signal",
      wasi_snapshot_preview1:
        "clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_renumber fd_seek fd_write path_create_directory path_filestat_get path_open proc_exit",
    },
  ],
  [
    ["libc-proc"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd nprocessors path_open_mode",
      runtime_proc:
        "claim_signal getpgid job_of poll process_id release_start_status setsid signal signal_mask spawn start_status tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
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
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-descriptor-io"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_create_directory_mode path_open_mode",
      runtime_proc: "fd_cloexec fd_dup pipe2 signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_renumber fd_seek fd_write path_create_directory path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-socket-poll"],
    {
      runtime_fs: "fd_add_seals fd_get_seals",
      runtime_net:
        "accept4 bind connect getsockname getsockopt listen send setsockopt shutdown socket socketpair",
      runtime_proc: "claim_signal fd_cloexec fd_dup pipe2 signal signal_mask write",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-socket-unconnected"],
    {
      runtime_net: "bind connect getsockname listen send socket",
      runtime_proc: "claim_signal signal signal_mask",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-socket-refused-connect"],
    {
      runtime_net: "bind connect getsockname getsockopt listen recv shutdown socket",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["libc-poll-fd-state"],
    {
      runtime_fs: "cwd_route getcwd path_open_mode",
      runtime_net:
        "accept4 bind connect getsockname listen recv send setsockopt shutdown socket socketpair",
      runtime_proc:
        "claim_signal fd_dup itimer_set pipe2 signal signal_mask sigsuspend tty_ioctl tty_openpt",
      wasi_snapshot_preview1:
        "clock_time_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_seek fd_write path_open path_unlink_file poll_oneoff proc_exit",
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
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["s2a-sigchld-waitid"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup job_of kill kill_group pipe2 poll probe_process process_id release_start_status setpgid signal signal_mask spawn start_status waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["s3-timers-sleep"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc:
        "claim_signal clock_nanosleep exec itimer_get itimer_set kill kill_group probe_process process_id signal signal_mask signal_pending sigsuspend timer_create timer_delete timer_getoverrun timer_gettime timer_settime",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_prestat_dir_name fd_prestat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["continuation-threaded"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal exec fd_cloexec fd_dup fork_reserve fork_resume kill kill_group parent_process_id pipe2 probe_process process_id signal signal_mask signal_pending waitid",
      wafflify: "suspend",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_open proc_exit sched_yield",
    },
  ],
  [
    ["continuation-fork", "continuation-fork-fixed"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_flock fd_get_seals fd_lock getcwd path_create_directory_mode path_filestat_ext path_mkfifo path_open_mode umask",
      runtime_net: "socketpair",
      runtime_proc:
        "claim_signal exec fd_cloexec fd_dup fork_reserve fork_resume getpgid itimer_set kill kill_group parent_process_id pipe2 probe_process process_id setpgid signal signal_mask signal_pending timer_create timer_delete timer_gettime timer_settime waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_pwrite fd_read fd_seek fd_write path_create_directory path_filestat_get path_open path_remove_directory path_rename path_unlink_file proc_exit random_get",
    },
  ],
]

const programContracts: readonly LinkedImportContract[] = [
  [
    ["tar-libarchive-c/tar"],
    {
      runtime_fs:
        "chdir cwd_route fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode umask uname_release",
      runtime_proc: "claim_signal fd_cloexec fd_dup signal signal_mask",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["git-wasi-upstream-c/git"],
    {
      runtime_fs:
        "chdir cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode umask uname_release",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_begin fork_exit fork_restore getpgid itimer_set kill kill_group parent_process_id pipe2 probe_process process_id setsid signal signal_mask sigsuspend tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_renumber fd_seek fd_sync fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get sock_shutdown",
    },
  ],
  [
    ["grep-freebsd-c/grep"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open proc_exit",
    },
  ],
  [
    ["awk-onetrueawk-c/awk"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_renumber fd_seek fd_write path_filestat_get path_open proc_exit",
    },
  ],
  [
    ["diffutils-gnu-c/diff"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "claim_signal fd_cloexec fd_dup signal signal_mask",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_tell fd_write path_filestat_get path_open path_readlink proc_exit",
    },
  ],
  [
    ["diffutils-gnu-c/cmp"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_tell fd_write path_filestat_get path_open proc_exit",
    },
  ],
  [
    [
      "coreutils-utilities-crate-rust/cat",
      "coreutils-utilities-crate-rust/seq",
      "coreutils-checksums-crate-rust/sum",
      "coreutils-cut-crate-rust/cut",
      "coreutils-wc-crate-rust/wc",
      "coreutils-stateless-crates-rust/echo",
      "coreutils-stateless-crates-rust/tr",
    ],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    [
      "coreutils-utilities-crate-rust/head",
      "coreutils-utilities-crate-rust/tail",
      "coreutils-sort-uniq-rust/uniq",
      "coreutils-checksums-crate-rust/b2sum",
      "coreutils-checksums-crate-rust/cksum",
      "coreutils-checksums-crate-rust/md5sum",
      "coreutils-checksums-crate-rust/sha1sum",
      "coreutils-checksums-crate-rust/sha224sum",
      "coreutils-checksums-crate-rust/sha256sum",
      "coreutils-checksums-crate-rust/sha384sum",
      "coreutils-checksums-crate-rust/sha512sum",
    ],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-utilities-crate-rust/mkdir"],
    {
      runtime_fs:
        "cwd_route fd_filestat_ext getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory proc_exit random_get",
    },
  ],
  [
    ["coreutils-dd-threads-rust/dd"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep signal",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_sync fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["coreutils-file-ops-rust/cp"],
    {
      runtime_fs:
        "cwd_route fd_filestat_ext getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_times fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_write path_create_directory path_filestat_get path_link path_open path_readlink path_rename path_symlink path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/mv"],
    {
      runtime_fs:
        "cwd_route fd_filestat_ext getcwd path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory path_rename path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/nl"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/rm"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_write path_filestat_get path_open path_readlink path_remove_directory path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/touch"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_filestat_set_times path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-ls-rust/ls"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-sort-uniq-rust/sort"],
    {
      runtime_fs:
        "cwd_route fd_filestat_ext getcwd nprocessors path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory path_unlink_file proc_exit random_get sched_yield",
    },
  ],
  [
    ["coreutils-which-rust/which"],
    {
      runtime_fs: "cwd_route getcwd",
      runtime_proc: "exec_access signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_write proc_exit",
    },
  ],
  [
    ["coreutils-env-rust/env"],
    {
      runtime_fs: "chdir cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc:
        "exec_access inherited_fd interrupted job_of kill kill_job poll signal spawn wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-date-crate-rust/date"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_res_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-clear-ncurses-c/clear"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_get_seals getcwd nprocessors path_access path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal sigsuspend tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["findutils-find-rust/find"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink path_remove_directory path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["findutils-xargs-rust/xargs"],
    {
      runtime_fs: "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_open_mode",
      runtime_proc:
        "exec_access fd_cloexec fd_dup inherited_fd interrupted job_of kill kill_job pipe poll signal spawn wait_job",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_open proc_exit random_get",
    },
  ],
  [
    ["sed-uutils-rust/sed"],
    {
      runtime_fs: "cwd_route fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink path_rename path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["ripgrep-rust/rg"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["ripgrep-threads-rust/rg"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["jq-upstream-c/jq"],
    {
      runtime_fs:
        "cwd_route fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["python-cpython-c/python"],
    {
      runtime_fs:
        "chdir cwd_route fchdir fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_open_mode path_truncate umask uname_release",
      runtime_net:
        "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt shutdown socket socketpair",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup getpgid getsid itimer_get itimer_set job_of kill kill_group parent_process_id pipe2 poll probe_process process_id release_start_status setpgid setsid signal signal_mask sigsuspend spawn start_status tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_res_get clock_time_get environ_get environ_sizes_get fd_advise fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_pread fd_prestat_dir_name fd_prestat_get fd_pwrite fd_read fd_readdir fd_seek fd_sync fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
]

export const kernelLinkedImports: ReadonlyMap<string, readonly string[]> =
  buildLinkedImports(kernelContracts)

export const linkedImports: ReadonlyMap<string, readonly string[]> = buildLinkedImports(
  kernelContracts.concat(programContracts),
)
