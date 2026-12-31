//! Copies the contents of a file into the store that are elsewhere: a program of the system image that somebody changes, or what the page
//! has brought. As a long write it has steps of up to 4 MiB, and each of them has two calls:
//!
//! 1. [`take_to_fill`] takes empty pages for this Worker, and JavaScript copies the bytes into them. Nobody has the lock then.
//! 2. [`fill`] puts the pages into the file as one change.
//!
//! Until the last step the file says that its contents are elsewhere, and nobody reads or writes what is there of them. So whoever is
//! cut short leaves it as it was, but for some pages that nobody sees. The next one puts its own in their place, or the end of the file
//! frees them. Two that fill one file at the same time do the same work twice. The last step of the first one ends that: the other finds
//! that the file waits for nothing any more, and gives its pages back.
//!
//! Each step looks whether it is still the same file, and still waits for the same contents. It can be gone by now, or be another one in
//! the same row, or somebody has emptied it. That is no error: whoever wanted the contents looks again.
//!
//! What the page has brought goes the same way. JavaScript has these bytes, and [`keep_waiting`] lets the page keep the file while they
//! are on their way.
//!
//! No program can call this. The part beside it does, or JavaScript for the page.
use crate::asks::{identity, is_same, source_of};
use crate::calls::{Caller, begin};
use crate::disk::names::is_coming;
use crate::files::open_row;
use crate::inodes::{dirty_inode, is_kept, lacks_room, no_room};
use crate::long_writes::{
    Hanging, Part, free_all, give_back, most_pages, pages_to_leave, take_empty,
};
use crate::names::is_dying;
use crate::needs::Need;
use crate::pages::{Halt, MAPS_OF_A_STEP, Spared, pages_of, pages_of_step, place_of, small_step};
use crate::renewals;
use crate::room::with_room;
use crate::writes::{Stopped, forget_source};
use abi::layout::Errno;
use abi::{Answer, Refusal, Small};
use ground::edit::{Edit, edit};
use ground::held_pages::{Unused, Wanted, first_held};
use ground::host;
use ground::ids::{InodeId, Owner, ProgramId};
use ground::lock::Outside;
use ground::tables::area::Area;
use ground::tables::store::{PAGE_BYTES, Place};
use ground::word::Named;

/// What a call answers when there is nothing to do any more: the file has its contents, or waits for others, or is gone.
const OVER: Count = Count(0);
/// So many bytes or pages, which are less than 2³¹.
struct Count(u32);
impl Small for Count {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}

/// The page keeps the file in this row, if it waits for the contents that are in the caller's area. Nobody else gets the row then.
/// Answers a descriptor and one, or 0 when the file waits for others by now, or for none. Also when it can be freed though the page has
/// it open: it is about to be, by the next step of [`crate::names::reap`], or its names are still coming from the disk. It says what it
/// waits for then too. Whoever wanted it looks again.
#[unsafe(no_mangle)]
pub extern "C" fn keep_waiting(caller: u32, row: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let source = me.area().wanted().source();
    edit(&mut outside, me.worker, |edit| {
        let waiting = InodeId::from_word(row)
            .filter(|&inode| source_of(inode).is_some_and(|it| is_same(it, source)))
            .filter(|&inode| !is_dying(inode) && !is_coming(inode));
        let Some(inode) = waiting else {
            return Ok::<_, Refusal>(OVER);
        };
        Ok(Count(open_row(edit, me, inode)?.index() + 1))
    })
    .into()
}

/// Which file, and what its contents are.
#[derive(Clone, Copy)]
struct Filling {
    inode: InodeId,
    /// The number of the file. Another one may be in its row by now.
    file: i32,
    /// Where the contents are. Nothing for those that JavaScript has for the page.
    program: Option<ProgramId>,
    /// The page where this step begins.
    first: u32,
}
impl Filling {
    #[inline(always)]
    fn new(row: i32, file: i32, program: i32, first: u32) -> Option<Filling> {
        Some(Filling {
            inode: InodeId::from_word(row)?,
            file,
            program: ProgramId::from_word(program),
            first,
        })
    }
    /// Every fill starts at zero and a replacement discards the old pages. Even if the same source has come back,
    /// a missing predecessor means we must start over. A page on disk still counts.
    #[inline(always)]
    fn check_prefix(self, inode: InodeId) -> Result<(), Errno> {
        if self.first > 0 && place_of(inode.row(), self.first - 1) == Place::Hole {
            return Err(Errno::EAGAIN);
        }
        Ok(())
    }
    /// Only a reply for this file and its current source can fail for length or disk space.
    #[inline(always)]
    fn ready(self, edit: Edit, size: f64) -> Result<Option<(InodeId, i32)>, Refusal> {
        let inode = self.inode;
        let offered = edit.worker().area().wanted().source();
        if identity(inode.row()) != self.file
            || !source_of(inode).is_some_and(|source| is_same(source, offered))
        {
            return Ok(None);
        }
        renewals::finish(edit, inode);
        self.check_prefix(inode)?;
        let row = inode.row();
        if row.size().get() != size {
            return Err(Errno::EIO.into());
        }
        let volume = row.volume().get();
        if lacks_room(volume) {
            return Err(no_room(edit, volume, 0));
        }
        Ok(Some((inode, volume)))
    }
}

/// Takes pages for the step from the page `first` on, and has JavaScript copy the bytes there. Answers how many bytes these are, or 0
/// when there is nothing to do any more.
#[unsafe(no_mangle)]
pub extern "C" fn take_to_fill(
    caller: u32,
    row: i32,
    file: i32,
    program: i32,
    first: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    take(&mut outside, me, Filling::new(row, file, program, first)).into()
}
#[inline(always)]
fn take(outside: &mut Outside, me: Caller, filling: Option<Filling>) -> Result<Count, Refusal> {
    // Those of an earlier step that has waited for something.
    give_back(outside, me.worker)?;
    let Some(filling) = filling else {
        return Ok(OVER);
    };
    let wanted = me.area().wanted();
    let size = host::fill_source(outside, filling.program, wanted.source());
    wanted.length().put(size as u32);
    // What was there says nothing about these.
    wanted.program().put(None);
    let bytes = take_pages(outside, me.worker, filling, size)?;
    if bytes != 0 {
        let from = filling.first as f64 * PAGE_BYTES as f64;
        host::pour(outside, filling.program, from, bytes);
    }
    Ok(Count(bytes))
}
/// As many pages as there are for one step. Answers how many bytes go there.
#[inline(always)]
fn take_pages(
    outside: &mut Outside,
    worker: Owner,
    filling: Filling,
    size: f64,
) -> Result<u32, Refusal> {
    with_room::<false, _, _>(outside, worker, |edit| {
        let Some((inode, volume)) = filling.ready(edit, size)? else {
            return Ok(0);
        };
        if size == 0.0 {
            finish(edit, inode);
            return Ok(0);
        }
        let count = pages_of(size)
            .saturating_sub(filling.first)
            .min(most_pages());
        if count == 0 {
            return Ok(0);
        }
        let wanted = Wanted {
            count,
            // Nobody can use a part of the contents, so also without a disk it doesn't take the last pages for one.
            least: count.min(small_step()),
            may_be_on_list: is_kept(volume),
            left: pages_to_leave(edit, volume, count),
            // The map may be whole already. Unlike a long write this can't tell that it has asked for room before.
            may_take: MAPS_OF_A_STEP,
        };
        let (first, count) = take_empty(edit, volume, wanted)
            .ok_or_else(|| no_room(edit, volume, pages_of_step(volume)))?;
        first.begin_copy(worker.area(), 0);
        let from = filling.first as f64 * PAGE_BYTES as f64;
        Ok((size - from).min(count as f64 * PAGE_BYTES as f64) as u32)
    })
}

/// Puts these pages into the file. Answers the page where the next step begins, or 0 when there is nothing to do any more.
#[unsafe(no_mangle)]
pub extern "C" fn fill(caller: u32, row: i32, file: i32, program: i32, first: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    put(&mut outside, me, Filling::new(row, file, program, first)).into()
}
#[inline(always)]
fn put(outside: &mut Outside, me: Caller, filling: Option<Filling>) -> Result<Count, Refusal> {
    let Some(filling) = filling else {
        give_back(outside, me.worker)?;
        return Ok(OVER);
    };
    let area = me.area();
    let filled =
        with_room::<false, _, _>(outside, me.worker, |edit| put_pages(edit, area, filling));
    let refusal = match filled {
        Ok(next) => return Ok(Count(next)),
        // The next try finds the pages where they are.
        Err(Stopped::Halt(Halt::Refused(Refusal::Busy))) => return Err(Refusal::Busy),
        Err(Stopped::Halt(Halt::Refused(refusal))) => refusal,
        Err(Stopped::Halt(Halt::Cold(page))) => Need::Page(filling.inode, page).note(area),
        Err(Stopped::Room(_)) => Errno::ENOSPC.into(),
    };
    give_back(outside, me.worker)?;
    Err(refusal)
}
#[inline(always)]
fn put_pages(edit: Edit, area: &Area, filling: Filling) -> Result<u32, Stopped> {
    let Some(first) = first_held(*edit, edit.worker()) else {
        return Ok(0);
    };
    let size = area.wanted().length().get() as f64;
    let Some((inode, volume)) = filling.ready(edit, size)? else {
        free_all(*edit, edit.worker(), Some(first), Unused::NONE);
        return Ok(0);
    };
    edit.open(inode);
    let bytes = area.copied().get();
    let part = Part {
        inode,
        volume,
        size,
        first: filling.first,
        from: 0,
        until: bytes,
    };
    let mut hanging = Hanging::from(first, Unused::NONE);
    part.hang(edit, Spared::by(edit, 1), &mut hanging)?;
    hanging.end(edit, volume, first, 0);
    let next = filling.first + bytes.div_ceil(PAGE_BYTES);
    if next >= pages_of(size) {
        finish(edit, inode);
        return Ok(0);
    }
    dirty_inode(edit, inode);
    Ok(next)
}
/// The file has all of its contents. Its times stay, and nobody hears of it: they were its contents before.
#[inline(always)]
fn finish(edit: Edit, inode: InodeId) {
    forget_source(edit, inode);
    dirty_inode(edit, inode);
}
