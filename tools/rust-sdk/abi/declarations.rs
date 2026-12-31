use syn::{FnArg, GenericArgument, PathArguments, ReturnType, Signature, Type};

pub fn c_name(name: &str) -> String {
    match name {
        "c_char" => "char",
        "c_schar" => "signed char",
        "c_uchar" => "unsigned char",
        "c_short" => "short",
        "c_ushort" => "unsigned short",
        "c_int" => "int",
        "c_uint" => "unsigned",
        "c_long" => "long",
        "c_ulong" => "unsigned long",
        "c_longlong" => "long long",
        "c_ulonglong" => "unsigned long long",
        "c_void" => "void",
        "u8" => "uint8_t",
        "u16" => "uint16_t",
        "u32" => "uint32_t",
        "u64" => "uint64_t",
        "i8" => "int8_t",
        "i16" => "int16_t",
        "i32" => "int32_t",
        "i64" => "int64_t",
        "DIR" | "FILE" | "fd_set" => name,
        "sigval" => "union sigval",
        _ if name.ends_with("_t") => name,
        _ => return format!("struct {name}"),
    }
    .to_string()
}

/// The C spelling of a field that Rust names or nests differently.
pub fn c_member(record: &str, member: &str) -> String {
    match (record, member) {
        ("epoll_event", "u64") => "data.u64",
        // The handler union uses the same bits for an address and for the sentinels.
        ("sigaction", "sa_sigaction") => "sa_handler",
        // Both members of the union are pointers of one type.
        ("ifaddrs", "ifa_ifu") => "ifa_ifu.ifu_dstaddr",
        ("stat", "st_atime") => "st_atim.tv_sec",
        ("stat", "st_atime_nsec") => "st_atim.tv_nsec",
        ("stat", "st_mtime") => "st_mtim.tv_sec",
        ("stat", "st_mtime_nsec") => "st_mtim.tv_nsec",
        ("stat", "st_ctime") => "st_ctim.tv_sec",
        ("stat", "st_ctime_nsec") => "st_ctim.tv_nsec",
        _ => member,
    }
    .to_string()
}

fn callback(args: &PathArguments) -> String {
    let PathArguments::AngleBracketed(args) = args else {
        panic!("expected Option<T>")
    };
    let GenericArgument::Type(Type::BareFn(f)) = &args.args[0] else {
        panic!("expected callback")
    };
    function(
        &f.output,
        f.inputs.iter().map(|arg| c_type(&arg.ty)).collect(),
    )
}

fn named(path: &syn::TypePath) -> String {
    let segment = path.path.segments.last().unwrap();
    if segment.ident == "Option" {
        return callback(&segment.arguments);
    }
    c_name(&segment.ident.to_string())
}

fn array_type(array: &syn::TypeArray) -> String {
    if let syn::Expr::Path(path) = &array.len {
        let name = path.path.get_ident().expect("expected a C array bound");
        return format!("{}[{name}]", c_type(&array.elem));
    }
    let syn::Expr::Lit(len) = &array.len else {
        panic!("expected array length")
    };
    let syn::Lit::Int(len) = &len.lit else {
        panic!("expected integer")
    };
    let count = if len.base10_digits() == "0" {
        ""
    } else {
        len.base10_digits()
    };
    format!("{}[{count}]", c_type(&array.elem))
}

pub fn c_type(ty: &Type) -> String {
    match ty {
        Type::Path(path) => named(path),
        Type::Ptr(ptr) if ptr.const_token.is_some() => format!("{} const *", c_type(&ptr.elem)),
        Type::Ptr(ptr) => format!("{} *", c_type(&ptr.elem)),
        Type::Array(array) => array_type(array),
        Type::BareFn(f) => function(&f.output, f.inputs.iter().map(|a| c_type(&a.ty)).collect()),
        Type::Never(_) => "void".into(),
        _ => panic!("unhandled ABI type"),
    }
}

fn function(output: &ReturnType, args: Vec<String>) -> String {
    let result = match output {
        ReturnType::Default => "void".into(),
        ReturnType::Type(_, ty) => c_type(ty),
    };
    let args = if args.is_empty() {
        "void".into()
    } else {
        args.join(", ")
    };
    format!("{result} (*)({args})")
}

pub fn prototype(sig: &Signature) -> String {
    let mut args = Vec::new();
    for input in &sig.inputs {
        let FnArg::Typed(arg) = input else {
            panic!("unexpected receiver")
        };
        args.push(c_type(&arg.ty));
    }
    if sig.variadic.is_some() {
        args.push("...".into());
    }
    // Rust libc accepts immutable strings in argv and envp. C retains the POSIX spelling.
    if matches!(
        sig.ident.to_string().as_str(),
        "execv" | "execve" | "execvp"
    ) {
        for arg in &mut args[1..] {
            assert_eq!(arg, "char const * const *");
            *arg = "char * const *".into();
        }
    }
    function(&sig.output, args)
}
