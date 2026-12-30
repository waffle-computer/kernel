//! `truncate`, which finds its file by a path. It opens nothing for that, so it also works when there is no room for one more open file.
//! A long file takes several steps. The thread keeps the file from the first to the last one, as on Linux. So they all cut the same
//! file, also when somebody gives it another name meanwhile, and it stays in memory.
use crate::asks;
use crate::calls::{Caller, Given, begin};
use crate::files::find_goal;
use crate::inodes::dirty_inode;
use crate::mappings::access;
use crate::names::use_less;
use crate::needs::Need;
use crate::notices::{By, tell, tell_found};
use crate::pages::{DIRECT, Halt, cut_pages, pages_of};
use crate::path::{Ending, charge_links};
use crate::proc;
use crate::stat::Head64;
use crate::writes::{is_size, size_of_file};
use abi::layout::{Errno, FileType, Wants, may, open_flag, told};
use abi::{Answer, Refusal};
use core::arch::wasm32::v128;
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::{InodeId, Node};
use ground::lock::Locked;
use ground::tables::processes::{Kept, Process};
use ground::tables::store::PAGE_BYTES;

/// Of a long file it takes only a part away, and answers 1. The same call goes on with `is_later`, until the answer is 0.
#[unsafe(no_mangle)]
pub extern "C" fn truncate_at(
    caller: u32,
    directory: i32,
    size: i64,
    is_later: bool,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let (me, mut outside) = begin(caller);
    access::begin_step(me.area());
    // Pages that a resize of this thread has charged and left. It has stopped without a word.
    if !is_later
        && me.thread.cuts().get().charged().is_some()
        && let Err(refusal) = drop_charged(caller)
    {
        return Err::<bool, _>(refusal).into();
    }
    // Read the path left by the host once, before looking it up or reporting the change.
    let given = Given::new(directory, true, bytes, Head64(a, b, c, d)).loaded(me);
    let ms = host::now(&outside);
    let left = edit(&mut outside, me.worker, |edit| {
        // Whether there is such a file counts only after this.
        is_size(size)?;
        let found = if is_later {
            me.thread.cuts().get().to_cut()
        } else {
            begin_cut(edit, me, given, size)?
        };
        let Some(inode) = found else {
            return Ok(false);
        };
        let size = size_of_file(size)?;
        // Others may have changed the file since the first step. All of this call comes before that, so it only takes more away, and it
        // is over when there is nothing to take.
        let row = inode.row();
        let is_over = is_later && (!row.aux().is(0) || row.size().get() < size);
        let is_more_left = !is_over && cut(edit, me, inode, size, ms)?;
        if !is_more_left {
            tell_cut(edit, me, given, inode);
            end_cut(*edit, me.thread);
        } else if !is_later {
            // One of a call that a handler has jumped out of.
            end_cut(*edit, me.thread);
            edit.set(me.thread.cuts(), Kept::ToCut(inode));
            edit.add(row.opens(), 1);
        }
        Ok::<_, Refusal>(is_more_left)
    });
    charge_links(&outside, me.area());
    left.into()
}

/// Which file it is, after a look at what the caller may do. None for one that is computed, and has nothing to cut.
#[inline(always)]
fn begin_cut(edit: Edit, me: Caller, given: Given, size: i64) -> Result<Option<InodeId>, Refusal> {
    let question = given.by(edit.quiet(), me)?;
    let inode = match find_goal(edit.quiet(), question)?.ending() {
        Ending::File(Node::Stored(inode)) => inode,
        // It has no size that somebody could change.
        Ending::Nameless(_) => return Err(Errno::EINVAL.into()),
        Ending::File(Node::Computed(link)) if proc::is_link(link) => {
            return Err(Errno::EINVAL.into());
        }
        Ending::File(Node::Computed(file)) => {
            proc::may_open(edit.quiet(), question.who.uid, file, open_flag::WRITE)?;
            size_of_file(size)?;
            return Ok(None);
        }
    };
    let row = inode.row();
    let mode = row.mode().get();
    if mode.is(FileType::Dir) {
        return Err(Errno::EISDIR.into());
    }
    // Before its mode counts, as on Linux.
    if !mode.is(FileType::File) {
        return Err(Errno::EINVAL.into());
    }
    if !question.who.may(row, mode, may::WRITE) {
        return Err(Errno::EACCES.into());
    }
    if size_of_file(size)? > 0.0 && !row.aux().is(0) {
        asks::contents(me.area(), inode, Wants::ToChange).unpack()?;
    }
    Ok(Some(inode))
}
/// Whether there is more to take away after this step.
#[inline(always)]
fn cut(edit: Edit, me: Caller, inode: InodeId, size: f64, ms: f64) -> Result<bool, Refusal> {
    access::resize(edit, me.number(), inode, size, ms)
        .unpack()
        .map_err(|halt| match halt {
            Halt::Refused(refusal) => refusal,
            Halt::Cold(page) => Need::Page(inode, page).note(me.area()),
            // Nobody changes a file while this has the lock.
            Halt::Torn => ground::trap(),
        })
}
/// A resize of this thread has charged pages behind the end. Whoever ends it before its time finds them by that. `by_path` says that the
/// thread keeps the file for this same call. If it keeps one for another, that call goes on after this handler and needs it. Then nobody
/// knows of the pages, and they stay until the file gets another length, like those of a stopped allocation.
#[inline(always)]
pub fn note_charged(edit: Edit, thread: &Process, inode: InodeId, by_path: bool) {
    match thread.cuts().get() {
        Kept::Charged(_) => {}
        Kept::ToCut(_) if by_path => edit.set(thread.cuts(), Kept::Charged(inode)),
        Kept::ToCut(_) => {}
        Kept::Nothing => {
            edit.set(thread.cuts(), Kept::Charged(inode));
            edit.add(inode.row().opens(), 1);
        }
    }
}
/// The resize is over, or a handler runs in the middle of it and may jump out. The host knows how far it was, and nobody hears of that
/// again. So the pages go, and a resize that goes on after all charges them anew. The file of a `truncate` that cuts stays.
#[inline(never)]
pub fn drop_charged(caller: u32) -> Result<(), Refusal> {
    let (me, mut outside) = begin(caller);
    while me.thread.cuts().get().charged().is_some() {
        edit(&mut outside, me.worker, |edit| {
            drop_step(edit, me.thread);
            Ok::<_, Refusal>(())
        })?;
    }
    Ok(())
}
/// The thread resizes this file now. One of the page stops without a word when somebody has the lock, and then the next can be about
/// another file. What the first has charged goes before that, in steps of their own. Answers whether this was one.
#[inline(always)]
pub fn drop_other(edit: Edit, thread: &Process, inode: InodeId) -> bool {
    let has_other = thread
        .cuts()
        .get()
        .charged()
        .is_some_and(|other| other != inode);
    if has_other {
        drop_step(edit, thread);
    }
    has_other
}
/// [`drop_charged`] for a thread whose Worker is gone, all under one lock.
#[inline(always)]
pub fn drop_charged_of(edit: Edit, thread: &Process) {
    while thread.cuts().get().charged().is_some() {
        drop_step(edit, thread);
        edit.savepoint();
    }
}
/// Frees as many pages behind the end as one change can, and lets go of the file with the last ones. Others may count on such pages for
/// a length of their own. They see that some are lost, and look again. The contents stay the same, and so does their time: whoever undoes
/// an allocation by that finds none of its pages here.
#[inline(never)]
fn drop_step(edit: Edit, thread: &Process) {
    let Some(inode) = thread.cuts().get().charged() else {
        return;
    };
    let row = inode.row();
    let size = row.size().get();
    edit.open(inode);
    // Without a page of the map in memory, a cut looks only at pages before the old end. A growth can have stopped among the first ones,
    // which are in the row itself. An ordinary cut never finds any there, so only this looks.
    let looked = size.max((DIRECT * PAGE_BYTES) as f64);
    let left = cut_pages(edit, inode, looked, size);
    dirty_inode(edit, inode);
    if left <= pages_of(size) {
        end_charged(*edit, thread);
    }
}
/// The pages are in the file, or gone.
#[inline(always)]
pub fn end_charged(me: Locked, thread: &Process) {
    if thread.cuts().get().charged().is_some() {
        end_cut(me, thread);
    }
}
/// The thread keeps no file for its `truncate` any more. That call is over, or the thread has left in the middle of it. What is cut
/// stays cut.
#[inline(always)]
pub fn end_cut(me: Locked, thread: &Process) {
    if let Some(inode) = thread.cuts().get().inode() {
        me.set(thread.cuts(), Kept::Nothing);
        use_less(me, inode);
    }
}
/// Once for the whole call.
#[inline(always)]
fn tell_cut(edit: Edit, me: Caller, given: Given, inode: InodeId) {
    match given.by(edit.quiet(), me) {
        Ok(question) => tell_found(*edit, told::WRITTEN, inode, question),
        // The descriptor where the path starts is closed by now.
        Err(_) => tell(*edit, told::WRITTEN, inode, By::Unknown, 0),
    }
}
