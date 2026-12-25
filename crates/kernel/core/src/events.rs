//! `eventfd`: a number that programs add to and take away.
use ground::tables::events::Event;

/// The number never gets there: one more than it can be.
const FULL: u64 = u64::MAX;

#[inline(always)]
pub fn can_read(event: &Event) -> bool {
    event.count() > 0
}
/// There is room for one more at least.
#[inline(always)]
pub fn can_write(event: &Event) -> bool {
    event.count() < FULL - 1
}
