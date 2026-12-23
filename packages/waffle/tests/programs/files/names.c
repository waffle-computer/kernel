/* A name is bytes. Any will do but a slash and a zero. */
#define _GNU_SOURCE 1
#include "files.h"
#include <dirent.h>
#include "../../kernel/guests/terminals/inotify.h"

/* Not UTF-8, two that differ in the last byte, what a decoder would put there, and a mark at the beginning. */
static const char *const NAMES[] = {"\x80", "\x81", "\xef\xbf\xbd", "\xef\xbb\xbfplain", "plain",
                                    "\xff\xfe\x80" "a", "caf\xc3\xa9", "cafe\xcc\x81", "a b\n"};
enum { COUNT_OF = sizeof NAMES / sizeof NAMES[0] };

static int index_of(const char *name) {
  for (int at = 0; at < COUNT_OF; at++)
    if (strcmp(NAMES[at], name) == 0) return at;
  return -1;
}
static void make_all(void) {
  char text[2] = "0";
  for (int at = 0; at < COUNT_OF; at++) {
    text[0] = '0' + at;
    put(NAMES[at], text);
  }
}

static void apart(void) {
  char text = 0;
  int right = 0, found = 0;
  make_all();
  for (int at = 0; at < COUNT_OF; at++) {
    int fd = open(NAMES[at], O_RDONLY);
    right += fd >= 0 && read(fd, &text, 1) == 1 && text == '0' + at;
    close(fd);
  }
  printf("%d of %d are files of their own\n", right, COUNT_OF);
  DIR *dir = opendir(".");
  for (struct dirent *entry; (entry = readdir(dir));) {
    int at = index_of(entry->d_name);
    found += at >= 0 && stat_of(entry->d_name).st_ino == entry->d_ino;
  }
  printf("%d are listed as they are\n", found);
  TRY(access("\x82", F_OK));
  TRY(chmod("\x80", 0640));
  TRY(chmod("\xef\xbf\xbd", 0400));
  printf("%04o %04o %04o\n", mode_of("\x80"), mode_of("\x81"), mode_of("\xef\xbf\xbd"));
}
static void through_calls(void) {
  char target[8] = "";
  put("\x80", "raw");
  TRY(symlink("\x80", "\x81"));
  COUNT(readlink("\x81", target, 7));
  printf("the same byte: %d\n", strcmp(target, "\x80") == 0);
  COUNT(link_of("\x81").st_size);
  TRY(linkat(AT_FDCWD, "\x81", AT_FDCWD, "\xef\xbf\xbd", AT_SYMLINK_FOLLOW));
  TRY(rename("\xef\xbf\xbd", "\x82"));
  TRY(access("\xef\xbf\xbd", F_OK));
  printf("one file: %d\n", is_same(stat_of("\x80"), stat_of("\x82")));
  TRY(unlink("\x80"));
  TRY(access("\x81", F_OK));
  show_at(AT_FDCWD, "\x82");
  TRY(mkdir("\x80", 0755));
  TRY(chdir("\x80"));
  char where[32];
  MUST(getcwd(where, sizeof where) != NULL);
  printf("getcwd has the byte: %d\n", strcmp(where, "/work/\x80") == 0);
  char *real = realpath("../\x82", NULL);
  printf("realpath too: %d\n", real && strcmp(real, "/work/\x82") == 0);
  MUST(chdir("..") == 0);
  TRY(rmdir("\x80"));
}
static void watched(void) {
  char events[4096] __attribute__((aligned(8)));
  int watch = inotify_init1(IN_NONBLOCK), right = 0;
  MUST(watch >= 0 && inotify_add_watch(watch, ".", IN_CREATE) >= 0);
  make_all();
  ssize_t count = read(watch, events, sizeof events);
  for (ssize_t at = 0; at < count;) {
    struct inotify_event *event = (struct inotify_event *)(events + at);
    right += index_of(event->name) >= 0;
    at += (ssize_t)sizeof *event + event->len;
  }
  printf("%d of %d are reported as they are\n", right, COUNT_OF);
}
static void too_long(void) {
  static char name[5000];
  memset(name, 'n', 255);
  put(name, "x");
  printf("255 bytes: %s\n", access(name, F_OK) ? error_name(errno) : "ok");
  name[255] = 'n';
  printf("256 to look up: %s\n", access(name, F_OK) ? error_name(errno) : "ok");
  printf("256 to make: %s\n", open(name, O_WRONLY | O_CREAT, 0644) < 0 ? error_name(errno) : "ok");
  printf("256 for a folder: %s\n", mkdir(name, 0755) ? error_name(errno) : "ok");
  put("short", "x");
  printf("256 to rename to: %s\n", rename("short", name) ? error_name(errno) : "ok");
  printf("256 for a link: %s\n", symlink("x", name) ? error_name(errno) : "ok");
  for (int at = 0; at < 2499; at++) memcpy(name + 2 * at, "a/", 2);
  printf("4998 bytes: %s\n", access(name, F_OK) ? error_name(errno) : "ok");
}

SCENES({"apart", apart}, {"through-calls", through_calls}, {"watched", watched}, {"too-long", too_long})
