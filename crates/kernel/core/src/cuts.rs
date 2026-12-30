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
use ground::tables::processes::Process;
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
    // Read the path left by the host once, before looking it up or reporting the change.
    let given = Given::new(directory, true, bytes, Head64(a, b, c, d)).loaded(me);
    let ms = host::now(&outside);
    let left = edit(&mut outside, me.worker, |edit| {
        // Whether there is such a file counts only after this.
        is_size(size)?;
        // A handler that ran meanwhile has let go of the file, and then the path counts again.
        let kept = me.thread.cuts().get().filter(|_| is_later);
        let found = match kept {
            Some(_) => kept,
            None => begin_cut(edit, me, given, size)?,
        };
        let Some(inode) = found else {
            return Ok(false);
        };
        let size = size_of_file(size)?;
        // Others may have changed the file since the first step. All of this call comes before that, so it only takes more away, and it
        // is over when there is nothing to take.
        let row = inode.row();
        let is_over = kept.is_some() && (!row.aux().is(0) || row.size().get() < size);
        let is_more_left = !is_over && cut(edit, me, inode, size, ms)?;
        if is_more_left {
            keep(edit, me.thread, inode);
        } else {
            tell_cut(edit, me, given, inode);
            end_cut(*edit, me.thread);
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
/// The thread keeps this file for its call, which changes the length in several steps. A longer one has pages behind its end meanwhile.
#[inline(always)]
pub fn keep(edit: Edit, thread: &Process, inode: InodeId) {
    if thread.cuts().is(Some(inode)) {
        return;
    }
    end_cut(*edit, thread);
    edit.set(thread.cuts(), Some(inode));
    edit.add(inode.row().opens(), 1);
}
/// That call is over, or a handler runs in the middle of it and may jump out. The host knows how far the call was, and nobody hears of
/// that again. So what the file has behind its end goes, and a call that goes on after all charges it anew. Nothing to do when the
/// thread keeps no file.
#[inline(never)]
pub fn drop_kept(caller: u32) -> Result<(), Refusal> {
    let (me, mut outside) = begin(caller);
    while !me.thread.cuts().is(None) {
        edit(&mut outside, me.worker, |edit| {
            drop_step(edit, me.thread);
            Ok::<_, Refusal>(())
        })?;
    }
    Ok(())
}
/// The same for a thread whose Worker is gone, all under one lock.
#[inline(always)]
pub fn drop_kept_of(edit: Edit, thread: &Process) {
    while !thread.cuts().is(None) {
        drop_step(edit, thread);
        edit.savepoint();
    }
}
/// Frees as many pages behind the end as one change can, and lets go of the file with the last ones. Others may count on such pages for
/// a length of their own. They see that some are lost, and look again. The contents stay the same, and so does their time: whoever undoes
/// an allocation by that finds none of its pages here.
#[inline(never)]
fn drop_step(edit: Edit, thread: &Process) {
    let Some(inode) = thread.cuts().get() else {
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
        end_cut(*edit, thread);
    }
}
/// The thread keeps no file for its `truncate` any more. That call is over, or the thread has left in the middle of it. What is cut
/// stays cut.
#[inline(always)]
pub fn end_cut(me: Locked, thread: &Process) {
    if let Some(inode) = thread.cuts().get() {
        me.set(thread.cuts(), None);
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
