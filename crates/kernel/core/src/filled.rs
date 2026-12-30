//! How many pages of a file there are. The others are holes, which take no room.
use crate::pages::DIRECT;
use crate::stat::shown;
use abi::layout::store;
use core::arch::wasm32::*;
use ground::Cut;
use ground::ids::InodeId;
use ground::tables::area::{Area, Found};
use ground::tables::store::{Inode, PAGE_BYTES, PAGE_WORDS, Place};
use ground::word::Named;

/// So many places are looked at together, which have so many bytes.
const PLACES: u32 = 4;
const VECTOR: u32 = 16;
/// Above the number of the inode, where the answer to `stat` says how many pages there are: nobody has counted them yet.
const LATER: u32 = 1 << 31;

/// How many pages of a file there are, for `stat`. When it has a map, `counted` has to count them.
#[inline(always)]
pub fn pages_or_later(inode: InodeId) -> u32 {
    let row = inode.row();
    let all = pages_in(row.size().get() as u64);
    if !row.aux().is(0) {
        // There are no holes in contents from outside of the volume.
        return all;
    }
    if all > DIRECT {
        return LATER | inode.number();
    }
    near(row, all)
}
#[inline(always)]
fn pages_in(bytes: u64) -> u32 {
    bytes.div_ceil(PAGE_BYTES as u64) as u32
}
/// The last step of `stat`: puts the number of pages into an answer that is right in everything else. A map takes a while, so the
/// caller has no lock here, and doesn't look again when the file changes. The number may be from the middle of such a change.
#[inline(always)]
pub fn counted(area: &Area, found: &'static Found) -> &'static Found {
    if found.device_or_pages().get() & LATER != 0 {
        count(area, found);
    }
    found
}
#[inline(never)]
fn count(area: &Area, found: &Found) {
    /// Above it are the type and the volume.
    const TYPE: u32 = 16;
    let Some(inode) = InodeId::from_word((found.device_or_pages().get() & !LATER) as i32) else {
        return;
    };
    let row = inode.row();
    let all = pages_in(found.size().get() as u64);
    let there = near(row, DIRECT) + far(row, all.saturating_sub(DIRECT));
    area.fence().settle_loads();
    // Another file may have the row by now, or nobody. Then none can say what this one had, and it must not look like one with holes.
    let now = shown(row.mode().get(), row.volume().get());
    let is_same = found.file().is(row.file().get() & !store::ON_DISK)
        && found.mode().get() >> TYPE == now >> TYPE;
    let pages = if is_same { there } else { all };
    found.device_or_pages().put(pages);
}
/// Of the first `most`, which the inode names itself.
#[inline(always)]
fn near(row: &Inode, most: u32) -> u32 {
    let places = row.direct().iter().take(most as usize);
    places.map(|place| u32::from(!place.is(Place::Hole))).sum()
}
/// Of the first `all` behind those that the inode names itself. A page of the map that is only on disk counts as if it had no hole,
/// because `stat` doesn't wait for the disk. Torn numbers lead to pages that exist.
#[inline(never)]
fn far(row: &Inode, all: u32) -> u32 {
    let first = within(row.indirect().get(), all);
    let rest = all.saturating_sub(PAGE_WORDS);
    let maps = match row.double().get() {
        Place::Hole => return first,
        Place::OnDisk => return first + rest,
        Place::In(page) => page.map(),
    };
    let mut count = first;
    for index in 0..rest.div_ceil(PAGE_WORDS).min(PAGE_WORDS) {
        count += within(maps.at(index).get(), rest - index * PAGE_WORDS);
    }
    count
}
/// Of the first `most` places in a page of the map.
#[inline(always)]
fn within(map: Place, most: u32) -> u32 {
    let most = most.min(PAGE_WORDS);
    let page = match map {
        Place::Hole => return 0,
        Place::OnDisk => return most,
        Place::In(page) => page,
    };
    let whole = most / PLACES;
    let bytes = page.bytes();
    // Each hole takes one away.
    let mut there = i32x4_splat(whole as i32);
    for step in 0..whole {
        there = i32x4_add(there, i32x4_eq(bytes.vector(step * VECTOR), i32x4_splat(0)));
    }
    let two = i32x4_add(there, i32x4_shuffle::<2, 3, 0, 1>(there, there));
    let mut count = (i32x4_extract_lane::<0>(two) + i32x4_extract_lane::<1>(two)) as u32;
    for index in whole * PLACES..most {
        count += u32::from(!page.map().at(index).is(Place::Hole));
    }
    count
}
