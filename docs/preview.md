# Preview a guest HTTP server

Waffle requires a distinct HTTP(S) origin for each runtime owner and port pair.
The guest app runs at the root of that origin.

## Why there is no same-origin preview mode

**A path prefix cannot isolate guest scripts.** A preview at
`https://<host>/<prefix>/<port>/` shares the host page's origin. Scripts can
call `navigator.storage.getDirectory()` to read, corrupt, or erase the host's
origin private file system (OPFS), bypassing all Waffle VFS permissions and
read-only mounts. They can also open host IndexedDB databases and `localStorage`,
join the host's storage protocols through `BroadcastChannel` and
`navigator.locks`, and script the host DOM through `window.parent` or
`window.opener`. Service worker headers, response rewrites, and runtime IDs
cannot revoke those privileges while the scripts run on the host origin.

**A trusted-guest fallback makes configuration errors dangerous.** If an app
silently falls back to same-origin previews when a deployment omits the
preview origin environment variable, guest scripts gain full access to the
host's OPFS and DOM.

**Tabs and apps compete for the same routes.** A shared service worker must
find the tab that owns each preview. Asking other tabs to claim requests risks
leaking requests and cookies across tabs. Requests for
`/assets/app.js` or `/api/data` bypass the prefix, as do redirects to `/`.
Root-scoped cookies and service workers can affect the host and other previews.

**Local development uses the same transport.** Give each preview a name of its
own, such as `http://<port>.localhost:8080`. It uses the same `PreviewRouter`
and `PreviewHostRelay` APIs as production, so Waffle needs only one transport
and one message protocol.

## Root previews

Each live virtual port binds to a preallocated origin root. Waffle provisions no
DNS, TLS, host routes, or native proxy. The host authenticates its connection to
the runtime owner before installing the private grant below. The preview
application never receives that grant.

```ts
import {
  PreviewRouter,
  type PreviewHostAuthorization,
  type PreviewHostExchange,
  type PreviewHostInput,
  type PreviewHostOpen,
  type PreviewHostOutput,
  type PreviewRequestOptions,
  type PreviewServer,
  type PreviewSocketRequest,
} from "@waffle-os/runtime/preview"

const network = await runtime.network()
const port = 3000
const listener = network.getListenerSnapshot().find((item) => item.route.port === port)
const binding = listener && network.resolveListener(listener.route)
if (!binding) throw new Error("Start the guest server on port 3000 first")

const server: PreviewServer = {
  request: (_, request, sink, options?: PreviewRequestOptions) =>
    binding.request(request, sink, options),
  connect: (_, sink, options) => binding.connect(sink, options),
}

const previews = new PreviewRouter({
  originForPort: (boundPort) => {
    const origin = preallocatedOrigins.get(boundPort)
    if (!origin) throw new Error("No allocated preview origin")
    return origin
  },
})

previews.register(port, server)
const relay = await previews.bindHost({
  port,
  signal: ownerLifetime.signal,
  headTimeoutMs: 180_000,
})
const privateGrant: PreviewHostAuthorization = relay.authorization
const appURL = previews.url(port, "/?value=query#section")
```

`originForPort(port): string` must return only an HTTP(S) origin root. Paths,
queries, fragments, credentials, and non-HTTP(S) schemes are rejected.
`bindHost` captures the origin once and lazily loads the host relay module on
first call. It rejects the origin of the document that owns the runtime with a
`TypeError`, so a missing setting cannot put guest scripts beside your own data.
`url(port, path)` throws until a live relay exists for that port, rejects paths
that escape the bound origin, and never falls back to a path prefix.

`PreviewRouter` allocates one `owner` UUID and enforces that each live origin
identifies only one virtual port on that router. Callers that invoke
`createPreviewHostRelay` directly supply their own `owner` and `originPort`
lookup without a global registry.

## Which program is shown

`listener.owner` in the snapshot names the program behind a port: its PID and
the job it belongs to. The kernel derives it from who holds the listening
socket, as `ss -p` does on Linux. A server that forks for each connection stays
the owner. When it ends and children keep the socket, the oldest of them is the
owner. The snapshot lists only servers of programs, and not the page's own name server.

A route leads to one listener and never to a port of the computer. When that
listener closes, or another one gets the connections for its port,
`binding.request` returns `false` and `binding.connect` returns `null`, also
when another server has bound the same port since. Take a new listener from the
snapshot, register it, and bind the host again.

## Embedding the page

Put the preview on another site than your page, not only on another port:
cookies ignore the port, and the server behind the preview gets those marked
`HttpOnly` too. Show it in a sandboxed frame, so that its scripts cannot lead
your tab to another address:

```ts
const frame = document.createElement("iframe")
frame.sandbox.add("allow-scripts", "allow-same-origin")
frame.src = previews.url(port)
```

`allow-same-origin` keeps the preview's own origin, which its storage and
WebSockets need. It gives no access to yours. The sandbox does not cover the
history of the tab: `history.back()` in the preview can move your page back.
Treat it like the browser's own button, and save what must not be lost.

Send `Cross-Origin-Resource-Policy: same-origin` or the
`Content-Security-Policy` directive `frame-ancestors` with your own page, so
that a preview cannot show it in a frame of its own.

A page with `SharedArrayBuffer` can embed the preview only when the host adds
`Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy:
cross-origin` to every response. The host must answer only requests whose `Host`
is the preview's own.

## Server transport and request options

`PreviewServer` separates HTTP requests from raw duplex socket upgrades:

- `request(port, request, sink, options?: PreviewRequestOptions)` delivers one
  HTTP/1.1 request. `PreviewRequestOptions` accepts an optional `signal` to
  cancel the guest connection and an optional `host` authority string for the
  HTTP `Host` header (defaulting to `localhost:${port}` when omitted).
  `PreviewRequestOptions` comes from `@waffle-os/runtime/preview`. Root previews pass `{ signal, host: url.host }`
  so guest servers see the public preview `Host` while keeping non-draining
  completion on normal HTTP responses and immediate reset on abort, timeout, or
  revocation.
- `connect(port, sink, options)` opens a raw duplex stream for protocol
  upgrades. Closing a raw connection drains queued writes before EOF. Aborting
  `options.signal` drops them and resets the connection, also after a close.
  `write` answers with a receipt that settles when its bytes no longer wait for
  the server. Wait for the receipts: when 1 MiB waits already, the next write
  ends the connection with the error `the server does not read what it is sent`.
  Each message counts 512 bytes more than it has, also an empty one.
  Of the closed connections to one server, 64 can still send. One more resets
  the oldest of them, and what the server hasn't read of it is lost. So when
  more than 64 close in the same moment, some lose their last bytes, even if
  the server reads. A connection whose receipts have all come loses nothing.

A `PreviewServer` of your own around `binding` must pass on everything, as the
example above does: the `options` of `request` and `connect`, and the receipt of
`write`. Without the `signal`, a closed relay leaves behind what its connections
still send. With a receipt that comes too early, the host sends on although the
server doesn't read, and the connection ends at 1 MiB.

## Header values are bytes

A header value and the reason of an answer are strings with one letter for each
byte, from U+0000 to U+00FF, as in `fetch` and in the headers of Node. This
holds both ways and for each way in: `relay.fetch`, `relay.connect`, `dispatch`
and `binding.request`. So a header that the server writes as UTF-8 doesn't
arrive as readable text. Turn it into text yourself:

```ts
const bytes = Uint8Array.from(value, (letter) => letter.charCodeAt(0))
const text = new TextDecoder().decode(bytes)
```

Waffle refuses a letter above U+00FF, also in `Cookie`, and control characters
other than the tab. Browsers send as UTF-8 what a page has stored in
`document.cookie`. A host that keeps its own cookies does the same: it turns the
text into UTF-8 bytes, and each byte into a letter.

## Direct relay API

- `relay.fetch(authorization: unknown, request: Request): Promise<Response>`
  validates the grant and exact request origin, reads any request body with
  cancellation on `request.signal` and relay lifetime, and forwards the
  unchanged pathname, query, method, headers, and public `Host` header through
  `PreviewServer.request`. Response bodies stream. Final bodyless responses
  (`HEAD`, `204`, `205`, `304`) return a `null` body; `200` with
  `Content-Length: 0` returns an empty readable stream. Redirect locations keep
  their application meaning. Request abort, response cancellation, and relay
  closure reset the virtual connection.
- `headTimeoutMs` on `PreviewHostOptions` sets the hang cap in milliseconds
  while waiting for final response headers (default `180_000`; `0` disables the
  timer; negative, `NaN`, or non-finite values throw `TypeError`). Interim
  `100` and `103` responses leave the timer armed until a final status line and
  header block arrive.
- `relay.connect(authorization: unknown, request: PreviewSocketRequest, sink: ConnectionSink)`
  returns `PreviewConnection | null`. The request contains `url`, `method`, and
  header pairs. Waffle validates and writes the upgrade head before returning
  the connection. The host then sends only trailing upgrade bytes and later
  duplex data. Waffle does not implement a native WebSocket server.
- `relay.close()` revokes the grant and resets outstanding HTTP requests and
  raw connections, also those that are closed and still send. Nothing of what a
  server has not read stays in the page. The owner `AbortSignal`, a replacement
  `bindHost` call,
  `unregister`, or registering a different server at the same port also revokes
  it. Registering the same server instance again preserves its live binding. A
  new server requires a fresh `bindHost` grant. Retirement attempts every
  connection close and notification before reporting callback failures as an
  `AggregateError`. Replacement registration and `unregister` complete their
  routing transition before reporting those errors. A failed rebind leaves no
  live binding.
- `PreviewRouter.close()` retires every active bound host relay owned by the
  router while leaving registered servers intact, so the caller can bind fresh
  hosts later without re-registering servers. Multiple synchronous relay close
  errors are collected into an `AggregateError`.
- `relay.authorization` is immutable `{ owner, port, origin, capability }`. It
  is bound to one router owner, port, origin, and lifetime. Wrong grant fields
  or a mismatched request or socket origin fail before opening a virtual
  connection.

## Wire dispatcher

`PreviewHostDispatcher.dispatch(open: PreviewHostOpen, exchange: PreviewHostExchange): Promise<void>`
is implemented by the same returned relay. The host transport adapts its framing
to `PreviewHostExchange`; Waffle does not open a native listener.

The exported wire shapes are `PreviewHostOpen`, `PreviewHostInput`,
`PreviewHostOutput`, and `PreviewHostExchange`. Each HTTP open carries a URL,
method, header pairs, and `ArrayBuffer | null` body. Socket opens carry the URL,
method, and header pairs. Both carry the private authorization on the
authenticated owner connection.

Outputs carry acceptance, response head, data, `pull`, end, or error. HTTP acceptance
precedes the response head; socket acceptance precedes all raw output.
`dispatch` resolves when that exchange ends and clears and closes its exchange.
An HTTP `end` input cancels its request. Host lifetime revocation also
interrupts a response waiting for pull credit. Inputs carry `pull`, `data`, or
`end`. One `pull` acknowledges one HTTP data chunk. On a socket the relay sends
the `pull`: one output for each data input, in their order, once the server has
room for those bytes. Socket data carries raw trailing upgrade bytes and later
TCP bytes, not decoded WebSocket messages.
Body buffers can transfer ownership; native wire adapters must copy or encode
bytes when transfer is unavailable. `Request`, `Response`, and `ReadableStream`
objects do not cross the wire.

Request bodies are buffered whole, so the host must limit their size. Response
chunks stream with pull credit. For what a socket sends to the server, keep a
few messages without a `pull` and stop reading from the browser at more, such as
256 KiB: then an upload of any size waits outside the page. A host that goes on
regardless loses the connection at 1 MiB. In the other direction raw sockets
rely on the authenticated host transport to bound its send queue. It also
propagates disconnect. Waffle restricts request URLs to the grant before
serializing an upgrade. The host must not interpret arbitrary browser input as a
host-control message.

The authenticated HTTP dispatcher preserves validated wire header pairs directly
through `PreviewServer.request` without constructing a DOM `Request` or
`Response`, so `Origin`, `Cookie`, and repeated `Set-Cookie` fields survive a
browser-owned relay. Public `relay.fetch` uses ordinary DOM `Request` and
`Response` objects and their header guards. Native adapters must consume raw
`head.headers` as pairs.

## Upgrade Origin translation

Upgrades use the guest authority `localhost:<target port>` for `Host`. An exact
`Origin` lookup in the live host bindings (same router for `PreviewRouter`, or
the caller-supplied `originPort` callback for direct `createPreviewHostRelay`)
supplies the source port, so `Origin` becomes `http://localhost:<source port>`.
A same-owner sibling keeps its own port. The lookup never normalizes `Origin` or
derives a port from a header. HTTP `Host` and `Origin` retain their public
values.

| Socket input                                                                | Relay behavior before connecting         |
| --------------------------------------------------------------------------- | ---------------------------------------- |
| Exact target Origin                                                         | Translate to the target's guest origin   |
| Live same-router sibling Origin                                             | Translate to that sibling's guest origin |
| No Origin                                                                   | Keep Origin absent                       |
| Foreign, cross-owner, closed, unregistered, or replaced Origin              | Reject                                   |
| `null`, guest-shaped Origin, or non-exact spelling such as a trailing slash | Reject                                   |
| Duplicate Host or Origin pairs, invalid header syntax, or invalid method    | Reject                                   |

Other upgrade header pairs retain their case, order, and values, including
`Connection` and `Upgrade`. Rejection emits an error without acceptance or a
virtual connection. Unregister, rebind, and source closure affect the next
lookup. Retiring a source binding does not close sockets already admitted to
another target.

The host maps initial navigation, nested routes, assets, and browser reload by
origin to the same authenticated grant. It must not depend on a previous
`clientId`, pathname prefix, opener, or browser-supplied owner or port. Private
access, CSP, COOP/COEP, cross-origin isolation, host transport authentication,
and disconnect revocation remain host policy. Host disconnect must abort the
binding lifetime.

## Service worker activation helper

`@waffle-os/runtime/preview` exports `activated(registration)` for consumer
preview-origin service workers and engine workers. It awaits activation when a
registration has an `installing` or `waiting` worker and resolves immediately
when a non-redundant worker already occupies the `active` slot, avoiding a
WebKit hang where a concurrent `register()` call returns an active worker whose
`state` remains `"installing"` and never fires `statechange`.
