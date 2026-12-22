// Uses two globals that no simulated program may name.
new FinalizationRegistry(() => undefined).register(fetch("https://example.invalid"), undefined)
