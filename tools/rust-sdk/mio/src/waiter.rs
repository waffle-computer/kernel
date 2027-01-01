use mio::event::Event;
use mio::{Events, Poll, Registry, Token};
use std::io::{self, ErrorKind};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(20);
const QUIET: Duration = Duration::from_millis(100);

/// A `Poll` whose every wait ends, and says what it waited for.
pub struct Waiter {
    poll: Poll,
    events: Events,
}

impl Waiter {
    pub fn new() -> io::Result<Self> {
        let poll = Poll::new()?;
        let events = Events::with_capacity(8);
        Ok(Self { poll, events })
    }

    pub fn registry(&self) -> &Registry {
        self.poll.registry()
    }

    /// Waits for an event that `accept` takes. An earlier one can be about another direction.
    pub fn wait(&mut self, token: Token, accept: fn(&Event) -> bool, what: &str) -> io::Result<()> {
        let deadline = Instant::now() + LIMIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            self.poll.poll(&mut self.events, Some(left))?;
            let mut events = self.events.iter();
            if events.any(|event| event.token() == token && accept(event)) {
                return Ok(());
            }
            if left.is_zero() {
                let text = format!("{what} did not arrive within {LIMIT:?}");
                return Err(io::Error::new(ErrorKind::TimedOut, text));
            }
        }
    }

    /// Fails on an event for `token`. Another source may report again without a change.
    pub fn expect_nothing(&mut self, token: Token, after: &str) -> io::Result<()> {
        let deadline = Instant::now() + QUIET;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            self.poll.poll(&mut self.events, Some(left))?;
            let event = self.events.iter().find(|event| event.token() == token);
            assert!(event.is_none(), "{after}: {event:?}");
            if left.is_zero() {
                return Ok(());
            }
        }
    }
}

pub fn would_block<T: std::fmt::Debug>(result: io::Result<T>) {
    assert_eq!(result.unwrap_err().kind(), ErrorKind::WouldBlock);
}
