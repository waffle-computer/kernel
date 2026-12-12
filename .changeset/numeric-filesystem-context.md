---
"@waffle-os/runtime": patch
---

Host adapters now use one numeric filesystem context key. The guest ABI is unchanged.

- Pass `allocateVfsIdentity({ ...options, contextKey })` for a preallocated key. Replace `lane.context` with `lane.contextKey` on `AdmittedGuestLane` and use `router.attachWorker({ ...options, contextKey })` for `AttachSocketLaneOptions`.
- Set `SpawnRequest.cwdContext` to `{ contextKey }` for a live or staged image. Use `{ forkParentContextKey }` to select its active fork child.
- Keep the result of `await host.getProcessContext(contextKey)` intact. Pass `{ ...ref, ownerToken }` to `reserveSocketSlot`, add `endpoints` for `installSocketFds`, or pass `{ ...ref, path }` to `bindProcessSocketPath` and `connectProcessSocketPath`. The key is a number and `contextIncarnation` remains a bigint. Resume with `{ kind: "child", contextKey }`.
- Use the allocated number in `retiresChildContextKey` and as the optional second argument to `exitSpawned(contextKey, retiresChildContextKey)` and `host.exitProcess(contextKey, retiresChildContextKey)`. Pass the filesystem key to `setTtyTable` and `exposeProcess` too.
