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
- Keep the grant until `await shell.settled` resolves. The leader must read `local.output`
  through EOF, cancel the stream so Waffle drains it, or close `local`. Calling
  `local.closeAndDrain()` alone leaves the output for the page to read.
- The ten-second wait starts when the leader observes EOF or closes `local`. Without views,
  `settled` resolves then. Otherwise it resolves when every view has queued its final frames
  or detached, or when the ten seconds run out. It never rejects. The app can read the
  queued frames later.
- Closing `local` closes the terminal. A view's `close()` detaches only that view. The view gets the
  terminal again with the next `serve`, or when its page has been hidden and is shown again.

`RemoteTerminal.output` carries frames. The leader's `local.output` carries raw bytes.
A view can call `write`, `writable()`, `resize`, `close` and `closeAndDrain`. `readOnly` is set for a grant with
`writable: false`, whose `write` accepts nothing. `view.terminals` changes as the page grants,
removes or closes terminals, and `onTerminalsChange` hears each new list.

### Size

`shareTerminal` decides the terminal's size, as tmux does. The page's own UI starts in charge.
Each party can record its size with `resize`. When the PTY accepts the first byte of a party's
input, that party takes control. A blocked write leaves the size alone. When the active party
leaves, control returns to the previous typist. So the page calls `local.resize` when its UI
attaches. Without that there is no size to return to.

Set `local.onSize` before the first `local.resize(cols, rows)`. It receives `{ at, cols, rows,
generation }` each time the effective size changes, including when another tab types. Apply
the size after the first `at` bytes of `local.output` and before the next byte. The count starts
at zero. Each resize increments `generation`, even if no output separates two resizes.
Waffle keeps up to 4,096 grids. If a view falls behind that history, it starts afresh.
The initial grid is 80 by 24 at generation zero. Tell the share the actual starting grid before
reading output.

Send keystrokes through `local.write(bytes)` and terminal emulator responses, such as cursor
position and focus reports, through `local.reply(bytes)`. Only the local emulator should answer
queries. Replies leave size control with the last typist. Both methods return the number of bytes
accepted. Retry the remaining bytes, waiting for `local.writable()` whenever the count is zero.

### Restore a full-screen program

A screen can depend on bytes that no longer fit in the output buffer. For example, an editor
may have switched to the alternate screen minutes ago. To share that screen, give the leader
a checkpoint provider and pass the same `terminalFormat` to `joinWorkspace` on pages that can
read its state. Use a format string that identifies compatible emulator builds.

```ts
const presence = joinWorkspace(workspace, { start, terminalFormat: format })
const shell = shareTerminal(boot.console, {
  checkpoint: {
    format,
    async capture({ signal, maxBytes }) {
      // Serialize between writes, after the emulator has parsed all its pending input.
      return emulator.betweenWrites(signal, () => {
        const state = emulator.serialize()
        if (state.byteLength > maxBytes) return undefined
        return { state, at: parsedBytes, cols, rows, generation }
      })
    },
  },
})
```

Here `betweenWrites` belongs to the app. Pause new writes and resizes, wait for pending writes
to finish, then capture the state, byte count and grid together. Count bytes the emulator parsed,
including partial characters or commands that its state preserves. If it can't save partial input,
decline the capture. Resume delivery even on failure. A hidden page may never draw another frame,
so capture without waiting for paint.

The grant covers the emulator's history as well as both screens. Waffle passes the opaque
state to the requesting views and keeps no copy for later joins. Concurrent requests share
one capture. Stop work when `signal` aborts. A state must contain at least one byte and at most 16 MiB,
independent of `scrollbackBytes`. Even an empty format string matches the same string.

### Slow and hidden views

Read `RemoteTerminal.output` in order. Each `TerminalFrame` starts at byte `at` and gives
the `cols`, `rows` and `generation` in force there. Apply the grid before writing `bytes`,
which can be empty when only the size changes.

A single answer may contain several frames. Only its last frame has `isCurrent: true`.
After applying it, the view has all the output and size changes that existed when the
leader answered. Earlier frames have `isCurrent: false` and the next frame is already
available. This holds for starts, ordinary reads, recovery and final output. If the
terminal ends with nothing left to send, the stream closes without another frame.

After a start, wait for `isCurrent` before enabling keys. A later frame in the same
answer can still change how the emulator encodes a key or paste. An idle terminal can
send a single current frame with no bytes. Waiting for one more read could then block
until the next output or resize.

```ts
const reader = remote.output.getReader()
for (;;) {
  const { value: frame, done } = await reader.read()
  if (done) break
  if (frame.state) await screen.restore(frame.state, frame.cols, frame.rows)
  else if (frame.isCut) await screen.startBlank(frame.cols, frame.rows)
  else await screen.resize(frame.cols, frame.rows)
  await screen.write(frame.bytes)
}
```

On first read or after a gap, replace the old emulator with the restored one or a blank
screen. Discard pending work from the old emulator. A state frame contains the matching
`format`. Its `bytes` start exactly where the state ends. Only the leader answers terminal queries.

A frame with `isCut: true` means the view starts from retained output. This happens without a
matching provider, if capture fails or declines, if the state is too large or stale, or if the
view requests a cut two seconds after receiving the leader's capture notice. A frozen leader
can send the notice or answer the request only after it resumes. Until the answer arrives,
the read stays pending. A new view has no screen yet and a lagging view keeps its last screen.

When the beginning is missing, replay starts after the first retained line feed, at the first
escape if no line ends, or at the last character. This is a best effort. The last character
can be part of a truncated escape sequence. A full-screen app may be missing earlier modes
or history.

During normal output a view pulls only when its reader asks for more. The terminal keeps
running while a view is slow or hidden. A returning view resumes at the last byte and size it received, unless
it needs a fresh start. When the terminal ends, an attached view gets the final frames
even without a pending read. If the terminal ends while the view is hidden and disconnected,
the view misses the final output. When shown again, its stream fails with `Errno.EACCES`
even if the leader kept the grant.

A view can have 16 KiB of input in flight. `write` returns how many bytes it took, or zero
when full. Accepted keys still reach the terminal if the tab hides. Wait for `writable()`
before sending the rest of a paste.

### When a terminal leaves the list

Keep the reader running when `onTerminalsChange` reports a removal. Input has stopped
and `writable()` rejects. The stream already tells the reader how to finish.

- At ordinary EOF, the reader still gets every queued frame. `reader.closed` resolves
  after the last one is read. Closing the terminal locally or disconnecting the view
  also closes the stream without discarding queued frames.
- If the leader revokes the grant or changes its permissions, the stream fails with
  `VfsErrnoError` and `errno === Errno.EACCES`. This includes leaving an ended terminal
  out of a grant list or reaching the ten-second deadline before the leader sends the
  final answer. Once the leader sends that answer, it stays valid. A suspended view
  receives its final frames and a normal end on resuming, even after the deadline or
  a later withdrawal.
- If the leader leaves or loses its lease, the stream fails with `Errno.EPIPE`.

Both errors discard unread frames and reject `reader.closed` right away, even while
the app is applying an earlier frame. Handle that rejection as well as failed reads.
Cancelling the reader on every removal would discard ordinary final output.

## Serve followers

The leader page serves its followers on each lease. `serve` calls the supplied function with
each follower view's id to get its grants. Changes to the grants apply one after another.
Each call updates every attached view. It adds newly granted terminals, removes revoked ones
and replaces terminals whose `writable` flag changed. An unchanged grant lets a view finish
reading a terminal's final output. When a view closes a terminal, loses its grant or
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
- **Hidden pages.** A hidden follower stops ordinary pulls and `write` accepts nothing.
  While previously accepted keys keep the channel open, the view can still request a cut
  after a timeout or ask for final output. Once those keys reach the terminal, the view
  disconnects and its size no longer counts. It resumes when shown.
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
