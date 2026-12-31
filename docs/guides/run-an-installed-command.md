# Run an installed Wasm command

Call `runtime.run` to run an installed program and collect its output.
Use `runtime.spawn` when you need a handle for sending signals while the command runs.

Install a compatible `cat` at `/usr/bin/cat` using
[the package guide](install-program-packages.md). Add Waffle's plugin to your Vite config.
It configures the worker build and sends the isolation headers in dev and preview.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

```ts
import type { Runtime } from "@waffle-os/runtime";

async function copyLine(runtime: Runtime): Promise<string> {
  const { exit, stdout } = await runtime.run("/usr/bin/cat", [], {
    stdin: new TextEncoder().encode("hello from cat\n"),
    deadlineMs: 10_000,
  });
  if (exit?.kind !== "exited" || exit.code !== 0 || stdout.truncated)
    throw new Error("cat did not copy the full line");
  return new TextDecoder().decode(stdout.bytes);
}

const line = await copyLine(runtime);
```

`line` contains `"hello from cat\n"`. Use the same runtime for later commands. Its owner calls
`runtime.dispose()` when the page no longer needs it.

## Inputs and authority

Pass an absolute executable path. Waffle prepends it to `args`. `cwd` defaults to `/`, and `env` defaults to an empty record. Waffle snapshots
the arguments, environment, and input bytes at the call.

The command gets a root preopen on the runtime filesystem and inherits the selected standard descriptors. Omitted stdin reads as
EOF. To leave a descriptor unbound, pass `"closed"` for that descriptor.

A command can run an [executable file](../programs.md#run-a-file) or an installed program.
Use a [program adapter](program-adapters.md) for extra JavaScript imports.

### Find the first process

`spawn()` returns before the kernel assigns a process ID. Use `await command.pid`
to get the first process's number while it runs or after it exits. The number
stays the same across `exec`. The kernel can reuse it later, so send signals
through the command handle.

If the command stops or fails before it gets a process, `await command.pid`
returns `undefined`. A process can get a PID and still fail to load its
executable. Check `command.result` for the outcome.

### When the first process ends

By default a command waits for every descendant, so a first process that exits while a child
still runs leaves `result` pending. Pass `onLeaderExit: "stop"` to stop the rest of the tree as
`kill()` would once the first process has its outcome. The result keeps that outcome and reports
no `stopRequested`. Use it for a supervisor whose children are useless without it.

## Output and completion

Captured stdout and stderr, and stdin when it reads end of file, are pipes, so `isatty` is false
in the command, as on Unix. Pass `terminal: true` to present them as a terminal instead.

Waffle captures the first 64 KiB of stdout and stderr by default. Set `limitBytes` on either
output to change its cap. A zero cap discards capture. Each output reports `truncated` separately
from the exit result. An optional synchronous `onChunk` callback receives owned chunks as they
arrive, including bytes past the capture cap. For stdin streams, Waffle pulls one chunk at a
time and cancels the stream if stdin closes before it finishes. The stream stays locked after the
command ends, so pass a new one to each command.

The result preserves the leader's `exited`, `signaled`, or `start-failed` outcome.
`command.signal(n)` signals the initial process group. `command.kill()` and signal 9 stop the
command's process tree. `deadlineMs` requests that same stop when the elapsed time expires.
The first stop request is reported as `stopRequested`. If it wins before reserving the
leader, `exit` is `null`.

`kill()` returns the same promise as `result`. The promise waits for the command tree and drains output.
Setup errors, stream failures and disposal during a command can reject it.
A guest that fails to start normally reports [a result](../process-observation.md).
