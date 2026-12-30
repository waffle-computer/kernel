# Run Waffle on Node or Bun

On Node 26 and in Bun, `createRuntime()` works without a page and without any option. Files are in
memory, 512 MiB in all or [what you say](../storage.md#without-storage), and the runtime's Workers are
threads of the process.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { installPrograms } from "@waffle-os/runtime/programs";

const runtime = createRuntime();
try {
  await installPrograms(runtime, [
    {
      name: "greeting",
      programs: [{ path: "/usr/bin/greet", wasm: new URL("./greet.wasm", import.meta.url) }],
    },
  ]);
  await runtime.filesystem.writeFile("/work/name.txt", "Node\n");
  const { stdout, exit } = await runtime.run("/usr/bin/greet", ["/work/name.txt"]);
  console.log(new TextDecoder().decode(stdout.bytes), exit?.status);
} finally {
  await runtime.dispose();
}
```

A new runtime has no programs, not even a shell: install what you want to run. `wasm` may be the
address of a file on this computer or of a server. See
[Install program packages](install-program-packages.md).

`dispose()` settles when all threads of the runtime have ended. Then nothing of it is left, the
process can end by itself, and you can create the next runtime. Only one can be alive at a time.

Bun can't stop a thread that computes in WebAssembly and never looks for signals. Programs do look for
them: their build adds that, or the runtime when it loads them. If a thread is still there after
5 seconds, `dispose()` settles without it and tells the option `onError`. You can create the next
runtime then, but the thread keeps the process alive, so your script has to call `process.exit()`.
Node stops such a thread.

A thread can also end by itself, for example when it has no memory left. Its commands then end with the
status 137, the option `onError` gets an error, and
[another thread takes its place](../runtime-startup.md#what-a-start-waits-for).

`network().listenLocal()` gives you a `port`. Close it yourself after the listener: an open port can
keep the process alive.

What one of your listeners throws is printed, and the runtime goes on. In Bun such an error goes to the
process's `uncaughtException` listener. Without one, the process ends with status 1.

If you bundle your own code for Node or Bun, leave `@waffle-os/runtime` out of the bundle. Its
threads load their files from the installed package.

| Option | On Node and in Bun |
| --- | --- |
| `filesystem: { storage: "opfs" }` | Fails with `StorageUnavailableError`. Only a page has that storage. |
| `workers` | Fails with a `TypeError`. The runtime starts its own threads. |
| `files` | Fails with a `TypeError`. The runtime takes its files from the installed package. |

`runtime.display()` fails with a `TypeError` too: only a page has a display. A program that asks for the
graphics card gets `ENODEV`.

Release 0.0.212 needs `nodeWorkers()` instead. Its
[own version of this page](https://github.com/waffle-computer/kernel/blob/%40waffle-os/runtime%400.0.212/docs/guides/node-host.md)
shows how. `nodeWorkers()` and `waitStatus` are gone from this checkout: `dispose()` waits for the
threads, and the `exit` of a command has its `status`.

## Avoid long pauses under Bun

In Bun 1.4.4 and 1.4.5, one sleeping thread can block garbage collection in the
rest of the process ([oven-sh/bun#49314](https://github.com/oven-sh/bun/issues/49314)).
Waffle runs several Workers that are often asleep, so a guest start, a filesystem call or
your own code can pause until the sleeping thread wakes. Waffle's own tests paused
for 5 to 30 seconds. Nothing is lost: the work continues afterwards.

Until a Bun release has the fix, start your program with one marking thread:

```sh
BUN_JSC_numberOfGCMarkers=1 bun main.ts
```

Each collection of a large heap then takes longer. Node and browsers don't have this bug.

## Use a Linux directory

Release 0.0.212 can do what the rest of this page shows. In
[this checkout](../status.md#this-checkout-is-between-two-kernels), only programs can use the
directory. They can read and change it, and run what is in it. Calls of `runtime.filesystem` for a
path in it fail with `ENOTSUP`. To use the same files in your own code, use `node:fs`.

What a program changes is changed on the computer at once:

- New files belong to the user who runs your process and have the mode that the program asked for.
  A default ACL of their directory still counts, unless it takes away exactly what the umask of your
  process would. A file system without modes gives them its own. No program can set the setuid or
  setgid bit of a file there.
- A program can't rename or link a file from the directory to another one of its system, or back.
  That fails with `EXDEV`, as between two disks on Linux, and `mv` then copies the file.
- `linkat` ignores `AT_SYMLINK_FOLLOW` there: the link itself gets another name, not the file that
  it leads to.
- `flock` and `fcntl` lock files between the programs of one runtime. Other processes on the
  computer don't see those locks.
- Dates are exact to a microsecond. When a program sets only one date of a file, the other one is
  written again, and can move by less than that.
- `fcntl` can turn `O_APPEND` on or off only while the mode of the file lets the user who runs your
  process open it again. Otherwise it fails with `EACCES`.

A path never leads a program out of the directory. A link in it names a path of the programs'
system, not of the computer. Know this before you choose one:

- A file that is also linked from the directory can be read and changed, wherever its other names
  are.
- A program can leave links there that name paths of the computer, such as `/etc/passwd`. Programs
  don't get there through them, but your own code does when it opens them with `node:fs`.
- When another process moves a directory away while a program has it open, the program can still
  use it, and what is put into it later.
- Programs see the inode and device numbers of the computer, and how large and how full its disk is.
- Without `crossMounts`, other file systems that are mounted in the directory look empty. `stat`
  and `statvfs` still tell the owner, mode, dates, size, inode and number of links of their top
  directory, and how full they are. A single file that something is mounted on can't be opened or
  looked at with `stat` (`EACCES`).
- Directories in which upper and lower case are the same have not been tested.

Choose a directory whose contents the guest may read. The next example exposes
the current working directory at `/work`. Put it inside a `try` that disposes the runtime.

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
