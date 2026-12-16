---
"@waffle-os/runtime": patch
---

Guests can ask which filesystem a path or descriptor is on, and read system uptime, load and memory, through three new libc profile imports: `runtime_fs.fd_statfs`, `runtime_fs.path_statfs` and `runtime_fs.sysinfo`. tmpfs reports its byte budget, procfs `PROC_SUPER_MAGIC`, `/dev` tmpfs and `/dev/pts` devpts, a host mount the host's own answer, and pipes, sockets and event descriptors Linux's pseudo filesystems; `f_flags` carries the mount's read-only, `nodev` and `noexec` flags. `sysinfo` reports the same uptime, loads, memory and task count as `/proc`, without a mounted procfs, with memory scaled by `mem_unit` as 32-bit Linux does.
