//! `inotify_add_watch`, `inotify_rm_watch`, and what turns a descriptor for them into one of the page. It is made in `objects`, as
//! every other one.
use super::telling::is_directory;
use super::{add, remove};
use crate::attributes::may_use;
use crate::calls::{Caller, Given, begin};
use crate::files::find_goal;
use crate::outside::not_there;
use crate::path::Ending;
use crate::proc;
use crate::stat::Head64;
use abi::layout::{Errno, FileKind, InotifyState, may, watch_bit};
use abi::{Answer, Refusal};
use core::arch::wasm32::v128;
use ground::ids::{InotifyId, Node};
use ground::lock;
use ground::tables::notices::Heard;

/// The number of the watch on what the path leads to, as for `stat` with the flags in `mask`.
#[unsafe(no_mangle)]
pub extern "C" fn watch_file(
    caller: u32,
    directory: i32,
    fd: i32,
    mask: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let follows = mask & watch_bit::DONT_FOLLOW == 0;
    let given = Given::new(directory, follows, bytes, Head64(a, b, c, d));
    lock::with(&mut outside, me.worker, |locked| {
        let inotify = inotify_of(me, fd, mask)?;
        let quiet = locked.quiet();
        let asked = given.by(quiet, me)?;
        let goal = match find_goal(quiet, asked) {
            // A page watch only observes names already present. Programs can ask the page to bring a missing name.
            Err(Refusal::FromPage) if inotify.row().state().is(InotifyState::Page) => {
                return Err(Errno::ENOENT.into());
            }
            result => result?,
        };
        let is_directory = match goal.ending() {
            Ending::File(Node::Stored(inode)) => is_directory(inode),
            Ending::File(Node::Computed(file)) => proc::is_directory(file),
            Ending::Nameless(_) => false,
        };
        if mask & watch_bit::ONLYDIR != 0 && !is_directory {
            return Err(Errno::ENOTDIR.into());
        }
        may_use(quiet, caller, asked.who, goal, may::READ).unpack()?;
        // Nothing is ever told about what has no name. Its watch only needs a number, and has that by the link.
        add(locked, inotify, goal.named(), mask)
    })
    .map_err(not_there)
    .into()
}
/// What Linux looks at before the path.
#[inline(always)]
pub fn inotify_of(me: Caller, fd: i32, mask: i32) -> Result<InotifyId, Refusal> {
    const BOTH: i32 = watch_bit::MASK_ADD | watch_bit::MASK_CREATE;
    if !Heard::takes(mask) {
        return Err(Errno::EINVAL.into());
    }
    let row = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
    if mask & BOTH == BOTH || !row.kind().is(FileKind::Inotify) {
        return Err(Errno::EINVAL.into());
    }
    Ok(row.inotify().get())
}
#[unsafe(no_mangle)]
pub extern "C" fn stop_watching_file(caller: u32, fd: i32, number: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let inotify = inotify_of(me, fd, watch_bit::CHANGES)?;
        Ok::<_, Refusal>(remove(locked, inotify, number)?)
    })
    .into()
}
/// News for this descriptor wake the page from now on. It sleeps on a word of the watcher, and on no list. Answers which watcher
/// that is.
#[unsafe(no_mangle)]
pub extern "C" fn watch_for_page(caller: u32, fd: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let inotify = inotify_of(me, fd, watch_bit::CHANGES)?;
        locked.set(inotify.row().state(), InotifyState::Page);
        Ok::<_, Refusal>(inotify)
    })
    .into()
}
