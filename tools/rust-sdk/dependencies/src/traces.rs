use backtrace::Backtrace;

#[cfg(not(target_family = "wasm"))]
pub fn check() {
    let trace = Backtrace::new();
    let named = trace
        .frames()
        .iter()
        .flat_map(|frame| frame.symbols())
        .filter_map(|symbol| symbol.name())
        .any(|name| name.to_string().contains("traces::check"));
    assert!(named, "{trace:?}");
    assert!(format!("{trace:?}").contains("traces::check"));
}

/// WebAssembly cannot read its own call stack, so a trace is empty and prints nothing.
#[cfg(target_family = "wasm")]
pub fn check() {
    let mut trace = Backtrace::new_unresolved();
    trace.resolve();
    for trace in [trace, Backtrace::new()] {
        assert!(trace.frames().is_empty());
        assert_eq!(format!("{trace:?}"), "");
        assert_eq!(format!("{trace:#?}"), "");
    }
    let address = check as fn() as *mut _;
    backtrace::resolve(address, |symbol| panic!("resolved {symbol:?}"));
    backtrace::clear_symbol_cache();
}
