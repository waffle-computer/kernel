# Node host follow-ups

Status: Approved (2026-12-11).

## Host directory mounts on Node

Linux `nodeWorkers()` can mount one host directory below the guest root. The filesystem
worker loads the driver on first use. The engine owns its open files, attachments and binds.
The default layout keeps temporary files and special nodes on memory storage.

- **Multiple independent roots.** A second backing fails with `EBUSY`, even for disjoint paths.
  Keep this limit until admission can establish non-overlap for host bind aliases as well as
  ordinary paths. A nested source bound under an unrelated parent can hide its original ancestry.
  Waffle binds share the same driver and lock space.
- **External changes.** Guest mutations produce watch events. Host-side change reporting
  remains separate work.
- **Workload qualification.** The Linux driver measurements include creating opens and
  concurrent execution. Application workload qualification and cross-process lock and IPC
  checks remain separate from kernel conformance.
- **macOS (decided: stays unsupported, read-only mounts included).** Probes on macOS 27.2.1
  (APFS, Node 26 and Bun 1.4, three runs each) found no complete replacement for the Linux
  mechanism among the tested candidates and the public `fs` exports, promises and file handles:
  - `O_NOFOLLOW_ANY` (numeric `0x20000000`) refuses a symlink anywhere in an open's path. It
    covers opens only: `lstat`, `readlink` and the namespace calls still followed an intermediate
    symlink, and `opendir` followed a symlink named directly.
  - `/dev/fd/N` matches the held directory itself, but a child lookup through it fails `ENOENT`
    and listing it fails `ENOTDIR`, so it cannot stand in for `/proc/self/fd/N/name`.
  - `fcntl(F_GETPATH)` returns a path that goes stale once that path is renamed. The tested `fs`
    APIs expose no `openat` or other `*at` call. A native C `openat` on a held descriptor did find a
    child after its parent was renamed, and both runtimes called `renameatx_np` through FFI, so a
    native backend is the only route left (below).
  - `O_EVTONLY` is an event-notification flag. It still allowed data reads, and holding it let a
    nonblocking FIFO writer open, so it cannot give a side-effect-free type check for an
    arbitrary entry. `O_SEARCH` and `O_SYMLINK` help only for directories and symlinks.
  - APFS birth time is settable through `utimes`, so APFS must never count as a
    stable-birth-time filesystem.
  - `renameatx_np(RENAME_EXCL)` through `node:ffi` and `bun:ffi` refuses to replace a distinct
    existing destination. XNU still allows a case-only rename of the same entry on a
    case-insensitive filesystem. It fixes one operation only.

  Read-only mounts need the same guarantees. Listing and reading a symlink need a stable held
  parent, and a data open must reach the exact object whose type and mount were checked. A host
  rename can redirect a path rebuilt from names even when every component is still a directory.

  Reopen only with a descriptor-relative native backend behind `HostCalls`. It must check type
  and mount before every data open and then open that checked object without a second lookup by
  name. It must also prove a mount key on real Darwin mounts and keep blocking calls off the
  kernel thread. A fallback that checks each path component with `lstat` and then uses the joined
  path stays ruled out: a guest running two processes can swap a directory for an outside symlink
  between one process's check and its use.
- **Whole-file reads under a steady writer.** Ordinary guest `read` and `pread` use live
  ranges on Linux host directories. The separate fused `readFile` operation promises one
  version of the whole file. It can still return `EIO` when a writer keeps changing that
  version. Keep its revision checks until the host-directory driver can supply a consistent
  snapshot or the whole-file contract changes.
