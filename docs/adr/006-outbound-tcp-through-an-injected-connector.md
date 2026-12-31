# ADR 006: Outbound TCP through an injected connector

## Status

Accepted on 2026-10-31. The page supplies the connector on each command.

## History

The original design gave `RuntimeNetwork.createHelper` a page-owned
`NetConnect`. Loopback stayed local. Without that grant, an external
connection failed with `ENOTSUP`. Closing the helper cancelled pending
connects and closed its streams. The [current connector](../network.md#outbound-connectors)
belongs to a command and its descendants.

## Current decision

Programs can talk to each other over loopback. To grant access to another
computer, pass [`networkEgress.connect`](../network.md#outbound-connectors)
to `run` or `spawn`. The connector returns readable and writable streams
and the remote address. It must honor the abort signal.

## Consequences

The app decides which destinations to allow. The connector, transport and
credentials stay on the page. See [DNS and UDP](008-guest-udp-and-dns-through-the-relay.md)
for what the relay can carry.
