# Share a directory with a Worker or iframe

Keep the runtime in the page that created it. Give a file viewer a
`MessagePort` for the directory it needs. The viewer can read files without
receiving the page's command launcher, mount manager or workspace controls.

## Send the grant

Suppose `/reports` contains `latest.txt` and `viewer` is a Worker you started.
The page chooses the root and the access mode before handing over the port.

```ts
import type { RuntimeViewGrants } from "@waffle-os/runtime";

const root = await runtime.filesystem.root("/reports");
const grants: RuntimeViewGrants = { filesystem: { root, writable: false } };
const port = runtime.createViewPort(grants);
viewer.postMessage({ port }, [port]);
```

For an iframe, send the same message and transfer list with
`frame.contentWindow!.postMessage({ port }, viewerOrigin, [port])`. Use the
intended viewer's exact origin. Check the sender's origin and window before
accepting a port in a frame. Treat the port itself as access to the grant.

## Read through the view

In the Worker, connect once and use paths relative to the granted directory.

```ts
import { connectRuntimeView } from "@waffle-os/runtime";

self.onmessage = async ({ data }) => {
  const view = await connectRuntimeView(data.port);
  try {
    if (!view.filesystem) throw new Error("Missing reports directory");
    const file = await view.filesystem.readFile("latest.txt");
    console.log(new TextDecoder().decode(file.bytes));
  } finally {
    view.disconnect();
  }
};
```

The page closes its own root with `await root.close()` when the viewer
finishes. Disposing the runtime revokes its views. A refused connection
rejects with `EACCES`.

## What crosses the port

- `RuntimeView.filesystem` is optional. It preserves the [root's path restrictions](../vfs.md#rooted-filesystems).
  Use `stat`, `readFile` and `readdir`. A remote listing returns at most one
  page, with a default limit of 256 entries.
- A writable grant also exposes `mkdir` and `unlink` through the public view.
  A read-only grant rejects mutations with `EROFS`. Operations such as
  `open`, `watch`, `rename` and `stageFile` fail with `ENOTSUP`.
- `terminals` and `surfaces` take arrays of `TerminalCapability` and
  `SurfaceCapability`. Each entry in the returned view carries only a string
  `id`. Keep [PTY I/O](terminals.md) and [canvas presentation](display-and-gpu.md)
  with their owners. Receiving an ID gives the viewer no `write` or `presentShm` method.
