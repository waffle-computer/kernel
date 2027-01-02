//! `fsync`, `fdatasync` and `sync`. The disk Worker saves everything together, so each of these waits until it has saved what there was
//! when the call began, whatever file that is in. A file that is only in memory has nothing to wait for, as on Linux.
use crate::calls::{ANOTHER_BY_NOW, Behind, Caller, begin, handle_of, node_at};
use crate::mappings;
use crate::waits::wait_on;
use abi::layout::{Durable, Errno, store};
use abi::{LongAnswer, Numbered, Refusal, Reply, Stop};
use ground::edit::Edit;
use ground::ids::Node;
use ground::lock::{self, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::global;
use ground::tables::store::head;

/// Asks for that with an open file. The answer is 0 when there is nothing to wait for, and otherwise what [`saved`] has to hear.
#[unsafe(no_mangle)]
pub extern "C" fn save(caller: u32, fd: i32) -> LongAnswer {
    let me = Caller::of(caller);
    let is_for_disk = match me.is_alone().then(|| is_open_for_disk(None, me, fd)) {
        None | Some(Err(ANOTHER_BY_NOW)) => look_locked(caller, fd).unpack(),
        Some(told) => told,
    };
    match is_for_disk {
        Ok(true) => ask(caller),
        Ok(false) => Ok::<_, Refusal>(NOTHING).into(),
        Err(refusal) => Err::<u64, _>(refusal).into(),
    }
}
/// Asks for it without one. The answer is as that of [`save`].
#[unsafe(no_mangle)]
pub extern "C" fn save_all(caller: u32) -> LongAnswer {
    ask(caller)
}
/// Waits until the disk Worker has done what `ticket` stands for.
#[unsafe(no_mangle)]
pub extern "C" fn saved(caller: u32, ticket: i32) -> Reply {
    let (me, mut outside) = begin(caller);
    wait_for(&mut outside, me, ticket).into()
}

const NOTHING: u64 = 0;

/// Another thread could close the file in the middle of the look, and then the row may be that of a file in memory.
#[inline(never)]
fn look_locked(caller: u32, fd: i32) -> Packed<Result<bool, Refusal>> {
    let (me, mut outside) = begin(caller);
    Packed::new(lock::with(&mut outside, me.worker, |locked| {
        is_open_for_disk(Some(locked.quiet()), me, fd)
    }))
}
/// Whether the file is in the volume that a disk can have. The others are only in memory, and nobody can save what is in `/proc`.
#[inline(always)]
fn is_open_for_disk(quiet: Option<Quiet>, me: Caller, fd: i32) -> Result<bool, Refusal> {
    let file = me.file(fd)?;
    Behind::of(file.kind().get()).stored_or(quiet, file, Errno::EINVAL)?;
    match node_at(quiet, handle_of(quiet, file)?)? {
        Node::Stored(inode) => Ok(inode.row().volume().is(store::FIRST_VOLUME)),
        Node::Computed(_) => Err(Errno::EINVAL.into()),
    }
}
/// Both calls come here, and what looks under the lock would need a stack if each of them had a copy.
#[inline(never)]
fn ask(caller: u32) -> LongAnswer {
    let (me, mut outside) = begin(caller);
    ask_disk(&mut outside, me).into()
}
#[inline(always)]
fn ask_disk(outside: &mut Outside, me: Caller) -> Result<u64, Refusal> {
    let head = head();
    if head.is_disk_gone().load() {
        return Err(Errno::EIO.into());
    }
    // Without a disk nothing can be saved, so nobody waits for it, as on Linux.
    if !head.durable().is(Durable::Disk) {
        return Ok(NOTHING);
    }
    let is_saved = lock::with(outside, me.worker, |locked| {
        Ok::<bool, Refusal>(is_all_saved(locked.quiet()))
    })?;
    if is_saved {
        return Ok(NOTHING);
    }
    // One ticket too many does no harm, and the disk Worker looks for what there is to do whenever it is awake.
    Ok(ask_for_save() as u32 as u64)
}
/// Has the disk Worker save everything. The answer is the ticket for that.
#[inline(always)]
pub fn ask_for_save() -> i32 {
    let head = head();
    let want = head.sync_want().without_lock();
    let mut ticket = want.add_one();
    // That says that there is nothing to wait for.
    if ticket == 0 {
        ticket = want.add_one();
    }
    // This doesn't say that the disk Worker is awake, although it soon is. A Worker can end between saying that and the wake, and then no
    // later change wakes it any more. Only with the lock does somebody put that right. So the next change may wake it once more, which
    // does no harm.
    head.disk_wake().without_lock().wake();
    ticket
}
/// What the last save could not write may be in no list any more. Then `is_committing` stays true until a save has worked. While the
/// site's data may be gone, only the disk Worker can say it.
#[inline(always)]
fn is_all_saved(quiet: Quiet) -> bool {
    let head = head();
    head.sync_errno().is(0)
        && head.is_committing().is(false)
        && head.is_marked().get()
        && !is_in_doubt()
        && !has_changes()
        && !mappings::has_unsaved(quiet)
}
/// Whether the disk Worker still has to look if the volume's file is the site's. Nobody needs the lock to begin or to end a doubt.
#[inline(always)]
fn is_in_doubt() -> bool {
    let head = head();
    head.doubts_settled().load() != head.file_doubts().load()
}
/// Whether the disk Worker had something to do before this change began: something to save, or files to give back. What the change
/// itself has put on these lists is no reason to wait, because nobody saves that before it is over.
#[inline(always)]
pub fn had_changes(edit: Edit) -> bool {
    let head = head();
    let lists = [
        head.dirty_inodes(),
        head.dirty_entries(),
        head.dirty_pages(),
    ];
    lists.iter().any(|list| edit.before(list) != store::END)
        || edit.before(head.dying().raw()) != 0
        || head.is_committing().load()
}
/// Whether anything was changed since the disk Worker has begun to save the last time.
#[inline(always)]
pub fn has_changes() -> bool {
    let head = head();
    !head.dirty_inodes().is(store::END)
        || !head.dirty_entries().is(store::END)
        || !head.dirty_pages().is(store::END)
}
#[inline(always)]
fn wait_for(outside: &mut Outside, me: Caller, ticket: i32) -> Result<u32, Stop> {
    if !is_done(ticket) {
        let seen = lock::with(outside, me.worker, |locked| {
            Ok::<_, Refusal>(wait_on(locked, me.slot, global::disk_wait()))
        })?;
        // It may have been done before it could see who waits, and then it wakes nobody.
        if !is_done(ticket) {
            return Err(Stop::NotYet(seen));
        }
    }
    outcome()?;
    Ok(0)
}
/// Whether the disk Worker has done what the ticket stands for, or never will.
#[inline(always)]
pub fn is_done(ticket: i32) -> bool {
    let head = head();
    head.is_disk_gone().load() || head.sync_done().load().wrapping_sub(ticket) >= 0
}
/// What came of that.
#[inline(always)]
pub fn outcome() -> Result<(), Refusal> {
    let head = head();
    if head.is_disk_gone().load() {
        return Err(Errno::EIO.into());
    }
    match head.sync_errno().load() {
        0 => Ok(()),
        number => Err(Errno::from_number(number).unwrap_or(Errno::EIO).into()),
    }
}
