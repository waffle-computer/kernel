# Observe a command

Use `runtime.spawn()` when you need output as it arrives or a way to stop a
command. The example expects [an installed command](guides/run-an-installed-command.md).

```ts
const decoder = new TextDecoder()
const command = runtime.spawn("/usr/bin/cat", [], {
  stdin: new TextEncoder().encode("one line\n"),
  stdout: {
    onChunk(bytes) {
      console.log(decoder.decode(bytes, { stream: true }))
    },
  },
  deadlineMs: 10_000,
})
const { exit, stopRequested, stdout } = await command.result
console.log(decoder.decode(), exit, stopRequested, stdout.truncated)
```

## Read the result

| `exit.kind` | What happened |
| --- | --- |
| `exited` | The first process exited. `code` and `status` hold its exit code. |
| `signaled` | A signal ended it. `code` is the signal number and `status` is 128 plus that number. |
| `start-failed` | The program could not start. `error` names the [failure](troubleshooting.md#a-spawn-ends-with-start-failed), `code` is the Linux errno and `status` is null. |

If a stop wins before the process starts, `exit` can be null. Check
`stopRequested` separately. It records the first request, `"kill"` or
`"deadline"`, even if the first process already exited.

The default is to wait for the whole tree. If a child keeps running after
its parent exits, the result stays pending. Set `onLeaderExit: "stop"` to
end those children and keep the parent's result. Disposal during a command
rejects the promise. Handle that separately from a failed guest exit.

## Start states

Use [startup stages](runtime-startup.md) for the runtime and
[program handles](guides/configure-program-loading.md#inspect-and-remove-programs)
for downloads. A loaded program may still be waiting for input or a child.
For a PTY, keep reading its output. A full queue can block the writer.

Inside a guest, inspect [processes and threads](reference/procfs-devfs.md)
through `/proc`. On the page, `runtime.sharedMemory.snapshot()` reports
[shared memory reservations](shared-memory.md) across the runtime.
It cannot tell you how much private memory a particular process uses.
