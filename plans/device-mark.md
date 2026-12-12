# Device mark on open descriptors

Status: **Implemented** for descriptor type, plain writes, positional writes to `/dev/full` and seeks.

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

## Remaining gap on the synthetic null device

Linux returns zero for `pwrite(fd, "x", 0, 0)` on `/dev/null`. Both pinned libc profiles
return `ESPIPE` on Waffle. The local null stream fails the descriptor kind check before
the file write path runs. Resolve this separately at the stream boundary and include
the null device in the native positional comparison.
