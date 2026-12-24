//! Which functions check in as they are entered.
//!
//! A loop checks in on every turn, so only calls can keep a program from its next check for long,
//! in two ways: when they go in a circle, and when a tree of them is large, since forty functions
//! that each call the next one twice make 2^40 calls. So one function on every circle gets a
//! check, and so does every function under which [`MOST_CALLS`] calls could otherwise go by
//! without one. All others are entered for free.
//!
//! One walk through the calls, depth first, decides both. Every circle has a call that leads back
//! to a function the walk is still under, and that function gets the check. When the call goes
//! through a table, the caller gets it, since the functions the table can hold are many.

use super::calls::Calls;
use alloc::vec;
use alloc::vec::Vec;

/// The calls that one call of a function without a check may make in all, itself included.
///
/// Nothing limits the calls of a function that has a check: it can call any number of functions
/// without one, and each of them can make this many. So the time to the next host call, which is
/// [`INTERVAL`](super::INTERVAL) checks away, always ends but grows with the size of a function.
/// One with 4,000 calls, made for it in 8 KB, took a second. The longest way between two checks of
/// a released program has 33,130 calls.
const MOST_CALLS: u32 = 64;

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    New,
    /// The walk is under it.
    Open,
    Done,
}

struct Step {
    node: u32,
    /// How many of its callees the walk has seen.
    seen: usize,
    /// The calls without a check that one call of it makes: the sum for a function, and the most
    /// that any of them makes for a type.
    calls: u32,
}

struct Walk<'c> {
    calls: &'c Calls,
    checks: Vec<bool>,
    states: Vec<State>,
    /// The result of each node that is done.
    totals: Vec<u32>,
    path: Vec<Step>,
}

/// Whether each defined function gets a check. The functions of `kept`, by index in the module,
/// have one in any case.
pub(super) fn choose(calls: &Calls, kept: &[u32]) -> Vec<bool> {
    let nodes = calls.nodes() as usize;
    let mut walk = Walk {
        calls,
        checks: vec![false; nodes],
        states: vec![State::New; nodes],
        totals: vec![0; nodes],
        path: Vec::new(),
    };
    for function in kept {
        walk.checks[(function - calls.imported) as usize] = true;
    }
    for function in 0..calls.functions {
        if walk.states[function as usize] == State::New {
            walk.from(function);
        }
    }
    walk.checks.truncate(calls.functions as usize);
    walk.checks
}

impl Walk<'_> {
    fn from(&mut self, root: u32) {
        self.open(root);
        while let Some(step) = self.path.last_mut() {
            let callee = self.calls.of(step.node).get(step.seen).copied();
            step.seen += 1;
            match callee {
                Some(callee) => self.follow(callee),
                None => self.close(),
            }
        }
    }

    fn open(&mut self, node: u32) {
        self.states[node as usize] = State::Open;
        self.path.push(Step {
            node,
            seen: 0,
            calls: u32::from(self.calls.is_function(node)),
        });
    }

    fn follow(&mut self, callee: u32) {
        if self.checks[callee as usize] {
            return;
        }
        match self.states[callee as usize] {
            State::New => self.open(callee),
            State::Done => self.add(self.totals[callee as usize]),
            State::Open => self.circle(callee),
        }
    }

    fn circle(&mut self, callee: u32) {
        let caller = self.path.last().map_or(callee, |step| step.node);
        let checked = if self.calls.is_function(callee) {
            callee
        } else {
            caller
        };
        self.checks[checked as usize] = true;
    }

    fn close(&mut self) {
        let Some(step) = self.path.pop() else {
            return;
        };
        let node = step.node as usize;
        if self.calls.is_function(step.node) && step.calls > MOST_CALLS {
            self.checks[node] = true;
        }
        self.totals[node] = if self.checks[node] { 0 } else { step.calls };
        self.states[node] = State::Done;
        self.add(self.totals[node]);
    }

    fn add(&mut self, calls: u32) {
        let Some(step) = self.path.last_mut() else {
            return;
        };
        step.calls = if self.calls.is_function(step.node) {
            step.calls.saturating_add(calls)
        } else {
            step.calls.max(calls)
        };
    }
}
