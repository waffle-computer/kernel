//! Areas: parts of a memory that several members use. Each stays as long as somebody holds, pins or has published it.
use super::members::{clean, drop_use, is_pinned};
use super::places::add_part;
use super::rows::{of_kind, take};
use super::{kind_in, member};
use crate::calls::begin;
use abi::layout::{Errno, GroupRowKind, Pinned, group};
use abi::{Answer, Refusal, Reply};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{GroupRowId, MemoryId, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::area::Loaded;
use ground::tables::memory_groups::{GroupRow, Handle, Units};

/// The row with this handle, when it is one of the caller's memory.
#[inline(always)]
fn named(memory: MemoryId, handle: u32, kind: GroupRowKind) -> Result<GroupRowId, Errno> {
    Handle(handle)
        .row()
        .filter(|&row| kind_in(memory, row) == Some(kind))
        .ok_or(Errno::EBADF)
}
/// The row that says how often this process holds the area.
fn hold_of(quiet: Quiet, memory: MemoryId, area: GroupRowId, home: Slot) -> Option<GroupRowId> {
    of_kind(quiet, GroupRowKind::Hold, memory)
        .find(|hold| hold.row().area().is(Some(area)) && hold.row().owner().is(Some(home)))
}
#[inline(always)]
fn held_by(
    quiet: Quiet,
    memory: MemoryId,
    handle: u32,
    home: Slot,
) -> Result<(GroupRowId, GroupRowId), Errno> {
    let area = named(memory, handle, GroupRowKind::Area)?;
    let hold = hold_of(quiet, memory, area, home).ok_or(Errno::EBADF)?;
    Ok((area, hold))
}
/// The process holds the area, or once more than before.
fn hold(me: Locked, memory: MemoryId, area: GroupRowId, home: Slot) -> Result<(), Errno> {
    if let Some(hold) = hold_of(me.quiet(), memory, area, home) {
        me.add(hold.row().held(), 1);
        return Ok(());
    }
    let new = use_area(me, GroupRowKind::Hold, memory, area, home).ok_or(Errno::EAGAIN)?;
    me.fill(new.field(GroupRow::held), 1);
    Ok(())
}
/// A row that keeps the area. Nothing when there is none.
#[inline(always)]
fn use_area(
    me: Locked,
    kind: GroupRowKind,
    memory: MemoryId,
    area: GroupRowId,
    home: Slot,
) -> Option<Fresh<GroupRowId>> {
    let new = take(me, kind, memory)?;
    me.fill(new.field(GroupRow::area), Some(area));
    me.fill(new.field(GroupRow::owner), Some(home));
    me.add(area.row().uses(), 1);
    Some(new)
}

/// A new area of so many bytes at a multiple of `align`, a power of two. The caller holds it. Answers its place, and beside that
/// its handle.
#[unsafe(no_mangle)]
pub extern "C" fn create_area(caller: u32, bytes: u32, align: u32) -> Reply {
    const MOST_ALIGN: u32 = group::PAGE_BYTES as u32;
    let (me, mut outside) = begin(caller);
    let made = lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let is_possible = bytes != 0 && bytes <= i32::MAX as u32;
        if !is_possible || !align.is_power_of_two() || align > MOST_ALIGN {
            return Err(Refusal::from(Errno::EINVAL));
        }
        let step = Units::for_bytes(align);
        let new = add_part(locked, GroupRowKind::Area, memory, step, bytes).unpack()?;
        locked.fill(new.field(GroupRow::uses), 0);
        hold(locked, memory, new.id(), home)?;
        Ok((new.id().row().place().get(), Handle::of(new.id())))
    });
    let handle = made.map_or(0, |(_, Handle(handle))| handle);
    Reply::with(made.map(|(place, _)| place).into(), handle)
}
/// The caller holds the area, or once more than before. Answers its place.
#[unsafe(no_mangle)]
pub extern "C" fn attach_area(caller: u32, handle: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let area = named(memory, handle, GroupRowKind::Area)?;
        hold(locked, memory, area, home)?;
        Ok::<_, Refusal>(area.row().place().get())
    })
    .into()
}
/// The caller holds it once less.
#[unsafe(no_mangle)]
pub extern "C" fn detach_area(caller: u32, handle: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let (_, hold) = held_by(locked.quiet(), memory, handle, home)?;
        if hold.row().held().get() > 1 {
            locked.add(hold.row().held(), -1);
            return Ok::<_, Refusal>(());
        }
        drop_use(locked, hold);
        clean(locked, memory, None);
        Ok(())
    })
    .into()
}
/// The area stays until somebody takes the pin away, also when the caller ends before that. For what members tell each other in the
/// memory itself. There is one pin for all.
#[unsafe(no_mangle)]
pub extern "C" fn pin_area(caller: u32, handle: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let (area, _) = held_by(locked.quiet(), memory, handle, home)?;
        if is_pinned(memory, area.row()) {
            return Err(Refusal::from(Errno::EEXIST));
        }
        locked.set(area.row().pins(), Pinned::Now);
        Ok(())
    })
    .into()
}
/// Any member may do this.
#[unsafe(no_mangle)]
pub extern "C" fn unpin_area(caller: u32, handle: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (_, memory) = member(me)?;
        let area = named(memory, handle, GroupRowKind::Area)?;
        if !is_pinned(memory, area.row()) {
            return Err(Refusal::from(Errno::EBADF));
        }
        locked.set(area.row().pins(), Pinned::Before);
        clean(locked, memory, None);
        Ok(())
    })
    .into()
}

// Publications

/// Whoever knows the number beside the answer can open the area, also when the caller has ended. `topic` is not 0. Both it and
/// `meta` are the program's own.
#[unsafe(no_mangle)]
pub extern "C" fn publish_area(caller: u32, handle: u32, topic: u32, meta: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        if topic == 0 {
            return Err(Refusal::from(Errno::EINVAL));
        }
        let (area, _) = held_by(locked.quiet(), memory, handle, home)?;
        let kind = GroupRowKind::Publication;
        let new = use_area(locked, kind, memory, area, home).ok_or(Errno::EAGAIN)?;
        locked.fill(new.field(GroupRow::topic), topic);
        locked.fill(new.field(GroupRow::meta), meta);
        let Handle(token) = Handle::of(new.id());
        Ok(token)
    })
    .into()
}
/// The caller holds an area that somebody has published with this topic. The four numbers are its place or a negative answer, its
/// handle, its length in bytes, and `meta`.
#[unsafe(no_mangle)]
pub extern "C" fn open_publication_into(caller: u32, token: u32, topic: u32) -> Loaded {
    let (me, mut outside) = begin(caller);
    let opened = lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let publication = named(memory, token, GroupRowKind::Publication)?.row();
        let area = publication
            .area()
            .get()
            .filter(|_| publication.topic().is(topic));
        let area = area.ok_or(Errno::EBADF)?;
        hold(locked, memory, area, home)?;
        let Handle(handle) = Handle::of(area);
        let row = area.row();
        Ok::<_, Refusal>((
            row.place().get(),
            [handle, row.length().get(), publication.meta().get()],
        ))
    });
    let [handle, bytes, meta] = opened.map_or([0; 3], |(_, numbers)| numbers);
    let answer = Answer::from(opened.map(|(place, _)| place));
    let reply = me.area().reply();
    reply.at(0).put(answer.number());
    reply.at(1).put(handle as i32);
    reply.at(2).put(bytes as i32);
    reply.at(3).put(meta as i32);
    reply.into()
}
/// Nobody can open it any more. Only the process that has published it may do this.
#[unsafe(no_mangle)]
pub extern "C" fn withdraw_area(caller: u32, token: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let (home, memory) = member(me)?;
        let publication = named(memory, token, GroupRowKind::Publication)?;
        if !publication.row().owner().is(Some(home)) {
            return Err(Refusal::from(Errno::EBADF));
        }
        drop_use(locked, publication);
        clean(locked, memory, None);
        Ok(())
    })
    .into()
}
