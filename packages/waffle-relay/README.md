# Waffle relay

The Waffle relay supplies TCP connections and DNS lookups to browser commands. The page supplies the connector and holds the relay token. The release server checks the page origin, token scope and destination policy before dialing.

```sh
npm install @waffle-os/relay
```

With a runtime, an installed Git command and your own `requestScopedToken` function,
give the command access for the duration of a fetch.

```ts
import { createRelayConnect } from "@waffle-os/relay";

const relay = createRelayConnect({
  endpoint: "https://relay.example/",
  getToken: () => requestScopedToken(),
});
try {
  await runtime.run("/usr/bin/git", ["fetch"], {
    networkEgress: { connect: relay.connect, resolve: relay.resolve },
  });
} finally {
  await relay.close();
}
```

Install the server from the [GitHub releases](https://github.com/waffle-computer/kernel/releases) or use the published OCI image. The server carries TCP over WebSocket and optionally WebTransport, and UDP over WebSocket.

- [Client and server reference](docs/reference.md)
- [Install and host the server](docs/hosting.md)
