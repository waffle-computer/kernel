#pragma once
#define _GNU_SOURCE 1
#define HAVE_UNISTD_H 1
#define HAVE_DIRENT_H 1
#define HAVE_MAX_ALIGN_T 1
#define HAVE___BUILTIN_EXPECT 1
#define HAVE_XKB_EXTENSIONS_DIRECTORIES 1
#define HAVE_MMAP 1
#define HAVE_MKOSTEMP 1
#define HAVE_POSIX_FALLOCATE 1
#define HAVE_STRNDUP 1
#define HAVE_ASPRINTF 1
#define HAVE_OPEN_MEMSTREAM 1
#define HAVE_RANDOM 1
#define HAVE_REAL_PATH 1
#define HAVE_CLOCK_MONOTONIC 1
#define HAVE_TERMIOS 1
#define HAVE_ISWPRINT_L 1

/* Meson's defaults for a guest without an xkeyboard-config package. */
#define DFLT_XKB_LEGACY_ROOT "/usr/share/X11/xkb"
#define DFLT_XKB_CONFIG_ROOT DFLT_XKB_LEGACY_ROOT
#define DFLT_XKB_CONFIG_EXTRA_PATH "/etc/xkb"
#define XLOCALEDIR "/usr/share/X11/locale"
#define DEFAULT_XKB_RULES "evdev"
#define DEFAULT_XKB_MODEL "pc105"
#define DEFAULT_XKB_LAYOUT "us"
#define DEFAULT_XKB_VARIANT NULL
#define DEFAULT_XKB_OPTIONS NULL
