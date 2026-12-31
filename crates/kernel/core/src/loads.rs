//! Pages that are only on disk. A call asks for them as TypeScript does it, in the row that each thread has for that. The disk
//! Worker answers and wakes whoever waits. Then the call is made again, and looks at the file anew.
use crate::calls::{Caller, changed};
use crate::held::{Step, hold, opened};
use crate::inodes::is_kept;
use crate::needs::{Need, wake_disk, why};
use crate::pages::{Halt, small_step};
use crate::reads::Reader;
use crate::signals::rows_in_use;
use crate::waits::wait_on;
use abi::layout::{Errno, FileKind, LoadState, step};
use abi::{Refusal, Seen, Stop};
use core::cmp::Ordering;
use ground::ids::{InodeId, Owner, Slot};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::files::WaitSite;
use ground::tables::global;
use ground::tables::processes::Lives;
use ground::tables::store::{Load, head};

/// Why a step that changes a file has not been made, as the part beside the program hears it. When the disk has to bring something
/// first, the thread keeps the open file, because the same step is made again then.
#[inline(always)]
pub fn stop_of(halt: Halt, outside: &mut Outside, me: Caller, fd: i32, step: Step) -> Stop {
    match halt {
        Halt::Refused(Refusal::Needs) if me.has_threads() => {
            let kept = keep_file(outside, me.number(), fd, step);
            kept.err().unwrap_or(Refusal::Needs).into()
        }
        Halt::Refused(refusal) => refusal.into(),
        Halt::Cold(page) => ask_for(outside, me, fd, step, page, 1),
    }
}
#[inline(never)]
fn keep_file(outside: &mut Outside, caller: u32, fd: i32, step: Step) -> Result<(), Refusal> {
    let me = Caller::of(caller);
    lock::with(outside, me.worker, |locked| {
        hold(locked, me, opened(me, fd, step)?);
        Ok(())
    })
}

/// Has the disk Worker bring `count` pages of a file from `first` on, or fewer when others push them out of memory. Answers how the
/// call waits for that, or why it cannot.
#[inline(always)]
pub fn ask_for(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    step: Step,
    first: u32,
    count: u32,
) -> Stop {
    ask_and_wait(outside, me.number(), fd, step, first, count).unpack()
}
/// The caller is one number here, because all of it would need a stack.
#[inline(never)]
fn ask_and_wait(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    step: Step,
    first: u32,
    count: u32,
) -> Packed<Stop> {
    let me = Caller::of(caller);
    let asked = lock::with(outside, me.worker, |locked| {
        ask(locked, me, fd, step, first, count)
    });
    let (seen, is_new) = match asked {
        Ok(Some(asked)) => asked,
        Ok(None) => return Packed::new(Need::Previous.note(me.area()).into()),
        Err(refusal) => return Packed::new(refusal.into()),
    };
    wake_disk();
    // It may have answered before it could see who waits, and then it wakes nobody.
    let is_asked = me.slot.load().state().load() == Some(LoadState::Asked);
    let seen = if is_asked { seen } else { seen.over() };
    Packed::new(if is_new {
        Stop::FromDisk(seen)
    } else {
        Stop::StillAsked(seen)
    })
}
/// Answers how the call waits, and whether its question is a new one. Under the lock no other thread closes the file before this one
/// keeps it.
#[inline(always)]
fn ask(
    locked: Locked,
    me: Caller,
    fd: i32,
    step: Step,
    first: u32,
    count: u32,
) -> Result<Option<(Seen, bool)>, Refusal> {
    let file = opened(me, fd, step)?;
    // Before the hold, a different kind may have taken the descriptor. It may have no handle at all.
    if !file.row().kind().is(FileKind::Regular) {
        return Err(changed(locked.quiet(), file.row()));
    }
    // `O_PATH` opens a link, a FIFO or a socket as this kind too, and those have no bytes.
    if file.row().flags().get().is_path_only() {
        return Err(Errno::EBADF.into());
    }
    let reader = Reader::with_bytes(locked.quiet(), file);
    let row = me.slot.load();
    let state = row.state().load();
    if has_waited(me, step) {
        refused(row, Some(reader.inode), first)?;
    }
    if is_disk_gone() {
        return Err(Errno::EIO.into());
    }
    let is_new = state != Some(LoadState::Asked);
    if is_new {
        let count = worth_asking(answered_for(me, step, reader.inode), first, count);
        put_question(row, Some(reader.inode), first, count);
        // Either whoever loses the disk sees the question, or this sees that nobody will answer it.
        if is_disk_gone() {
            return Err(Errno::EIO.into());
        }
    }
    hold(locked, me, file);
    // Keeping the file and joining the wait list must commit together. For a previous user's request the bridge waits through
    // is_brought, which discards that answer even if it arrives before the next try.
    let seen = wait_on(locked, me.slot, global::disk_wait());
    let previous = !is_new && !has_waited(me, step);
    if !previous {
        keep_answer(locked, me);
    }
    Ok((!previous).then_some((seen, is_new)))
}
/// What the disk brings for this call stays in memory until the call had its turn, see [`Waiters`]. The page doesn't need this, and
/// couldn't wait for the lock to take it back.
#[inline(always)]
pub fn keep_answer(locked: Locked, me: Caller) {
    if me.worker != Owner::PAGE {
        locked.set(me.thread.wait_list(), WaitSite::of(global::disk_wait()));
    }
}
/// The threads for which the disk Worker has brought a page that stays in memory until they had their turn. Without that it could be
/// gone before they run, as often as they ask. For each it is only the first page that it has asked for: with that it gets on. The
/// page is anybody's again with the next question of the thread, and when its call is over, also because a handler begins, the program
/// stops or the thread ends.
#[derive(Clone, Copy)]
pub struct Waiters {
    from: u32,
    until: u32,
}
impl Waiters {
    /// All that there are, for as long as the lock is taken.
    #[inline(always)]
    pub fn now(quiet: Quiet) -> Waiters {
        let mut all = Waiters { from: 0, until: 0 };
        for slot in rows_in_use(quiet).filter(|&slot| has_answer(slot)) {
            if all.until == 0 {
                all.from = slot.index();
            }
            all.until = slot.index() + 1;
        }
        all
    }
    #[inline(always)]
    pub fn need(self, inode: InodeId, index: u32) -> bool {
        (self.from..self.until).map(Slot::at).any(|slot| {
            let row = slot.load();
            let behind = index.wrapping_sub(row.first().get());
            behind < kept_of(inode, row.count().get())
                && row.inode().is(Some(inode))
                && has_answer(slot)
        })
    }
}
/// How many of the `count` pages that a call has asked for stay. A short write to a volume in memory asks for both of its ends at once,
/// and needs them together.
#[inline(always)]
fn kept_of(inode: InodeId, count: u32) -> u32 {
    if count <= small_step() && !is_kept(inode.row().volume().get()) {
        count.max(1)
    } else {
        1
    }
}
/// The disk Worker has brought something for the call of this thread, and that is not over. The page's own calls say so themselves.
#[inline(always)]
fn has_answer(slot: Slot) -> bool {
    let (load, row) = (slot.load(), slot.row());
    let is_brought = load.state().load() == Some(LoadState::Done) && load.errno().is(0);
    is_brought
        && (row.wait_list().is(WaitSite::of(global::disk_wait()))
            || matches!(row.worker().get(), Lives::Elsewhere(_)))
}
/// The count for a page that has left again before the call saw all of its pages. The disk Worker brings one page for it.
const ALONE: u32 = 0;
/// How many pages to ask for from `first` on, of the `count` that the call wants. When this page has come for the call already, those
/// that came with it may have pushed it out, so there are fewer each time. One in front of the last question was there by then.
#[inline(always)]
fn worth_asking(answered: Option<&Load>, first: u32, count: u32) -> u32 {
    const FEWER: u32 = 4;
    let Some(row) = answered else {
        return count;
    };
    match first.cmp(&row.first().get()) {
        Ordering::Greater => count,
        Ordering::Equal => (row.count().get() / FEWER).min(count),
        Ordering::Less => ALONE,
    }
}
/// Only a wait for pages makes a reply ours. A save also sets AGAIN. A lane that starts over on a stack that can wait
/// treats a request left by its first try like any other previous request. The page retries without passing step bits.
#[inline(always)]
fn has_waited(me: Caller, step: Step) -> bool {
    step.0 & step::DISK != 0 || me.worker == Owner::PAGE
}
/// What the disk has brought last for this call, when that was of this file.
#[inline(always)]
fn answered_for(me: Caller, step: Step, inode: InodeId) -> Option<&'static Load> {
    let row = me.slot.load();
    let is_done = row.state().load() == Some(LoadState::Done) && row.inode().is(Some(inode));
    (has_waited(me, step) && is_done).then_some(row)
}
/// Whether a step that begins at the page `begin` ends before `page`, which is only on disk, instead of waiting for it. Only when one of
/// its pages has left while the call waited for another. With hardly any room they would push each other out for ever. That one has
/// come again [`ALONE`], and like this the call gets on by it.
#[inline(always)]
pub fn ends_before(me: Caller, step: Step, inode: InodeId, begin: u32, page: u32) -> bool {
    answered_for(me, step, inode)
        .is_some_and(|row| row.count().is(ALONE) && (begin..page).contains(&row.first().get()))
}
/// Whether the disk cannot bring this page for the call: it has tried, or it is gone.
#[inline(always)]
pub fn is_lost(me: Caller, step: Step, inode: InodeId, page: u32) -> bool {
    is_disk_gone() || has_waited(me, step) && refused(me.slot.load(), Some(inode), page).is_err()
}
/// Whether an earlier try of this call has asked the same, and the disk could not bring it.
#[inline(always)]
pub fn refused(row: &Load, of: Option<InodeId>, first: u32) -> Result<(), Refusal> {
    let is_same = row.inode().is(of) && row.first().is(first);
    if is_same && row.state().load() == Some(LoadState::Done) && !row.errno().is(0) {
        return Err(why(-row.errno().get()).into());
    }
    Ok(())
}
/// The row is this thread's own until its state says that it is asked.
#[inline(always)]
pub fn put_question(row: &Load, of: Option<InodeId>, first: u32, count: u32) {
    row.inode().without_lock().put(of);
    row.first().without_lock().put(first);
    row.count().without_lock().put(count);
    row.state().without_lock().store(LoadState::Asked);
}
#[inline(always)]
pub fn is_disk_gone() -> bool {
    head().is_disk_gone().load()
}
/// A call that waited for the disk is over, whatever ended it. What the disk has answered was for it alone.
#[unsafe(no_mangle)]
pub extern "C" fn file_over(caller: u32) {
    let me = Caller::of(caller);
    let area = me.area();
    area.asked_before().put(0);
    area.asked_save().put(0);
    let state = me.slot.load().state();
    state
        .without_lock()
        .replace(LoadState::Done, LoadState::None);
}
