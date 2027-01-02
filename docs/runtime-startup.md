# Runtime startup and loading errors

## Filesystem startup

`createRuntime({ onStartupStage(stage, detail) {} })` reports filesystem startup on the page. It emits `opening` first. A persistent root then reports `lock-waiting` (only when another owner holds the workspace lock and startup waits for it, under `onBusy: "wait"` or a reload grace), `lock-acquired`, `storage-handoff` (once for each OPFS file a previous owner's handle still holds, with `detail` naming the file and the browser's error) and `storage-ready`. Startup ends with `ready` or `failed`, and no stage follows it, even a kernel report still on its way. Disposing the runtime during startup can end it without either stage. On failure, `detail` is the mapped error. An in-memory filesystem goes from `opening` straight to `ready`. `@waffle-os/runtime` exports the stages as `RuntimeStartupStage`, such as `RuntimeStartupStage.StorageReady`.

`runtime.filesystem.ready(signal)` resolves when the runtime has opened its filesystem and rejects on startup failure or abort. When the workspace's storage is lost during startup, `filesystem.onOwnershipLost` runs first; [Park a hidden page](storage.md#park-a-hidden-page) lists the reasons it reports and the startup failures that only reject `ready()`. The filesystem state reports startup and disposal status through `onStateChange`. Persistent storage records `lockGrantedAt` when readiness is reported. Dispose the runtime when finished. After a failed startup, `runtime.dispose()` still tears everything down and resolves: the startup error was already reported by `ready()` and `onStartupStage`, so disposal rejects only for a new teardown failure. A [broken kernel table](troubleshooting.md#broken-kernel-table) is the exception. It ends the runtime by itself, so there may be no `failed` stage, and `dispose()` rejects with the same error as `ready()`. Catch that where you clean up.

## What a start waits for

`createRuntime()` starts the disk Worker, if files are saved, and the first Worker for programs at once. Their scripts load while the page loads the rest of the runtime. The page also downloads the kernel, `kernel.wasm`, compiles it once and gives it to every Worker. A start that has to wait for another page's workspace ends the Worker for programs, and starts one again when it goes on. If one of these scripts fails to load before the start speaks to its Worker, the start asks for it once more. If it fails later, the start rejects.

A start gives up on what stays silent, and `ready()` then rejects. The limits don't count time in which the browser has stopped the page.

- **The server.** If it sends nothing for 20 seconds, for none of the programs, the error is a `RuntimeFileError` with the `reason` `UNREACHABLE` and the `url` of a file that is missing. A large file on a slow line may take longer, as long as pieces of it come.
- **The kernel.** If the server refuses `kernel.wasm`, the start rejects with a `RuntimeFileError` with the `reason` `REFUSED` and the HTTP status. If it sends another file, or a kernel that isn't of the same build as this page, the `reason` is `OTHER_VERSION`. The page can try again without a reload: `await runtime.dispose()` first, because a page has only one runtime at a time and the failed one still counts, and then call `createRuntime()`. That asks for the file again, past the browser's cache, which may have kept the refusal or the wrong file. If the page's Content Security Policy lets it compile no WebAssembly, the `reason` is `FORBIDDEN`, and [the policy has to change](guides/bundlers.md#content-security-policy).
- **The runtime's own script.** A build that splits files loads what starts the Workers only when a runtime starts. It has 20 seconds in all, because the browser doesn't tell of its pieces. The browser doesn't name it either, so the `url` of the error is that of the script that has asked for it. A page that tries again waits for the same request. Loading the page again makes a new one.
- **A Worker.** A browser that is short of memory can end one without telling the page. So a Worker that says nothing for 20 seconds is ended, and another one gets 40 seconds. If that one is silent too, or the first one can't be ended in that time, the start fails.
- **The disk.** It has 20 seconds to answer once the workspace is open. How long a start waits for a workspace that another page holds is up to `onBusy`, `reloadGraceMs` and `handoffTimeoutMs`.

A Worker that programs ask for later has the same limit. They share the others until another one comes.

A browser can also end a Worker later, while its programs run. The runtime notices that, and starts another one. The programs of the lost Worker end as if somebody had killed them, so a command ends with the status 137. Programs in other Workers go on, and files keep what was written.

The next Worker comes after a pause, because it could end the same way. The pause is the same after a Worker that could not be started. It is a quarter of a second at first and doubles each time, up to ten seconds. Once a Worker has lived for longer than that, the pause is short again. The runtime never stops trying while programs need a Worker. If there is no other one, commands wait until it is there.

`onError` gets an error that says which Worker was lost or why it could not be started. When several follow each other like this, it hears of the first one, and then once for each pause of ten seconds, with their number.

## Files that fail to load later

A build that splits files loads the code of two groups of calls after the start: the calls about files, such as `filesystem.readFile`, and everything that installs and loads programs. It is one piece. Its loading begins when a program has first printed something or has ended, because a first prompt needs none of it. A call that comes earlier begins it at once and waits. Startup packages also begin loading that code. The first command waits for their files. For packages added after startup, await `installPrograms()` or the collection call before starting a command. If the code fails to load, the call rejects with a `RuntimeFileError` and the next call tries again. `filesystem.root()` and `directoryHandle()` have such pieces of their own, and fail in the same way. A server that stays silent for 20 seconds counts as `UNREACHABLE`. The browser doesn't say why a script didn't come, so the runtime asks the server for each script that the browser has requested. If one is gone, or something else is in its place, the `reason` is `OTHER_VERSION`: somebody has mostly put a newer version of the app there, and the page has to be loaded again. If the server has them all, the connection has failed for a moment, and the runtime asks once more before the call fails with `UNREACHABLE`. `url` is the script at fault, or the one that has asked for it. A page that has to use files without a network, or while it is hidden, can make one such call early.

The runtime loads some of its files only when a program needs them. A failure can happen after `boot()` resolves. The first `fork` of a [prepared program](host-abi.md#continuation-fork) downloads the [copies of its functions](contributor/program-builds.md#make-the-copies-for-fork-in-the-build), or `wafflify.wasm` when its build made none. An init that forks to start its first shell does this during startup. The first [program with an adapter](guides/program-adapters.md) loads `kernel-lanes.wasm`. The first program that maps a file shared loads `exchange.wasm`. Each has rules of its own for trying again: for [`fork`](#a-file-for-fork), for [adapters](#a-file-for-programs-with-an-adapter) and for [mappings](#a-file-for-shared-mappings).

`createRuntime({ onError(error) {} })` receives errors that no call returns. If one of these files does not load, the error is a `RuntimeFileError`:

| Field    | Value                                                            |
| -------- | ---------------------------------------------------------------- |
| `url`    | The file's full URL                                              |
| `reason` | Why it failed, one of the `RuntimeFileFailure` values below      |
| `status` | The HTTP status, or `undefined` when no response arrived         |
| `cause`  | The original error, if there was one. A refused request has none |

| `RuntimeFileFailure`          | Meaning                                                                                                    | Offer                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `UNREACHABLE` (`unreachable`) | The connection failed, or the server stopped sending. A file for `fork` or for mappings has 45 seconds in all, every other one 20 seconds without a new piece. On Node, it could not be read | Retry                                                |
| `REFUSED` (`refused`)         | The server answered with an error `status`                                                                 | Reload for 404 or 410. Retry later for a 5xx         |
| `INVALID` (`invalid`)         | The server sent something else, such as another version of the file or the app page for an unknown address | Reload. If it happens again, the host lacks the file |
| `OTHER_VERSION` (`other-version`) | A script that this page needs is gone from the server, or something else is in its place or in that of the kernel. Mostly the server has a newer version of the app by now | Reload. If it happens again, the host lacks the file |
| `FORBIDDEN` (`forbidden`)     | The page's Content Security Policy lets it compile no WebAssembly                                          | Neither helps. [Change the policy](guides/bundlers.md#content-security-policy) |

```ts
import { createRuntime, RuntimeFileError, RuntimeFileFailure } from "@waffle-os/runtime"

const runtime = createRuntime({
  onError(error) {
    console.error(error)
    if (!(error instanceof RuntimeFileError)) return
    const { reason, status } = error
    if (reason === RuntimeFileFailure.FORBIDDEN) return
    const outdated =
      reason === RuntimeFileFailure.OTHER_VERSION ||
      reason === RuntimeFileFailure.INVALID ||
      status === 404 ||
      status === 410
    if (outdated) offerReload()
    else offerRetry()
  },
})
```

### A file for `fork`

For `wafflify.wasm` and the files of copies, the runtime asks again once after a failed connection or a 5xx response, and reports only the final failure. A file of copies that is no good gets a second try past the browser's cache, which can also ask twice. When a request fails, the runtime closes its connection, also when the server hasn't ended its answer. A download may take 45 seconds in total, including that second request. A server that accepts the request and then stops sending counts as `UNREACHABLE` once they pass, and the `cause` is named `DownloadTimeout`. After a failure the runtime asks the server, not the browser's HTTP cache. Programs that fork during a download share it, and `onError` runs once for all of them, before their `fork` returns. After a file of copies, the runtime makes the copies itself with `wafflify.wasm`, so `fork` works and only takes longer. It needs the program's own bytes for that, and loads the program again if its installed file was changed or deleted. It doesn't do that any more once the package is being uninstalled, or once the `signal` given to `installPrograms` is aborted. After `wafflify.wasm`, or without those bytes, each `fork` fails with [`EIO`](host-abi.md#continuation-fork). The runtime keeps running, and the next `fork` downloads the file again, so a retry only has to run the program again. A download that no program waits for any more is dropped without a report. A program killed in the moment before the 45 seconds pass may not have been detached yet, and then the stalled download is still reported.

The 45 seconds are a timer of the page. When the page is too busy to run it, or the computer or the tab sleeps, the `fork` waits for longer. A program that waits can be killed at any time.

### A file for programs with an adapter

The runtime asks for `kernel-lanes.wasm` once for each try. A failed connection or any error status, also a 5xx, ends that try at once. The download has no limit in all, but it counts as `UNREACHABLE` when nothing has come for 20 seconds. The program that needed the file can't run, and `onError` runs once. Programs that start during a try share it.

The next program with an adapter asks again, so a retry only has to run the program again. The rest of the runtime doesn't notice: commands without an adapter run before, during and after it. If the server sent something else, or a module of another build, the `reason` is `OTHER_VERSION` and the `cause` says what was wrong. After that, and after an HTTP error, the next try goes past the browser's cache.

### A file for shared mappings

Each program Worker downloads `exchange.wasm` before its first program with a `MAP_SHARED` mapping of a file goes on. It asks again once after a failed connection or a 5xx response. It also asks again once, past the browser's cache, if the answer was wrong: another HTTP error, something that is no WebAssembly, or a module of another build. So an old file that the browser has kept since the last version of your site does no harm. The download may take 45 seconds in all.

If the right file doesn't come then either, `mmap` fails with `EIO`, and `onError` gets a `RuntimeFileError` with the address. The same error comes only once in a runtime, however many programs try. The runtime goes on. If the server sent a module of another build, the `reason` is `OTHER_VERSION` and the `cause` says so. The next mapping downloads the file again, past the browser's cache, so a retry only has to run the program again.

### Other errors


`onError` also receives start failures, cleanup errors, an error that nobody caught in a Worker, and the loss of a Worker, with whatever error the browser gave. The runtime goes on after the last two. It also goes on after the three that a page can tell by their type or name: a `RuntimeFileError`, an error named `ChangesLostError`, which says [what a closed page had not saved](storage.md#when-a-page-is-closed-before-everything-is-saved), and an error named `CompanionRefusedError`. The last one means that the browser refused the rewind code the runtime built for a program that forks. Its message includes the browser's, and a retry gives the same error, so please report it as a bug. A JavaScript module of the runtime that does not load after `boot()` arrives this way as the browser's import error, without a `RuntimeFileError`. The operation that needed the module fails, a `fork` with [`EIO`](host-abi.md#continuation-fork), and the next one loads the module again. What `onError` throws or rejects with is ignored. Without `onError`, all of these errors go to `console.error`.
