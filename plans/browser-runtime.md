# Browser runtime follow-ups

## Pipe page accounting during Worker exit

A Worker can stop between a PagePool admission or claim and the page map store,
or between clearing an entry and returning the page with `give`. Track these
debits so recovery can return pages even when no map entry identifies them.

## Exec admission

Pause a spawning thread after row publication, before its second admission
check. Let exec close image admission. Assert that spawn returns `-ESRCH`,
the caller's image stays current and no reservation leaks.
