---
"@waffle-os/runtime": patch
---

Rebuild Preview 1 guests with Waffle libc 0.4.33 to read load averages with `getloadavg` and list the guest's IPv4 and IPv6 loopback addresses with `getifaddrs`. Link `waffle-process.o` for load averages and `waffle-sockets.o` for addresses. The caller's nice value is zero. `setpriority` rejects attempts to change it.
