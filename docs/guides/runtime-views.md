# Share a runtime with a view

Keep the runtime in the page that created it. A view borrows the parts you grant: a directory, the
runtime's terminals, surface ids. It never receives the page's command launcher, mount manager or
workspace controls.

A view reaches the runtime one of two ways:

- **A port**, for a Worker, an iframe or another document the page scripts:
  `runtime.createViewPort(grants)`, then `connectRuntimeView(port)` on the other side.
- **A follower page** of the same workspace, through [workspace presence](../storage.md#workspace-presence):
  the leader's `lease.serve(grants)`, and the follower's `presence.view`. Pages share no memory, so a
  follower's view carries terminals and state, never a filesystem.

## Send the grant

Suppose `/reports` contains `latest.txt` and `viewer` is a Worker you started.
The page chooses the root and the access mode before handing over the port.

```ts
import type { RuntimeViewGrants } from "@waffle-os/runtime"

const root = await runtime.filesystem.root("/reports")
const grants: RuntimeViewGrants = { filesystem: { root, writable: false } }
const port = runtime.createViewPort(grants)
viewer.postMessage({ port }, [port])
```

For an iframe, send the same message and transfer list with
`frame.contentWindow!.postMessage({ port }, viewerOrigin, [port])`. Use the
intended viewer's exact origin. Check the sender's origin and window before
accepting a port in a frame. Treat the port itself as access to the grant.

## Read through the view

In the Worker, connect once and use paths relative to the granted directory.

```ts
import { connectRuntimeView } from "@waffle-os/runtime"

self.onmessage = async ({ data }) => {
  const view = await connectRuntimeView(data.port)
  try {
    if (!view.filesystem) throw new Error("Missing reports directory")
    const file = await view.filesystem.readFile("latest.txt")
    console.log(new TextDecoder().decode(file.bytes))
  } finally {
    view.disconnect()
  }
}
```

The page closes its own root with `await root.close()` when the viewer
finishes. Disposing the runtime revokes its views. A refused connection
rejects with `EACCES`. The filesystem ends with its view, whichever side ends
it: a viewer that disconnects or is revoked loses the directory in the runtime
too, even if it kept the port.

## Share a terminal

A terminal has one output reader. `shareTerminal` from `@waffle-os/runtime/workspaces` takes it, and
the page's own UI attaches to `local` instead of the terminal:

```ts
import { shareTerminal } from "@waffle-os/runtime/workspaces"

const shell = shareTerminal(boot.console, { title: "console" })
terminalUi.attach(shell.local)
presence.lease?.serve(() => ({ terminals: [{ terminal: shell, writable: true }] }))
```

- Reads of `local.output` pace the terminal, as reads of the terminal itself did. If the page
  cancels `local.output`, the share keeps reading for its views. If the terminal fails, the
  local read rejects with the original error and the views end. A cancelled reader stays closed.
- `scrollbackBytes` (default 64 KiB, at most 16 MiB) is how much recent output is kept for a view that
  comes later. Once a view has shown the terminal, at least 1 MiB is kept.
- Closing `local` closes the terminal. A view's `close()` detaches only that view. The view gets the
  terminal again with the next `serve`, or when its page has been hidden and is shown again.

A view's terminals are `RemoteTerminal`s, with the shape a terminal UI attaches to: `output`,
`write`, `writable()`, `resize`, `close` and `closeAndDrain`. `readOnly` is set for a grant with
`writable: false`, whose `write` accepts nothing. `view.terminals` changes as the page grants,
removes or closes terminals, and `onTerminalsChange` hears each new list.

### Size

`shareTerminal` decides the terminal's size, as tmux does. The page's own UI starts in charge.
Each party can record its size with `resize`. When the PTY accepts the first byte of a party's
input, that party takes control. A blocked write leaves the size alone. When the active party
leaves, control returns to the previous typist. So the page calls `local.resize` when its UI
attaches. Without that there is no size to return to.

Send keystrokes through `local.write(bytes)` and terminal emulator responses, such as cursor
position and focus reports, through `local.reply(bytes)`. Only the local emulator should answer
queries. Replies leave size control with the last typist. Both methods return the number of bytes
accepted. Retry the remaining bytes, waiting for `local.writable()` whenever the count is zero.

### Slow and hidden views

A view asks for what comes after the last byte it has seen, each time its reader wants more. The
page that shares the terminal answers from what it has kept, and the terminal never waits for a view.

- **Output.** A view that has missed more than is kept starts anew: it gets `ESC c`, then the kept
  output from just after its first line feed, or from its first escape sequence if no line ends, or
  only the last character if there is neither. So a screen never starts inside a character or a
  sequence. A new view starts the same way. Full-screen programs redraw on their next output.
- **Input.** A view has at most 16 KiB of input on its way to the terminal. `write` returns how many
  bytes it took, 0 when there is no room, and `writable()` resolves once there is some. What it took
  still reaches the terminal when the follower's page is hidden, and the rest of a paste waits in
  `writable()` until the page is shown.
- **The end.** When the terminal ends, a view that is slow still gets the rest of what is kept. One
  whose page is hidden doesn't: its output closes where it was once the page is shown.

## Serve followers

The leader page serves its followers on each lease. `serve` takes a function, called with each
follower view's id, that answers that view's grants. Calling `serve` again grants every attached
view anew: terminals it no longer grants are removed, new ones are added, and a terminal whose
`writable` changed is removed and added again. When a view closes a terminal, loses its grant or
goes away, the terminal keeps the bytes it already accepted, and the rest of that view's input is
dropped. If the function throws, or grants a terminal that `shareTerminal` did not make or the same
one twice, that view shows nothing and the leader's page gets an `error` event.

`publish` sends a small JSON state to every follower view now and to each later one.

```ts
presence.onChange = () => {
  presence.lease?.serve(() => ({ terminals: [{ terminal: shell, writable: true }] }))
  presence.lease?.publish({ windows: openWindows() })
}
```

A follower reads `presence.view`. It is defined while the page follows a leader of its own Waffle
revision, and stays the same object while it follows that leader. `view.state` and
`onStateChange` carry what the leader published.

- **Attaching.** The view asks for terminals while the leader serves some and the follower page is
  visible. It opens its own `BroadcastChannel` and takes a Web Lock first, which tells the leader
  when the follower's page is gone, however it ended.
- **Hidden pages.** A hidden follower asks for no output and `write` accepts nothing. Once the
  terminal has taken the input that was on its way, the follower's size no longer counts. The
  terminals stay in the list and go on once the page is shown.
- **Ending.** The leader's terminals end in every follower when it parks, loses its workspace or
  leaves, and `onTerminalsChange` hears an empty list. Call `serve` again on the new lease.

## What crosses the port

- `RuntimeView.filesystem` is optional. It preserves the [root's path restrictions](../vfs.md#rooted-filesystems).
  Use `stat`, `readFile` and `readdir`. A remote listing returns at most one
  page, with a default limit of 256 entries.
- A writable grant also exposes `mkdir` and `unlink` through the public view.
  A read-only grant rejects mutations with `EROFS`. Operations such as
  `open`, `watch`, `rename` and `stageFile` fail with `ENOTSUP`.
- `terminals` take `{ terminal, writable }` grants of shared terminals and arrive as
  `RemoteTerminal`s.
- `surfaces` take `SurfaceCapability`s and arrive carrying only their string `id`. Keep
  [canvas presentation](display-and-gpu.md) with its owner. Receiving an id gives the viewer no
  `presentShm` method.
