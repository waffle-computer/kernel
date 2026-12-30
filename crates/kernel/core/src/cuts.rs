//! `truncate`, which finds its file by a path. It opens nothing for that, so it also works when there is no room for one more open file.
//! A long file takes several steps. The thread keeps the file from the first to the last one, as on Linux. So they all cut the same
//! file, also when somebody gives it another name meanwhile, and it stays in memory.
use crate::asks;
use crate::calls::{Caller, Given, begin};
use crate::files::find_goal;
use crate::mappings::access;
use crate::names::use_less;
use crate::needs::Need;
use crate::notices::{By, tell, tell_found};
use crate::pages::Halt;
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
        let found = if is_later {
            me.thread.cuts().get()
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
            edit.set(me.thread.cuts(), Some(inode));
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
