# Device mark on open descriptors

Status: **Implemented** for descriptor type, plain writes and seeks.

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

## Remaining positional write gap

Linux returns `ENOSPC` for `pwrite(fd, "x", 0, 0)` on `/dev/full`. Both pinned libc profiles
return zero on Waffle. This separate path uses `fd_pwrite`. Resolve it in the kernel with a
native comparison and checks for placement, rights and unchanged offsets.
