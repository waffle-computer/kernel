# Present pixels and WebGPU frames

The page assigns canvases to Waffle. One display Worker presents software
buffers and replays guest WebGPU commands. It uses WebGL2 for software frames
and falls back to Canvas 2D when WebGL2 is unavailable. The application or OS
compositor decides window placement, input routing and when to publish a frame.
A [Wayland client](../sdk/wayland.md) still needs a compositor.

## Show a software frame

Start with an unused HTML canvas. Waffle transfers control to an
`OffscreenCanvas` when it attaches the surface. Leave the canvas context
unopened. If your bundler doesn't make the runtime's Workers, build the entry
`@waffle-os/runtime/workers/display` yourself and give its address as
`workers.display` when creating the runtime.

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
for [packed reads](shared-memory-files.md#read-changed-rectangles).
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

Pass a graphics session to the command. In this example, the application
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

An eligible single-threaded Preview 1 program importing `runtime_gpu` opens
a private connection on first use. A shell can pass eligibility to a child
without opening a GPU connection itself. Exec retires the previous image's
connection. Revoking the session closes its ports.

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

A host managing connections directly can use
`display.grant({ surfaces, gpu: true })`. To add a window on an open
connection, call `grant.bind(connection, surface, resizeGeneration)`
on the returned `DisplayGraphicsGrant`. The first argument is the numeric connection ID. Call
`grant.dispose()` and await `grant.retired()` on shutdown. See the
[WebGPU ABI](../host-abi.md#webgpu-presentation) for ticket encoding and limits.
