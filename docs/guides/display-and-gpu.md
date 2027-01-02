# Present pixels and WebGPU frames

The page assigns canvases to Waffle. One display Worker presents software
buffers and replays guest WebGPU commands. It uses WebGL2 for software frames
and falls back to Canvas 2D when WebGL2 is unavailable. The application or OS
compositor decides window placement, input routing and when to publish a frame.
A [Wayland client](../sdk/wayland.md) still needs a compositor.

## Show a software frame

Start with an unused HTML canvas. Waffle transfers control to an
`OffscreenCanvas` when it attaches the surface. Leave the canvas context
unopened. The display Worker is one of the runtime's own files. If your bundler
doesn't make those, [build them yourself](bundlers.md#without-vite).

```ts
const display = await runtime.display();
const surface = display.createSurface(canvas);
const width = 320;
const height = 200;
const pixels = new Uint32Array(width * height);
pixels.fill(0x00336699);
await surface.presentShm({
  width,
  height,
  format: display.formats.Xrgb8888,
  pixels: pixels.buffer,
});
```

`presentShm` transfers the `ArrayBuffer`. Allocate a fresh buffer for the
next frame. Both `xrgb8888` and `argb8888` use four bytes per pixel.
`stride` defaults to `width * 4` bytes. Supply `damage` for rectangles in
a full buffer or `packedRects` with a byte offset and stride per rectangle
for pixels already in the buffer. When a program draws into a file, the page can
[read only the changed rectangles](shared-memory-files.md#read-changed-rectangles).
If the presenter reports `full-refresh-required`, resend the whole image.

## Publish several surfaces together

Group related updates under a positive integer and increase the revision
number on every submission to that group. For example, with fresh frames
for the window and its title bar, submit both in one call.

```ts
const result = await display.stageRevision(1, 1, [
  { surface, frame: windowFrame },
  { surface: titleBar, frame: titleFrame },
]);
if (!result.applied) console.log("Displayed revision", result.latchedRevision);
```

The Worker prepares bitmaps. On a page animation frame, Waffle selects at
most one ready revision per group. A newer revision can supersede yours.
The promise reports which revision the Worker installed. `surface.unmap()`
clears visible pixels and releases retained texture storage. Call
`surface.dispose()` when removing the canvas.

## Give a command GPU access

Pass a graphics session to `run`, `spawn` or `boot`. A session given to `boot` is for process 1 and
what it starts. In this example, the application
supplies `windows.register` to track clients by PID and image generation.

```ts
const graphics = display.createGraphicsSession((client) => {
  windows.register(client.pid, client.generation, client);
});
try {
  await runtime.spawn("/bin/editor", [], { graphics }).result;
} finally {
  graphics.revoke();
}
```

The first program of a process has generation 1, and each exec adds one. A
[local listener](../unix-sockets.md) reports the same numbers, so you can tell which client on
a socket belongs to which windows. A forked child that hasn't called exec has 0 here, and the
listener leaves `generation` out for it.

The program opens a connection on first use, and all its threads share it. What it
starts can open connections too, so a shell can pass the session to a child without
opening one itself. Exec ends the previous program's connection. Revoking the session
ends all of its connections and aborts each client's `signal`.

A program that brings [JavaScript of its own](program-adapters.md) can't open a connection
itself, and `open` answers `ENODEV` there. The programs that it starts can.

A program can use its connection before the page has heard of it. If it ends or execs before
that, the callback isn't called for this connection.

A program that links WebGPU also runs without a session, so one binary can serve
both headless and windowed use. Its `runtime_gpu.open` returns `-ENODEV`.

1. In the window manager, call `const binding = await client.bind(surface, 1)`.
   Give the guest `binding.id` for its connection. Use a positive resize
   generation and `await binding.dispose()` before rebinding after a resize.
2. A surface configured with `fifo` holds one frame. While it is pending, acquisition
   returns `timeout`. Release that result handle and retry on `frame-credit`.
   With `mailbox`, a newer frame replaces the one that waits instead, and `timeout` only comes
   while 64 earlier frames still owe their `frame-credit`.
   Other surfaces can continue.
3. For a positive present ticket, call `await binding.commit(ticket)` to
   publish the image or `await binding.abandon(ticket)` to discard it.
   Commit resolves after publication. With `mailbox` it also resolves once the frame was replaced,
   or is valid and a newer one was presented after it.
   Commit or abandon every positive ticket. A zero ticket needs no action.
   If you wait for each commit before sending the next, commit in presentation order.
   On a hidden page the newest commit can wait for a frame tick and block older tickets
   from returning their credits.

See the [WebGPU ABI](../host-abi.md#webgpu-presentation) for ticket encoding and limits.
