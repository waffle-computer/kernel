// Uses two globals that no simulated program may name.
new EventSource("https://example.invalid").onmessage = () =>
  void new WebSocket("wss://example.invalid")
