# File ownership and permissions

The filesystem records a numeric UID, GID and mode on each inode. A root-owned
device can report UID 0 even when the process calling `stat` runs as UID 1000.
The [extended stat calls](host-abi.md#libc-profile-imports) return the inode's IDs.

## Guest identity

Waffle libc reports UID and GID 1000 for the guest, including effective IDs.
`getpwuid(1000)` and `getpwnam("user")` return the user entry with an absolute
`HOME` or `/` as its home directory. Guests cannot switch identities.
[Host identity](processes.md#process-identity) supplies adapter metadata and
does not change filesystem access.

## How the kernel checks access

1. A read-only mount or inode rejects writes with `EROFS`. A `noexec` mount
   rejects execution of non-directories. A `nodev` mount blocks device access.
2. The kernel selects owner bits for a matching UID, group bits for a matching
   primary or supplementary GID and other bits otherwise. The selected bits
   must allow every requested operation or access fails with `EACCES`.
3. UID 0 bypasses the ordinary mode check but still needs an execute bit to
   execute a non-directory. Mount restrictions still apply.

A sticky directory such as `/tmp` restricts removal to the entry owner, the
directory owner or root. Other callers get `EPERM`.

## Create and change files

The kernel applies the process umask at creation. Children inherit the mask,
which starts at `022`. A request for `0666` therefore creates a file with mode
`0644`. Symlinks use `0777`. In a setgid directory, new entries inherit its GID
and subdirectories inherit the setgid bit.

Only the owner or root can change the mode. Guest mode setters accept
`0777` for files and `01777` for directories. They reject setuid and setgid
with `ENOTSUP`. For non-root callers the underlying kernel
clears setuid and clears setgid if the caller does not belong to the inode's
group. See [permission queries](host-abi.md#inode-permission-query) and
[mode changes](host-abi.md#inode-mode-mutation).
