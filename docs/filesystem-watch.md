# Filesystem watches

`runtime.filesystem.watch(path, options)` registers a watch with the VFS kernel worker and returns
at once. Watches are recursive by default; set `recursive: false` to watch only direct children.
The returned handle has `close()` and a `closed` promise.

`onBatch` receives each batch. A batch's `kind` is `"events"`, `"overflow"` or `"closed"`. An
`"events"` batch lists events with a `type`, a `name` and a per-watch sequence `id`. `"overflow"`
means the kernel dropped events, so refresh your view of the tree. `"closed"` arrives when the
kernel ends the watch, and the handle then closes. `onEvent`, if set, receives the
same batches. `onError` reports a watch that could not be registered, and `onClose` runs once when
the handle closes for any reason.

On a [Linux host directory mount](getting-started.md#mount-a-directory-on-linux), watches report
changes committed through this Waffle runtime. If an editor or another process writes directly
to the host directory, refresh your view explicitly. Reread the file or list the directory
again, even if the watch is still open and has reported no overflow.

Guest watch imports are described in [Host ABI](host-abi.md#guest-filesystem-watches).
