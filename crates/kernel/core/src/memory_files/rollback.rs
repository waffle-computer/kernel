//! A batch covers at most one leaf. The bitmap is the set of entries that
//! were holes when this caller acquired the lock for that batch.
use super::allocate::PAGE_NUMBER;
use crate::calls::begin;
use crate::held::Step;
use crate::inodes::{Times, dirty_inode, is_kept};
use crate::pages::{DOUBLE, drop_map, free_page, word_of};
use crate::writes::target_of;
use abi::layout::{page_state, step};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::InodeId;
use ground::tables::store::{PAGE_WORDS, Place};

/// The transaction that failed has already been undone. Even a write
/// in place invalidates the proof for the previous committed batch.
#[unsafe(no_mangle)]
pub extern "C" fn undo_allocation(
    caller: u32,
    fd: i32,
    before: u32,
    contents: i64,
    added: u64,
    maps: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    edit(&mut outside, me.worker, |edit| {
        let inode = target_of(Some(edit.quiet()), me, fd, Step(step::LATER))?.inode;
        let row = inode.row();
        if !row.contents().is(contents) {
            return Ok::<_, Refusal>(());
        }
        edit.open(inode);
        let from = before & PAGE_NUMBER;
        let removed = remove_pages(edit, inode, from, added);
        if removed == 0 {
            return Ok(());
        }
        if removed == added.count_ones() && maps > 0 {
            remove_maps(edit, inode, from, maps);
        }
        edit.add(inode.losses(), 1);
        edit.set(row.contents(), Times::take(edit.quiet(), ms).latest);
        dirty_inode(edit, inode);
        Ok(())
    })
    .into()
}

/// A page that reached disk, or that the disk Worker has taken, stays
/// charged. It may already have a saved place that this edit cannot undo.
#[inline(never)]
fn remove_pages(edit: Edit, inode: InodeId, from: u32, mut added: u64) -> u32 {
    let row = inode.row();
    let state = if is_kept(row.volume().get()) {
        page_state::DIRTY
    } else {
        0
    };
    let mut removed = 0;
    while added != 0 {
        let index = from + added.trailing_zeros();
        added &= added - 1;
        let Some(word) = word_of(row, index) else {
            break;
        };
        let Place::In(page) = word.get() else {
            continue;
        };
        if !page.row().state().is(state) {
            continue;
        }
        edit.set(word, Place::Hole);
        free_page(edit, page);
        removed += 1;
    }
    removed
}

/// These maps were absent before the batch. No other writer has changed
/// the file since, and all of the batch's entries have gone.
#[inline(always)]
fn remove_maps(edit: Edit, inode: InodeId, from: u32, maps: u32) {
    let row = inode.row();
    if from < DOUBLE {
        drop_map(edit, row.indirect());
        return;
    }
    let Place::In(outer) = row.double().get() else {
        return;
    };
    let index = (from - DOUBLE) / PAGE_WORDS;
    drop_map(edit, outer.map().at(index));
    if maps == 2 {
        drop_map(edit, row.double());
    }
}
