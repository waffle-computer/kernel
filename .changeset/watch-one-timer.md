---
"@waffle-os/runtime": patch
---

An `epoll` that watches a timerfd no longer changes when other timerfds are due. With many of them, one could ring hours too early. An `epoll` that watches a signalfd now also hears of a new mask of that signalfd when the mask of another one was changed before.
