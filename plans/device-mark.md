# Device mark on open descriptors

Status: **Implemented** for descriptor type, plain writes, positional I/O and seeks.

## Resolution

The kernel records the device type from the inode it opened. The existing slot description
carries that type to the guest with the descriptor grant. A duplicate, a reopened descriptor,
a sibling and a replacement image all receive the kernel's answer. The original proposal
copied a second mark into the spawn codec. That copy is unnecessary because the guest
installs inherited slots through the same grant path. An exact exec can even inherit a slot
for which the outgoing image supplied no token.

A plain empty write reaches the driver on `/dev/full`. It fails with `ENOSPC`, as a one-byte
write does. Null, zero and full seek to zero. The [host ABI](../docs/host-abi.md#file-identity)
describes the guest behavior. The Linux control and both Preview 1 profiles run through
`bun run test:libc`.

## Positional writes to `/dev/full`

Linux and both pinned libc profiles now report `ENOSPC` for `pwrite(fd, "x", 0, 0)` on
`/dev/full`. The guest uses the device type on the descriptor to send one empty vector
with its offset. The kernel checks the open file's device policy before calling the driver.
A regular file completes the empty call locally. An empty positional write cannot clear
`/proc/self/comm`.

## Positional I/O on the synthetic null device

The WASI adapter recognizes the null stream by its device tag after checking rights and
negative offsets. Within the [supported offset range](../docs/host-abi.md#positioned-reads-and-writes),
the existing stream reads EOF and discards writes. The native comparison covers empty and
nonempty calls through duplicates. The shared profile runs them in a sibling thread.
