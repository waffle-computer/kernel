---
"@waffle-os/runtime": patch
---

Wait for any in-flight non-threaded continuation `runStagePhase` before running rollback resource release and context fencing so an asynchronous page refusal (`ENOMEM`/`EAGAIN`) cannot race ahead of `stageContext` and leak a staged child context or pipe writer hold.
