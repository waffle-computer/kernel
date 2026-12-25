//! What is told when a file is opened and closed. While somebody watches, an open file remembers the name by which it was found, so
//! that nobody has to go through all names later.
use super::telling::{By, tell_watchers};
use super::{is_heard, tell_open};
use crate::leaf::{Last, Leaf, entry_with};
use crate::path::{LOOP_MAX, SLASH, Who, lay_out_link, size_of_link};
use crate::stat::{Head64, Question};
use abi::layout::{FileType, open_flag, told};
use ground::ids::{EntryId, HandleId, InodeId, Node};
use ground::lock::{Locked, Quiet};
use ground::tables::area::Side;
use ground::tables::processes::Process;
use ground::tables::store::Handle;
use ground::word::Named;

/// What can happen to a file through an open one.
pub const OF_OPEN_FILES: i32 = told::READ
    | told::WRITTEN
    | told::ATTRIBUTES
    | told::CLOSED_WRITER
    | told::CLOSED_READER
    | told::OPENED;

/// Whether anybody is told that it is opened and closed. Not of a mere name. The handles that TypeScript makes for a call on a path
/// tell nothing either, but they never have a descriptor, so none of them comes here.
#[inline(always)]
fn is_noted(handle: &Handle) -> bool {
    handle.flags().get() & open_flag::PATH == 0
}

// Opening

/// The name that a path ends with, or the one that its links lead to, when that is one of this file. Nobody asks for it unless
/// somebody wants to hear of open files. A directory has one name, which is found without this.
#[inline(always)]
pub fn name_behind(quiet: Quiet, question: Question, inode: InodeId) -> Option<EntryId> {
    if !is_heard(OF_OPEN_FILES) || inode.row().mode().get().is(FileType::Dir) {
        return None;
    }
    question.lay_out();
    let mut at = question;
    for _ in 0..=LOOP_MAX {
        let leaf = Leaf::of(quiet, at).ok()?;
        let Last::Name(name) = leaf.last else {
            return None;
        };
        // What a link of `/proc` leads to is found without a name.
        let Node::Stored(parent) = leaf.parent else {
            return None;
        };
        let entry = entry_with(at.area, parent, name).ok()??;
        let child = entry.row().child().get()?;
        if child == inode {
            return Some(entry);
        }
        if !child.row().mode().get().is(FileType::Link) {
            return None;
        }
        at.bytes = size_of_link(child)?;
        lay_out_link(at.area, Side::First, child, at.bytes);
        at.start = if at.area.path(Side::First).byte(0) == SLASH {
            Node::ROOT
        } else {
            leaf.parent
        };
    }
    None
}
/// Something happened to a file that `question` has led to, and that no program has opened for it. `change` is one of the bits in
/// `layout::told`.
#[inline(always)]
pub fn tell_found(me: Locked, change: i32, inode: InodeId, question: Question) {
    if is_heard(change) {
        question.lay_out();
        tell_by_path(
            me,
            change,
            inode,
            question.who,
            question.thread,
            question.start,
            question.bytes,
        );
    }
}
/// The path is in the area.
#[inline(never)]
fn tell_by_path(
    me: Locked,
    change: i32,
    inode: InodeId,
    who: Who,
    thread: &'static Process,
    start: Node,
    bytes: u32,
) {
    let area = me.worker().area();
    let question = Question {
        area,
        who,
        thread,
        start,
        bytes,
        follow: true,
        path: Head64::at(area.path(Side::First)),
    };
    let name = name_behind(me.quiet(), question, inode);
    tell_watchers(me, change, inode, name.map_or(By::Unknown, By::Name), 0);
}
/// A path has led to this file, and `handle` is new. `is_emptied`: what was in it is gone.
#[inline(always)]
pub fn tell_opened(
    me: Locked,
    handle: HandleId,
    inode: InodeId,
    name: Option<EntryId>,
    is_emptied: bool,
) {
    if is_heard(OF_OPEN_FILES) {
        tell_of_new(me, handle, inode, name, is_emptied);
    }
}
#[inline(never)]
fn tell_of_new(
    me: Locked,
    handle: HandleId,
    inode: InodeId,
    name: Option<EntryId>,
    is_emptied: bool,
) {
    if let Some(name) = name {
        me.set(handle.row().dir_at(), name.word());
    }
    if is_noted(handle.row()) {
        tell_open(me, told::OPENED, inode, handle);
    }
    if is_emptied {
        tell_open(me, told::WRITTEN, inode, handle);
    }
}

// Closing

/// Whether somebody wants to hear that this one is closed.
#[inline(always)]
pub fn is_told_of_end(handle: HandleId) -> bool {
    is_heard(told::CLOSED_WRITER | told::CLOSED_READER) && is_noted(handle.row())
}
/// Before the handle goes.
#[inline(always)]
pub fn tell_closing(me: Locked, handle: HandleId, inode: InodeId) {
    if !is_told_of_end(handle) {
        return;
    }
    let is_writer = handle.row().flags().get() & open_flag::WRITE != 0;
    let change = if is_writer {
        told::CLOSED_WRITER
    } else {
        told::CLOSED_READER
    };
    tell_open(me, change, inode, handle);
}
