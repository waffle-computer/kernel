---
"@waffle-os/runtime": patch
---

`runtime.registerProgram` and `ProgramDefinition` are gone. After registering an adapter, use `const installation = await installPrograms(runtime, [{ name, programs: [{ path, adapter, source, preload: true }] }])` and call `await installation.dispose()` to remove it. A conflict rejects the installation with `ProgramConflictError` and the occupied path.
