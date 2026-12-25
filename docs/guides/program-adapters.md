# Give a program JavaScript of its own

Some programs need JavaScript beside their WebAssembly module: a language runtime that uses the
browser's engine, for example. A page names a module that has this JavaScript, the adapter, and
registers the program with it:

```ts
import { createRuntime } from "@waffle-os/runtime"

const runtime = createRuntime({ onError: console.error })
runtime.registerAdapter("scripts", new URL("/scripts.js", location.href))
runtime.registerProgram("/usr/bin/js", {
  adapter: "scripts",
  source: async () => new Uint8Array(await (await fetch("/js.wasm")).arrayBuffer()),
  prepared: receipt,
})
```

`prepared` is the [receipt](../host-abi.md#prepared-programs) that the program's build has made. Without it
a program can import nothing but the kernel's functions. One that imports a function of its adapter then
can't start (`ENOEXEC`), and the console says why: `unsupported import js.print`.

In a Vite app with `waffle()`, let Vite make the adapter's file, also from TypeScript with imports of its own:

```ts
import adapter from "./scripts.ts?worker&url"

runtime.registerAdapter("scripts", adapter)
```

This works in the current source tree and not in the release on npm, see
[release status](../status.md#this-checkout-is-between-two-kernels).

It needs a page. In Node and Bun `registerAdapter()` throws an error, because nothing there would keep a
program's scripts away from your own process.

`registerAdapter()` loads nothing. A name can have one adapter at a time, and a program needs one that is
registered already. Both calls return a function that takes the registration back. Without its name, an
adapter still belongs to the programs that were registered with it, and without its registration a
program that runs goes on.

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

Each process has a Worker of its own, which loads the module when the process starts. When it can't be
loaded, or has no such export, the start fails as for a file that isn't a program (`ENOEXEC`, and 126 in a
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

## Which files have the adapter

The kernel looks at the file that it has opened, not at the name:

- Links to the program have its adapter, so `node` can be a link to `bun`.
- A copy has none, and neither has another file that takes the program's place.
- A program that somebody writes to loses its adapter, and its file is no longer the page's. To get it back,
  take the registration back, delete the file and register the program again.

A page can have up to 128 paths with an adapter. Scripts can't have one. A script whose first line names
such a program starts that one, with its adapter.
