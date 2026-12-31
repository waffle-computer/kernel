use crate::signals::hash;
use libc::*;

/// timegm overwrites the hidden field with bytes from its stack, so it takes no part.
pub fn equality() {
    let seconds: time_t = 1_720_000_000;
    let mut base: tm = unsafe { core::mem::zeroed() };
    assert!(!unsafe { gmtime_r(&seconds, &mut base) }.is_null());
    let mut normalized = base;
    assert_eq!(unsafe { timegm(&mut normalized) }, seconds);
    let mut hidden = base;
    hidden.__tm_nsec = !base.__tm_nsec;
    for same in [normalized, hidden] {
        assert_eq!(base, same);
        assert_eq!(hash(&base), hash(&same));
    }

    let changes: [fn(&mut tm); 11] = [
        |time| time.tm_sec += 1,
        |time| time.tm_min += 1,
        |time| time.tm_hour += 1,
        |time| time.tm_mday += 1,
        |time| time.tm_mon += 1,
        |time| time.tm_year += 1,
        |time| time.tm_wday += 1,
        |time| time.tm_yday += 1,
        |time| time.tm_isdst += 1,
        |time| time.tm_gmtoff += 1,
        |time| time.tm_zone = c"EST".as_ptr(),
    ];
    for change in changes {
        let mut other = base;
        change(&mut other);
        assert_ne!(base, other);
        assert_ne!(hash(&base), hash(&other));
    }
}
