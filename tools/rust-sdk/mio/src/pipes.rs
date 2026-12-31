use crate::waiter::{Waiter, would_block};
use mio::event::Event;
use mio::unix::pipe;
use mio::{Interest, Token};
use std::io::{self, Read, Write};

const WRITER: Token = Token(1);
const READER: Token = Token(2);
const RENAMED: Token = Token(3);

pub fn check() -> io::Result<()> {
    let (mut writer, mut reader) = pipe::new()?;
    let mut waiter = Waiter::new()?;
    let mut buffer = [0; 8];
    would_block(reader.read(&mut buffer));
    let registry = waiter.registry();
    registry.register(&mut writer, WRITER, Interest::WRITABLE)?;
    registry.register(&mut reader, READER, Interest::READABLE)?;
    waiter.wait(WRITER, Event::is_writable, "room in an empty pipe")?;

    writer.write_all(b"one")?;
    waiter.wait(READER, Event::is_readable, "the first pipe bytes")?;
    let registry = waiter.registry();
    registry.reregister(&mut reader, RENAMED, Interest::READABLE)?;
    waiter.wait(
        RENAMED,
        Event::is_readable,
        "unread bytes under a new token",
    )?;
    assert_eq!(reader.read(&mut buffer)?, 3);
    would_block(reader.read(&mut buffer));

    waiter.registry().deregister(&mut reader)?;
    writer.write_all(b"two")?;
    waiter.expect_nothing(RENAMED, "pipe bytes after deregistration")?;
    let registry = waiter.registry();
    registry.register(&mut reader, READER, Interest::READABLE)?;
    waiter.wait(READER, Event::is_readable, "bytes from before registration")?;
    assert_eq!(reader.read(&mut buffer)?, 3);
    drop(writer);
    waiter.wait(READER, Event::is_read_closed, "the end of the pipe")?;
    assert_eq!(reader.read(&mut buffer)?, 0);
    Ok(())
}
