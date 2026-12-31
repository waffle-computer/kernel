//! Compare the actual binding used by this no_std command with the installed C headers.
//! The upstream ctest runner needs std and cannot run at this stage of the port.
mod declarations;

use std::collections::BTreeSet;
use std::env;
use std::fmt::Write;
use std::fs;
use std::path::PathBuf;
use syn::{
    Attribute, File, ForeignItem, Ident, Item, ItemConst, ItemStruct, Meta, Type, Visibility,
};

/// Evaluates the binding's only condition on a function, `atomics` or its negation.
fn declared(attrs: &[Attribute], atomics: bool) -> bool {
    attrs.iter().all(|attr| {
        let Meta::List(list) = &attr.meta else {
            return true;
        };
        if !list.path.is_ident("cfg") {
            return true;
        }
        match list.tokens.to_string().replace(' ', "").as_str() {
            "target_feature=\"atomics\"" => atomics,
            "not(target_feature=\"atomics\")" => !atomics,
            condition => panic!("unhandled condition {condition}"),
        }
    })
}

/// A record whose only member is a private array has no padding, so its bytes can be compared.
fn is_opaque(record: &ItemStruct) -> bool {
    let mut fields = record.fields.iter();
    let (Some(field), None) = (fields.next(), fields.next()) else {
        return false;
    };
    matches!(field.vis, Visibility::Inherited) && matches!(field.ty, Type::Array(_))
}

#[derive(Default)]
struct Oracle {
    atomics: bool,
    opaque: BTreeSet<Ident>,
    c: String,
    rust: String,
    prototypes: String,
    count: usize,
}

impl Oracle {
    fn compare(&mut self, c: &str, rust: &str) {
        writeln!(self.c, "    {{ \"{c}\", (uintptr_t)({c}) }},").unwrap();
        writeln!(
            self.rust,
            "    check({}, ({rust}) as usize as u32);",
            self.count
        )
        .unwrap();
        self.count += 1;
    }

    /// C forbids casting an aggregate, so its initializer defines an object whose bytes the guest
    /// compares. The layout checks run first.
    fn compare_object(&mut self, name: &Ident, ty: &Type) {
        let ty = declarations::c_type(ty);
        writeln!(self.prototypes, "static const {ty} c_{name} = {name};").unwrap();
        writeln!(self.c, "    {{ \"{name}\", (uintptr_t)&c_{name} }},").unwrap();
        writeln!(
            self.rust,
            "    check_object({}, &libc::{name});",
            self.count
        )
        .unwrap();
        self.count += 1;
    }

    fn constant(&mut self, item: &ItemConst) {
        let name = &item.ident;
        let aggregate = match item.ty.as_ref() {
            Type::Path(path) => path.path.get_ident(),
            _ => None,
        };
        if aggregate.is_some_and(|record| self.opaque.contains(record)) {
            self.compare_object(name, &item.ty);
            return;
        }
        self.compare(&name.to_string(), &format!("libc::{name}"));
    }

    fn layout(&mut self, name: &str, scalar: bool) {
        let c = declarations::c_name(name);
        self.compare(
            &format!("sizeof({c})"),
            &format!("size_of::<libc::{name}>()"),
        );
        self.compare(
            &format!("_Alignof({c})"),
            &format!("align_of::<libc::{name}>()"),
        );
        if scalar && !matches!(name, "pthread_t" | "sighandler_t") {
            self.compare(
                &format!("({c})-1 < ({c})1"),
                &format!("libc::{name}::MIN != 0"),
            );
        }
    }

    fn record(&mut self, item: ItemStruct) {
        if is_opaque(&item) {
            self.opaque.insert(item.ident.clone());
        }
        let name = item.ident.to_string();
        self.layout(&name, false);
        let c = declarations::c_name(&name);
        for field in item.fields {
            if !matches!(field.vis, Visibility::Public(_)) {
                continue;
            }
            let member = field.ident.unwrap();
            let c_member = declarations::c_member(&name, &member.to_string());
            self.compare(
                &format!("offsetof({c}, {c_member})"),
                &format!("core::mem::offset_of!(libc::{name}, {member})"),
            );
            let ty = declarations::c_type(&field.ty);
            writeln!(self.prototypes, "CHECK_TYPE((({c} *)0)->{c_member}, {ty});").unwrap();
        }
    }

    fn function(&mut self, sig: syn::Signature) {
        let name = sig.ident.to_string();
        let check = format!("CHECK_TYPE(&{name}, {});\n", declarations::prototype(&sig));
        match name.as_str() {
            // Taking their address would turn the ABI probe into a continuation command.
            "fork" | "forkpty" | "daemon" => self.prototypes.push_str(&check),
            "res_init" if env::var_os("CARGO_FEATURE_WEAK_RESOLVER").is_some() => {
                self.prototypes.push_str(&check);
            }
            _ => {
                self.prototypes.push_str(&check);
                self.compare(&format!("&{name}"), &format!("libc::{name} as *const ()"));
            }
        }
    }

    fn symbol(&mut self, item: ForeignItem) {
        match item {
            // A private declaration adapts C's calling convention for a checked Rust wrapper.
            ForeignItem::Fn(item) if !matches!(item.vis, Visibility::Public(_)) => {}
            ForeignItem::Fn(item) if !declared(&item.attrs, self.atomics) => {}
            ForeignItem::Fn(item) => self.function(item.sig),
            ForeignItem::Static(item) if matches!(item.vis, Visibility::Public(_)) => {
                let name = item.ident;
                let ty = declarations::c_type(&item.ty);
                writeln!(self.prototypes, "CHECK_TYPE({name}, {ty});").unwrap();
                self.compare(&format!("&{name}"), &format!("&raw mut libc::{name}"));
            }
            ForeignItem::Static(_) => {}
            _ => panic!("unhandled foreign declaration"),
        }
    }

    fn collect(&mut self, file: File) {
        for item in file.items {
            self.item(item);
        }
    }

    fn item(&mut self, item: Item) {
        match item {
            Item::Type(alias) => self.layout(&alias.ident.to_string(), true),
            Item::Struct(record) => self.record(record),
            Item::Macro(item) => self.expand(item.mac),
            Item::ForeignMod(block) => self.symbols(block),
            Item::Const(c) if matches!(c.vis, Visibility::Public(_)) => self.constant(&c),
            Item::Static(clock)
                if matches!(
                    clock.ident.to_string().as_str(),
                    "CLOCK_REALTIME"
                        | "CLOCK_MONOTONIC"
                        | "CLOCK_BOOTTIME"
                        | "CLOCK_REALTIME_ALARM"
                        | "CLOCK_BOOTTIME_ALARM"
                ) => {}
            Item::Use(_) | Item::Impl(_) | Item::Mod(_) | Item::Const(_) => {}
            _ => panic!("unhandled binding item"),
        }
    }

    fn symbols(&mut self, block: syn::ItemForeignMod) {
        for symbol in block.items {
            self.symbol(symbol);
        }
    }

    fn expand(&mut self, mac: syn::Macro) {
        match mac.path.get_ident().unwrap().to_string().as_str() {
            "s" | "s_paren" | "s_no_extra_traits" => self.collect(syn::parse2(mac.tokens).unwrap()),
            // Opaque DIR and FILE have no sizeof. Function-like macros are exercised by the guest.
            "extern_ty" | "f" => {}
            name => panic!("unhandled binding macro {name}"),
        }
    }
}

fn main() {
    assert_eq!(env::var("CARGO_CFG_TARGET_OS").unwrap(), "waffle");
    println!("cargo:rerun-if-env-changed=WAFFLE_LIBC_SOURCE");
    let root = PathBuf::from(env::var_os("WAFFLE_LIBC_SOURCE").unwrap()).join("src/new");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let features = env::var("CARGO_CFG_TARGET_FEATURE").unwrap();
    let mut oracle = Oracle {
        atomics: features.split(',').any(|f| f == "atomics"),
        ..Oracle::default()
    };
    for ty in [
        "c_char",
        "c_schar",
        "c_uchar",
        "c_short",
        "c_ushort",
        "c_int",
        "c_uint",
        "c_long",
        "c_ulong",
        "c_longlong",
        "c_ulonglong",
    ] {
        oracle.layout(ty, true);
    }
    for file in [
        "common/posix/unistd.rs",
        "common/wasi_libc.rs",
        "common/wasi_pthread.rs",
        "common/wasi_socket.rs",
        "waffle/mod.rs",
        "waffle/events.rs",
        "waffle/fs.rs",
        "waffle/identity.rs",
        "waffle/net.rs",
        "waffle/process.rs",
        "waffle/pthread.rs",
        "waffle/resource.rs",
        "waffle/sched.rs",
        "waffle/spawn.rs",
        "waffle/stdio.rs",
        "waffle/terminal.rs",
        "waffle/time.rs",
    ] {
        let path = root.join(file);
        println!("cargo:rerun-if-changed={}", path.display());
        oracle.collect(syn::parse_file(&fs::read_to_string(path).unwrap()).unwrap());
    }
    fs::write(out.join("facts.rs"), format!("{{\n{}}}\n", oracle.rust)).unwrap();
    fs::write(
        out.join("facts.h"),
        format!(
            "{}\nstatic const struct fact facts[] = {{\n{}}};\n",
            oracle.prototypes, oracle.c
        ),
    )
    .unwrap();
    println!("cargo:rerun-if-changed=check-type.h");
    println!("cargo:rerun-if-changed=sysmacros.h");
    println!("cargo:rerun-if-changed=oracle.c");
    let mut cc = cc::Build::new();
    if oracle.atomics {
        cc.define("RUST_ATOMICS", None);
    } else {
        cc.define("_WAFFLE_CONTINUATION_FORK", None);
    }
    cc.include(out)
        .file("oracle.c")
        .flag("-fno-builtin")
        .warnings_into_errors(true)
        .compile("oracle");
}
