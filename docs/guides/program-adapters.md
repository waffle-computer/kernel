# Give a program JavaScript of its own

A browser language runtime can use the browser's JavaScript engine through an adapter.
Register the adapter module on the page, then name it in the program package.

```ts
import { createRuntime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"

const runtime = createRuntime({ onError: console.error })
const releaseName = runtime.registerAdapter("scripts", new URL("/scripts.js", location.href))
const program = {
  path: "/usr/bin/js",
  aliases: ["/usr/bin/javascript"],
  adapter: "scripts",
  wasm: new URL("/js.wasm", location.href),
  prepared: receipt,
  preload: true,
}
const installation = await installPrograms(runtime, [{ name: "scripts", programs: [program] }])
releaseName()
try {
  await runtime.run("/usr/bin/js", ["-e", "1 + 1"])
} finally {
  await installation.dispose()
}
```

`prepared` is the [receipt](../host-abi.md#prepared-programs) that the program's build has made. Without it
a program can import nothing but the kernel's functions. One that imports a function of its adapter then
can't start (`ENOEXEC`), and the console says why: `unsupported import js.print`.

In a Vite app with `waffle()`, let Vite make the adapter's file, also from TypeScript with imports of its own:

```ts
import adapter from "./scripts.ts?worker&url"

runtime.registerAdapter("scripts", adapter)
```

An adapter needs a page. In Node and Bun `registerAdapter()` throws an error, because nothing there would keep a
program's scripts away from your own process.

`registerAdapter()` reserves a name without loading the module. Each installation captures
the adapter when you call `installPrograms`, `runtime.programs.onDemand` or
`runtime.programs.preload`. Releasing or reusing the name leaves those programs alone.
An unknown adapter rejects the call before any file is created. Use `adapter` with
`wasm` or `source`. A script uses its interpreter's adapter. A program cannot specify both
`adapter` and `launch`.

Register adapters after `createRuntime()`. A package that names one in the startup
options rejects `runtime.programs.ready`. Await installation before starting a command.
See [uninstall](install-program-packages.md#uninstall) for removing programs while they run.

## Send this header with the runner

**Without this header, a program's own JavaScript can make requests as the page's user.** `import()` is part
of the language, so the runtime can't take it away. A script can read with it what your site answers to
that user, login included, and send it to any other site.

Only the server can close this. Whoever serves `runner.js` has to send this header with it. A build with Vite
names the file `assets/runner-<hash>.js`:

```http
Content-Security-Policy: script-src https://example.com/scripts.js blob: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'
```

It belongs to this one file, also when yours has another name or place (`files` and `workers.runner` of
`createRuntime()`), and not to the page. Vite's servers for development and preview don't send it.

- **Put the full addresses of your adapter's files in place of `https://example.com/scripts.js`.** Name the
  module and every file that it imports, with spaces between them. `'self'` isn't enough: scripts could
  then load every module of your site, and in WebKit they could still read its JSON.
- **Leave `connect-src` at `'none'`.** Browsers treat `import(url, { with: { type: "text" } })` as a request
  and not as a script, so `script-src` alone doesn't stop it. If the adapter makes requests itself, name
  their addresses there. The program's scripts can then ask at these addresses too.
- **Leave the rest as it is.** It lets the adapter and its scripts run code from text, WebAssembly, and
  modules from `blob:` addresses. None of these sends a request.
- **Don't give the runner a `blob:` address.** A Worker from such an address has no header of its own.

[What the program's scripts can reach](#what-the-programs-scripts-can-reach) says what the runtime closes by
itself.

## Write an adapter

The default export of the module gets the program's memory and its connection to the kernel, and answers
what it adds:

```ts
import type { MakeAdapter } from "@waffle-os/runtime/adapter"

const makeAdapter: MakeAdapter = (guest) => ({
  imports: {
    js: {
      print: (from: number, length: number) => {
        const text = guest.take(from >>> 0, length >>> 0)
        if (text) console.log(new TextDecoder().decode(text))
      },
    },
  },
})
export default makeAdapter
```

- `imports` are added to those of the kernel, and win where both have the same name.
- `start(exports)` runs before `_start`.
- `after(instance)` runs when `_start` has returned. The program ends when its promise is fulfilled, with
  the number that it answers as status.
- `dispatch()` runs the program's handlers for one signal, instead of the dispatcher in its module.

**Let the Worker come to rest when the program is over.** A call that ends the process throws, and
`lane.isOver(error)` says so. Throw that error again, or return from `after`. An adapter can also stand still
there, so that no `finally` of a script runs after an exit in the middle of it. But Chromium lets a Worker that
sleeps or computes go on for two seconds, with the program's memory, and a page has room for about 120
memories. A program that finds none waits up to three seconds for such Workers, and then fails with `ENOMEM`.

The runtime makes the program's memory larger ahead of what the program asks for. So `exports.memory.buffer`,
`guest.bytes` and `guest.view` can be longer than the memory that the program has. Write only to memory that the
program has given you: behind its end nothing stops you, and the program expects zeros there when it gets that memory
later. `guest.holds(address, length)` says whether the program has all of a range. Each growth empties older views, so
read `guest.bytes` and `guest.view` again after each call into the program.

Each process has a Worker of its own. Once a program with the adapter has been loaded, one Worker always
waits for the next process, and it loads the module meanwhile. With `preload: true` that includes the first
process. That Worker ends when the last program with the adapter is taken back. So the top level of the
module runs before there is a program, and also in a Worker that may never get one. What belongs to one
program goes into the exported function.

When the module can't be loaded then, the start of the process tries again. When that fails too, or the
module has no such export, the start fails as for a file that isn't a program (`ENOEXEC`, and 126 in a
shell), and the option `onError` of `createRuntime()` hears why. It also hears when the file of that Worker is
missing. The start then fails with `EAGAIN`.

## Wait for something without holding up JavaScript

A call that waits in the kernel holds up the whole Worker, with its timers and promises. The adapter gets a
second argument for that, `lane`. The first word of `lane.news` changes when there is something to look at: a
signal, a child that ended, or a descriptor that `poll_oneoff` has found not ready.

```ts
const { news } = lane
for (;;) {
  const heard = Atomics.load(news, 0)
  // Calls `poll_oneoff` with a timeout of 0. True when a descriptor was ready.
  if (handleWhatIsReady()) continue
  await Atomics.waitAsync(news, 0, heard).value
}
```

- **Wait only after a `poll_oneoff` that found nothing.** When it finds one descriptor ready, the kernel
  watches none of the others. A program that waits then may never hear of them, for example of a child's
  output. So deal with what is ready, and ask again.
- Name all descriptors in one call. Only those of the last `poll_oneoff` are sure to be watched.
- Read the word before that call. What happens in between then ends the wait at once.

## What the program's scripts can reach

A program with an adapter always has a Worker of its own, without the kernel's memory. Its calls go to the
kernel through two small buffers. The scripts of the program run in the same realm as the adapter, so treat
everything that the adapter keeps as something that they can reach.

Once the adapter is loaded, that Worker keeps only the globals on a list. The browser's storage, Workers
and network, such as `fetch`, `XMLHttpRequest` and `WebSocket`, are closed for the program's scripts. The
adapter's module runs before that and may keep a function for itself. Globals that it sets while it loads
stay, also under a name that is closed otherwise. What it hands to scripts is then its own responsibility:
a `fetch` that they can call has the page's origin, and the kernel's network knows nothing of it.

`import()` stays open, as it is no global. Only [the runner's header](#send-this-header-with-the-runner)
closes it.

A page can't limit the JavaScript memory of a Worker. A script that fills it can end the whole tab.

## Give each program a port to the page

Use a port only for what can't go through files and pipes: a `SharedArrayBuffer`, a `WebAssembly.Module` or
a `MessagePort`. Bytes belong in a pipe or a socket. There a writer waits when its reader is slow, the reader
hears when the writer is gone, and signals, limits and permissions apply. A port does none of this.

A page that wants to share such things with its programs, or to let a program share them with its child,
registers the adapter with `connect`:

```ts
import type { ConnectedProgram } from "@waffle-os/runtime"

const programs = new Map<number, { program: ConnectedProgram; sent: MessagePort[] }>()
runtime.registerAdapter("scripts", new URL("/scripts.js", location.href), {
  connect(program) {
    const { pid, process, port, ended } = program
    // The ports that went on to this program. They stay here for a second after its end, see below.
    const sent: MessagePort[] = []
    programs.set(pid, { program, sent })
    ended.addEventListener("abort", () => {
      port.close()
      if (programs.get(pid)?.program === program) programs.delete(pid)
      setTimeout(() => sent.splice(0), 1000)
    })
    port.onmessage = ({ data, ports }) => {
      // A program can send something to its own children, and to nobody else.
      const child = programs.get(data?.to)
      if (child?.program.parent !== process) return
      child.program.port.postMessage(data.message, [...ports])
      child.sent.push(...ports)
    }
  },
})
```

**The port belongs to the program's scripts, whatever the adapter does with it.** They run in the same
realm and can take it. So a page has to expect this:

- **Any message can come, at any time.** Check each one. What `connect` gets comes from the kernel. A process
  ID in a message can be a lie. Sending a message on can throw, for example when it holds a `ReadableStream`.
- **A program can send without end.** Nothing limits or counts what waits for the page. Count what comes,
  and when it is too much, call `program.kill()`. It ends the program at once, while the `kill()` of a
  command waits behind all that the program has sent.
- **One large message holds up the page** while the browser unpacks it.
- **In WebKit, and so in Safari, `program.kill()` can come too late.** When a program sent in an endless
  loop there, the page heard no message and ran no timer, and after half a minute the tab was out of memory.
  Nothing in the page can prevent that. A script that fills its own memory can end the tab as well, so this
  is no reason to trust a program without a port more.
- **Memory that two programs share is outside the kernel.** No signal, limit or file permission applies
  there. Join a program only with its own child, and never the programs of two users.
- **A program can be killed while it writes.** The memory is then half written, and a lock in it stays
  taken. After `ended` this program writes no more, so that is the time to repair it or to tell the others.
  Whoever else has the memory still writes to it.
- **`ended` may never come.** In WebKit nothing stops a script that computes in WebAssembly of its own. It
  goes on, and writes to the memory it was given, until the tab is closed. In Chromium a script that computes
  can go on for seconds. So never wait for `ended` without a limit, and don't use that memory again when it
  hasn't come.
- **What the page sends is out of its hands.** Never send what the Worker of a program must not have: a
  `FileSystemDirectoryHandle`, a port to a Worker of the page, or an answer to "fetch this for me".

Who closes the port:

- `program.kill()` closes the page's end, and `port.onmessage` hears nothing more. `runtime.dispose()` does the
  same for each program whose `ended` hasn't come. In Firefox a listener from `port.addEventListener` still
  hears some of what was on its way.
- However else a program ends, its port stays open, because what it sent last can still arrive, even after
  `runtime.dispose()`. Close it when `ended` comes, as above. Firefox and WebKit otherwise keep the port of
  each program that ever ran.
- When `connect` throws, the port is closed for you.
- A port that you send on to a program or to a Worker leaves an object behind where it was. In Safari a page
  can stand still for good when that object is freed while the other Worker ends. So keep the object for a
  second after that Worker is gone, as the example does with `sent`. The runtime does this for the port that
  it gives a program.
- In Firefox messages can arrive after `ended`, and a port that is closed then loses them. When the last
  message of a program matters, the program has to wait for an answer before it ends.

How it works:

- The adapter has the other end as `lane.port`. Without `connect` that is `undefined`.
- An adapter that sends something for its scripts should stop after so many messages, until the page has
  answered. A script that means no harm can also be faster than the page.
- `connect` is called once for each program that starts with the adapter, before its first instruction.
  When a process goes on as another program with `exec`, it is called again, after the `ended` of the first
  one, with another port and the same `pid` and `process`.
- `process` stands for the process and `parent` for its parent. Compare these. Process IDs can come again for
  other processes. When the parent is already gone, `parent` equals the `process` of no program.
- `parentPid` is what `getppid()` answers when the program starts. A program that the page has started has a
  parent too, the page's own process, for which `connect` is never called.
- `ended` is aborted when the Worker of the program is gone: after its exit, after a signal and after
  `runtime.dispose()`.
- `kill()` ends the process as `SIGKILL` does, also when it has gone on as another program with `exec`,
  with or without an adapter. Its parent and its children go on. So a command of the page
  that still has such children stays open, as described under
  [When the first process ends](run-an-installed-command.md#when-the-first-process-ends).
- In a system that `runtime.boot()` has started, `kill()` on process number 1 ends the whole system, as
  `system.forceStop()` does.
- When `connect` throws, the start fails as when the module can't be loaded.
- A program waits for its port, so a page that is busy delays the start. A signal ends the program
  meanwhile too. Once `runtime.dispose()` is called, `connect` is not called any more.
- After the site's data was cleared, Chromium gives new Workers other Web Locks than the page has. The page
  couldn't tell when such a program is gone, so the program doesn't start, and `onError` says that the page
  needs a reload.

## Which files have the adapter

The kernel looks at the file that it has opened, not at the name:

- Links to the program have its adapter, so `node` can be a link to `bun`.
- A copy has none, and neither has another file that takes the program's place.
- A program that somebody writes to loses its adapter, and its file is no longer the page's. To get it back,
  call `await installation.dispose()`, delete the file and install the program again.

A page can have up to 128 paths with an adapter. Scripts can't have one. A script whose first line names
such a program starts that one, with its adapter.
