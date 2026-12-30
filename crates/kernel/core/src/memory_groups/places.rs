//! Where the parts of a memory are. They are on one list in the order of their places, and what is between them is free.
use super::rows::{parts, take};
use super::{kind_in, member};
use crate::calls::begin;
use abi::layout::{Errno, GroupRowKind, Pinned, group};
use abi::{Answer, Refusal};
use ground::free::Fresh;
use ground::ids::{GroupRowId, MemoryId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::packed::Packed;
use ground::tables::global;
use ground::tables::memory_groups::{GroupRow, RunnerId, Units};
use ground::word::Named;

const PAGE_BYTES: u32 = group::PAGE_BYTES as u32;

/// What is free behind a part.
#[derive(Clone, Copy)]
struct Gap {
    after: GroupRowId,
    from: Units,
    to: Units,
}
impl Gap {
    #[inline(always)]
    fn behind(after: GroupRowId, memory: MemoryId) -> Gap {
        let row = after.row();
        let to = match row.next().get() {
            Some(next) => next.row().place().get(),
            None => Units::at_page(memory.row().maximum().get()),
        };
        Gap {
            after,
            from: row.place().get().behind(row.length().get()),
            to,
        }
    }
    /// The first place in it at a multiple of `step` with room for so many bytes.
    #[inline(always)]
    fn place(self, step: Units, bytes: u32) -> Option<Place> {
        let at = self.from.up_to(step);
        if at.behind(bytes) <= self.to {
            Some(Place {
                after: self.after,
                at,
            })
        } else {
            None
        }
    }
}
#[derive(Clone, Copy)]
struct Place {
    after: GroupRowId,
    at: Units,
}
/// An area goes behind another one, so that small ones share a page. All else begins at a multiple of [`Units::STRIDE`], so that
/// two members who grow by turns are not in each other's way. Only when there is none left, the first place will do that fits.
#[inline(always)]
fn place_for(
    quiet: Quiet,
    kind: GroupRowKind,
    memory: MemoryId,
    step: Units,
    bytes: u32,
) -> Option<Place> {
    let (mut at_stride, mut anywhere) = (None, None);
    for part in parts(quiet, memory) {
        let gap = Gap::behind(part, memory);
        let place = gap.place(step, bytes);
        if kind == GroupRowKind::Area && kind_in(memory, part) == Some(kind) && place.is_some() {
            return place;
        }
        at_stride = at_stride.or(gap.place(Units::STRIDE, bytes));
        anywhere = anywhere.or(place);
    }
    at_stride.or(anywhere)
}
/// Makes a new part of the memory, at a multiple of `step`, which is not more than [`Units::STRIDE`]. Who has it is still to be
/// filled in. `ENOMEM` without a place, and `EAGAIN` without a row.
pub fn add_part(
    me: Locked,
    kind: GroupRowKind,
    memory: MemoryId,
    step: Units,
    bytes: u32,
) -> Packed<Result<Fresh<GroupRowId>, Errno>> {
    let Some(Place { after, at }) = place_for(me.quiet(), kind, memory, step, bytes) else {
        return Packed::new(Err(Errno::ENOMEM));
    };
    let Some(new) = take(me, kind, memory) else {
        return Packed::new(Err(Errno::EAGAIN));
    };
    me.fill(new.field(GroupRow::place), at);
    me.fill(new.field(GroupRow::length), bytes);
    me.fill(new.field(GroupRow::pins), Pinned::Never);
    let next = after.row().next();
    me.fill_from(new.field(GroupRow::next), next);
    me.set(next, Some(new.id()));
    Packed::new(Ok(new))
}

// Pages for one member

#[inline(always)]
fn bytes_of(pages: u32) -> Result<u32, Errno> {
    if pages == 0 {
        return Err(Errno::EINVAL);
    }
    pages.checked_mul(PAGE_BYTES).ok_or(Errno::ENOMEM)
}
/// `ENOMEM` when all members together would have more for themselves than the page allows. What was theirs counts until they are
/// gone. Areas don't count, so this leaves room for them.
fn may_have(quiet: Quiet, memory: MemoryId, more: u32) -> Result<(), Errno> {
    let own = parts(quiet, memory)
        .filter(|&part| kind_in(memory, part) == Some(GroupRowKind::Pages))
        .fold(more / PAGE_BYTES, |sum, part| {
            sum.saturating_add(part.row().length().get() / PAGE_BYTES)
        });
    if own > global::most_member_pages().get() {
        return Err(Errno::ENOMEM);
    }
    Ok(())
}
/// Pages for what the program of the caller brings along. From here on the Worker `runner` may write for the process. So it hears
/// of the memory only after this. Answers their place.
#[unsafe(no_mangle)]
pub extern "C" fn place_pages(caller: u32, runner: u32, pages: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let runner = RunnerId::from_word(runner as i32).ok_or(Errno::EINVAL)?;
        // Nobody would hear that the one before is gone, and it could write to what is somebody else's by then.
        if !me.process.runner().is(None) {
            return Err(Errno::EBUSY.into());
        }
        let bytes = bytes_of(pages)?;
        may_have(locked.quiet(), memory, bytes)?;
        locked.set(me.process.runner(), Some(runner));
        add_pages(locked, home, memory, bytes)
    })
    .into()
}
/// More pages for the caller alone, right behind others that it has if there is room. Answers their place.
#[unsafe(no_mangle)]
pub extern "C" fn grow_pages(caller: u32, pages: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let bytes = bytes_of(pages)?;
        may_have(locked.quiet(), memory, bytes)?;
        let room = place_behind_own(locked.quiet(), home, memory, bytes);
        let Some(Place { after, at }) = room else {
            return add_pages(locked, home, memory, bytes);
        };
        locked.add(after.row().length(), bytes as i32);
        Ok(at)
    })
    .into()
}
#[inline(always)]
fn place_behind_own(quiet: Quiet, home: Slot, memory: MemoryId, bytes: u32) -> Option<Place> {
    for part in parts(quiet, memory) {
        let is_pages = kind_in(memory, part) == Some(GroupRowKind::Pages);
        if !is_pages || !part.row().owner().is(Some(home)) {
            continue;
        }
        let place = Gap::behind(part, memory).place(Units::PAGE, bytes);
        if place.is_some() {
            return place;
        }
    }
    None
}
#[inline(always)]
fn add_pages(me: Locked, home: Slot, memory: MemoryId, bytes: u32) -> Result<Units, Refusal> {
    let new = add_part(me, GroupRowKind::Pages, memory, Units::PAGE, bytes).unpack()?;
    me.fill(new.field(GroupRow::owner), Some(home));
    Ok(new.id().row().place().get())
}
