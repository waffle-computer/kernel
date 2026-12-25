//! `poll`. What it asks about lies on the stage, one [`Question`] after the other, and there it puts the answers.
use crate::calls::{Caller, begin};
use crate::held::Step;
use crate::ready::{Halt, Now, asking, lists_of, readiness, wait_for_any};
use crate::waits::{wait_alone, wait_on};
use abi::questions::{Question, Ready};
use abi::{Reply, Stop};
use ground::bytes::Bytes;
use ground::lock::{Locked, Outside};
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::Descriptor;

/// Of so many files the answers have room on the stage.
pub const MOST: u32 = STAGE_BYTES / Question::BYTES;

/// How many of the first `count` questions have an answer. It waits for the first one, and is 0 only for a call that is late.
#[unsafe(no_mangle)]
pub extern "C" fn poll(caller: u32, count: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    ask_all(&mut outside, me, count.min(MOST), Step(how)).into()
}
#[inline(always)]
fn ask_all(outside: &mut Outside, me: Caller, count: u32, step: Step) -> Result<u32, Stop> {
    asking(outside, me, |locked, now| {
        let ready = answer_all(locked, me, now, count)?;
        if ready > 0 || step.is_late() {
            return Ok(ready);
        }
        wait_for_all(locked, me, count)?;
        // It is on all lists by now.
        Err(wait_for_any(me, wait_alone(me.slot)).into())
    })
}
#[inline(always)]
fn place(me: Caller, index: u32) -> &'static Bytes {
    me.area().staged(index * Question::BYTES)
}
#[inline(always)]
fn answer_all(locked: Locked, me: Caller, now: Now, count: u32) -> Result<u32, Halt> {
    let mut ready = 0;
    for index in 0..count {
        let place = place(me, index);
        let question = Question(place.long(0));
        if !question.is_of_file() {
            continue;
        }
        let answer = match me.descriptor(question.fd()).map(Descriptor::file) {
            Some(file) => readiness(locked, me.slot, now, file, question.want()).unpack()?,
            None => Ready::INVALID,
        };
        place.put_long(0, question.with_answer(answer).0);
        ready += answer.is_any() as u32;
    }
    Ok(ready)
}
/// The thread goes on every list. It stays there when one of them has woken it, and is woken once in vain by the others.
#[inline(always)]
fn wait_for_all(locked: Locked, me: Caller, count: u32) -> Result<(), Halt> {
    for index in 0..count {
        let question = Question(place(me, index).long(0));
        let descriptor = me
            .descriptor(question.fd())
            .filter(|_| question.is_of_file());
        let Some(file) = descriptor.map(Descriptor::file) else {
            continue;
        };
        let [first, second] = lists_of(locked, file, question.want(), Ready::NOTHING)?;
        if let Some(list) = first {
            wait_on(locked, me.slot, list);
        }
        if let Some(list) = second {
            wait_on(locked, me.slot, list);
        }
    }
    Ok(())
}
