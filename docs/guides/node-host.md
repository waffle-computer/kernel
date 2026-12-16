# Run Waffle on Node

On Node 26, use the installed package's Worker factories. Each call to
`nodeWorkers()` tracks the filesystem, process owner, Preview 1 and notification
threads it starts through `node:worker_threads`. Under Bun the same factories
start Bun's own Workers.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { nodeWorkers } from "@waffle-os/runtime/adapter/node";

const workers = nodeWorkers();
const runtime = createRuntime({ filesystem: { storage: "memory" }, workers });
try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from node\n");
} finally {
  await runtime.dispose();
  await workers.exited();
}
```

`workers.running` counts live threads. Dispose the runtime first, then await
`workers.exited()` to join all threads started so far. Waiting for exit alone
doesn't request shutdown. The Node adapter uses memory storage. Supply the
factories even if your browser build normally resolves Worker URLs.

## Read a Linux directory

Choose a directory whose contents the guest may read. The next example exposes
the current working directory at `/work`. Put it inside the outer `try` above.

```ts
const mount = await runtime.mounts.mount({
  type: "host",
  at: "/work",
  hostPath: process.cwd(),
  readOnly: true,
  noexec: true,
});
try {
  const contents = await runtime.filesystem.readFile("/work/README.md");
  if (contents) console.log(new TextDecoder().decode(contents));
} finally {
  await runtime.mounts.unmount(mount.id);
}
```

Use an absolute `hostPath` and a mount point below the guest root.
Mounting at `/` fails with `EINVAL`. The driver requires Linux with procfs and
a supported filesystem such as ext4, XFS or tmpfs. Other platforms and the
generic filesystem Worker reject host mounts with `ENOTSUP`.

| Option | Effect |
| --- | --- |
| `readOnly: true` | Blocks writes. By default a guest write changes the real file on disk. |
| `noexec: true` | Blocks execution from the mount. Set it separately from `readOnly`. |
| `crossMounts: true` | Enters supported filesystems mounted below the host directory. By default these appear as empty read-only directories. |
| `owner: { uid, gid }` | Maps the Node process's own user and group IDs to guest IDs. Both default to 1000. |

## Give the same files a second name

Each filesystem kernel accepts one host directory. A second returns `EBUSY`
until the last reference to the first closes, even after a lazy detach.
While `/work` is mounted, bind a [rooted filesystem](../vfs.md#rooted-filesystems)
to an existing directory. A bind inherits the mount flags and can further restrict writes.

```ts
await runtime.filesystem.mkdirp("/input");
const source = await runtime.filesystem.root("/work");
try {
  const alias = await runtime.mounts.bind(source, "/input", { readOnly: true });
  try {
    console.log(await runtime.filesystem.stat("/input/README.md"));
  } finally {
    await runtime.mounts.unmount(alias.id);
  }
} finally {
  await source.close();
}
```

[Watches](../vfs.md#watches) report mutations through this runtime. Reread files
or list the directory after an external editor saves changes. Keep FIFOs and
[Unix socket paths](../unix-sockets.md) on tmpfs, for example under `/run`.
Creating either on a host mount fails with `EPERM`. Existing host FIFOs, sockets
and devices may appear in listings but cannot be opened as data files.
