// Uses two globals that no simulated program may name.
new EventSource("https://example.invalid").onmessage = () => void fetch("https://example.invalid")
