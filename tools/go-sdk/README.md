# Go programs with real file rights

Go can build for WASI, and Waffle runs what it builds. But Go's own library for WASI
makes rights up: `os.Stat` reports 0700 for every folder and 0600 for every file,
`os.Chmod` does nothing and says that it worked, and `umask` is always 0. It also takes the
current folder from `PWD`, whether that is right or not, and every time is in UTC. A formatter
that rewrites a file with mode 755 takes its execute bits away.

This SDK builds Go programs that see and keep the rights that the kernel has, and that start
as on Linux.

- The compiler, the linker and the rest of the toolchain are the official Go 1.27.5 from
  go.dev, checked by SHA-256.
- The program is compiled from its unchanged source.
- Six files of Go's standard library are replaced by ours while Go compiles, with Go's
  own `-overlay` flag. [`library.patch`](library.patch) is the whole difference.

So a program that this SDK builds contains our changes to Go's library, the way a C
program for Waffle contains our C library. Go's sources and that patch have
[Go's license](LICENSE).

## Build a program

In a checkout, with Bun and Git installed:

```sh
bun tools/go-sdk/go.ts build -o tool.wasm ./cmd/tool
```

`go.ts` takes what `go` takes. The first run unpacks Go into `.build/go-sdk`.

Elsewhere, `@waffle-os/runtime/tooling` exports the same functions:

```ts
import { execFileSync } from "node:child_process"
import { goBuildEnvironment, installGo } from "@waffle-os/runtime/tooling"

const sdk = await installGo({ directory: ".cache/go" })
execFileSync("go", ["build", "-o", "tool.wasm", "./cmd/tool"], {
  cwd: "path/to/source",
  env: goBuildEnvironment(sdk),
})
```

- `installGo` downloads the pinned Go once. A build without network passes its own copy of
  `goArchive()` as `archive`.
- `overlayGo` prepares the overlay for a Go that is there already.
- `goBuildEnvironment` returns the variables for `go`, also for a `go` that a Makefile
  starts. `GOFLAGS`, `GOCACHE`, `GOMODCACHE` and `GOPROXY` of the caller stay.

Both check the version of Go and the SHA-256 of the six originals. The build stops when
one differs, so a changed original can't be replaced by accident.

`goBuildEnvironment` leaves DWARF out and keeps the names of functions, because
`stageProgram` needs the names. Don't add `-ldflags=-s`.

To make sure that a program was built with the overlay, let `stageProgram` ask for the
import that only the overlay adds:
`requiredImports: ["runtime_fs.path_filestat_ext"]`. A program that never looks at a file doesn't
have it.

### Memory

`stageProgram` lets a program have 256 MiB at most. Go collects garbage late, so a program can need
far more than the data that it works with. Give it Go's own maximum:

```ts
import { GO_MAXIMUM_PAGES, stageProgram } from "@waffle-os/runtime/tooling"

stageProgram("tool.wasm", "dist/tool.wasm", { privateMaximumPages: GO_MAXIMUM_PAGES })
```

That is 3.75 GiB. A program starts as small as before, and a browser reserves nothing for the
maximum. A program that reaches it, or that the browser gives no more, ends with Go's own
`fatal error: out of memory`.

## What works

| In Go                                                                             | Asks the kernel to                                       |
| --------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `os.Stat`, `os.Lstat`, `File.Stat`, `Root.Stat`                                   | tell the mode, with set-user-ID, set-group-ID and sticky |
| `os.Chmod`, `File.Chmod`, `Root.Chmod`                                            | change the mode                                          |
| `os.OpenFile`, `os.WriteFile`, `os.Mkdir`, `os.MkdirAll`, `os.CreateTemp`, `Root` | create with that mode, less the process's `umask`        |
| `syscall.Umask`                                                                   | change the `umask` and return the former one             |
| `os.Getwd`, `os.Chdir`                                                            | name the current folder, and change it                   |
| `time.Local`, `time.LoadLocation`                                                 | read `/etc/localtime` and the files of the time zones    |

A call that the kernel refuses returns the kernel's error.

Every file belongs to user 1000 and group 1000, as in Waffle's C library. `os.Getuid`,
`os.Getgid`, `os.Geteuid` and `os.Getegid` say 1000 too, and `os.Getgroups` says that this is the
only group. Go's own library for WASI says 1.

Every path goes to the kernel as the program wrote it. Go's own library for WASI takes `..` out
of the text first, so `os.Chmod("link/../file", 0o600)` would change another file than on Linux.

The current folder is the kernel's too, and a program needs no `PWD`. As on Linux, `os.Getwd` returns
`PWD` when that names the current folder, through a link for example, and the kernel's name
otherwise. A relative path starts at the folder itself and not at its name. So it stays right when
another program moves the folder, and it works when a folder above may not be searched. Opening a
file is the exception, [see below](#what-doesnt).

A program may start with its standard input, output or error closed, as after `2>&-` in a shell. It
opens `/dev/null` for each of them, as Go does on Linux. Without that, the next file that it opens
becomes its standard error, and a warning ends up in the user's file.

Time zones are Go's own code for Unix. `TZ` names a zone or a file of one. When `TZ` isn't set,
`/etc/localtime` counts, which Waffle links to the zone of the page. An empty or unknown `TZ` is UTC.
`ZONEINFO` can name a folder with other zones. As on Linux, Go reads no rules in `TZ`, so
`CET-1CEST,M3.5.0,M10.5.0/3` is UTC too.

## What doesn't

These programs are still WASI programs (`GOOS=wasip1`), and the SDK changes nothing
except for rights, `umask`, paths, the current folder, closed descriptors and time zones:

- `os.Chown`, `os.Lchown`, `File.Chown` and `Root.Chown` fail with `ENOSYS`. The kernel has
  no call that changes an owner.
- Everything that opens a file or a folder (`os.Open`, `os.Create`, `os.ReadFile`, `os.WriteFile`,
  `os.ReadDir`, `os.OpenRoot`, `os.RemoveAll`) asks for the name of the current folder first and
  then opens the whole path. This is Go's own code for WASI. With a relative path it differs from
  Linux in four cases:
  - It fails with `EACCES` when a folder above the current one may not be searched.
  - It fails with `ENAMETOOLONG` when the whole path is longer than about 4,096 bytes.
  - It fails with `ENOENT` when the current folder has been removed, also for `.` and `..`.
  - While another program moves the current folder and gives its name to another one, the file can
    be opened or created in that other folder. Once the move is over, the path is right again.
- `File.Chdir` changes to the path that the folder was opened with. When the folder has moved
  since, that is another folder or none.
- `os/exec`, `os.Pipe` and `os.StartProcess` fail. A program can't start another one.
- `os/signal` gets no signals. A signal that ends a process does end it.
- Goroutines work, all on one thread. Nothing runs at the same time.
- Go connects to nothing: `net` has no real sockets on WASI.
- A program that doesn't compile with `GOOS=wasip1` doesn't compile here either.

Programs that need these want a Go for Waffle with its own `GOOS`, which this is not.

## Tests

```sh
bun test tools/go-sdk/sdk.test.ts   # the checks above, without a toolchain
bun run test:go-sdk                 # builds and runs programs
```

`test:go-sdk` runs three programs with the overlay and without it, and compares their output with
recordings from Linux: [one that uses every call about rights](tests/rights/main.go),
[one that starts with a missing, an old and a wrong `PWD`](tests/folder/main.go) and then changes,
moves and removes its folder, and
[one that works where the path of its folder doesn't lead](tests/relative/main.go). A fourth one
[starts with closed descriptors and in several time zones](tests/start/main.go). It then runs
Go's own tests of `os`, `syscall`, `internal/syscall/unix` and `io/fs`. [`go-tests.patch`](tests/go-tests.patch) takes out the lines that skip the tests of
rights and paths on WASI.

## Take a new version of Go

1. Put the version and the SHA-256 of its archives from <https://go.dev/dl/?mode=json&include=all>
   into `GO_PIN` in [`sdk.ts`](sdk.ts).
2. Run `bun tools/go-sdk/go.ts version`. It stops at an original that changed and says which.
3. Read what changed. Update `library.patch` where it no longer applies, then the SHA-256
   of the originals.
4. Update `tests/go-tests.patch` the same way. On Linux, `GO_SDK_RECORD=1 bun run test:go-sdk`
   records the four programs again with the new Go. Look at what changed, then run both tests.
