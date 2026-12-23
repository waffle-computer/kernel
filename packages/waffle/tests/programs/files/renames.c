/* What `rename` may replace, and what others see of it meanwhile. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/wait.h>
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE 1
#define RENAME_EXCHANGE 2
#endif

#ifdef __wasi__
/* Neither the C library nor an import has it. */
int renameat2(int from_dir, const char *from, int to_dir, const char *to, unsigned flags) {
  (void)from_dir, (void)from, (void)to_dir, (void)to, (void)flags;
  return errno = ENOSYS, -1;
}
#endif
static int change(const char *from, const char *to, unsigned flags) {
  return renameat2(AT_FDCWD, from, AT_FDCWD, to, flags);
}
static void kinds(void) {
  put("a", "A");
  put("b", "B");
  MUST(mkdir("dir", 0755) == 0 && mkdir("dir/sub", 0755) == 0 && mkdir("empty", 0755) == 0);
  TRY(rename("dir", "dir/sub/dir"));
  TRY(rename("dir", "dir"));
  TRY(rename("dir/sub", "dir"));
  TRY(rename("empty", "dir"));
  TRY(rename("dir", "empty"));
  TRY(rename("b", "empty"));
  TRY(rename("empty", "b"));
  TRY(rename("missing", "b"));
  TRY(rename("b", "missing/b"));
  TRY(rename("b", "c"));
  show("c");
  stats("empty/sub");
}
static void no_replace(void) {
  put("a", "A");
  put("b", "B");
  TRY(change("a", "b", RENAME_NOREPLACE));
  show("b");
  TRY(change("a", "c", RENAME_NOREPLACE));
  show("c");
}
static void exchange(void) {
  put("a", "A");
  put("b", "B");
  MUST(mkdir("dir", 0755) == 0);
  TRY(change("a", "b", RENAME_EXCHANGE));
  show("a");
  show("b");
  TRY(change("a", "dir", RENAME_EXCHANGE));
  stats("a");
  show("dir");
  TRY(change("a", "missing", RENAME_EXCHANGE));
  TRY(change("a", "dir/", RENAME_EXCHANGE));
  TRY(change("a", "b", RENAME_EXCHANGE | RENAME_NOREPLACE));
  TRY(change("a", "b", 64));
}
static void old_file(void) {
  char text[8] = "";
  struct stat found;
  put("index", "old");
  int fd = open("index", O_RDONLY);
  put("index.lock", "new");
  TRY(rename("index.lock", "index"));
  COUNT(read(fd, text, 7));
  MUST(fstat(fd, &found) == 0);
  printf("\"%s\", %d links\n", text, (int)found.st_nlink);
  show("index");
  stats("index.lock");
}

enum { ROUNDS = 300 };
/*
 * Runs `work` in a child until this side has done its part. The child says how often after its first time, after its
 * second and at the end. This side waits for the second after its first round, so both have been at it on any machine.
 */
static void beside(int (*work)(void), void (*own)(int)) {
  int up[2], down[2];
  int first[2] = {0, 0}, last[2] = {0, 0};
  MUST(pipe(up) == 0 && pipe(down) == 0 && fcntl(down[0], F_SETFL, O_NONBLOCK) == 0);
  fflush(stdout);
  pid_t child = fork();
  MUST(child >= 0);
  if (child == 0) {
    char byte;
    close(down[1]);
    int counts[2] = {1, work()};
    if (write(up[1], counts, sizeof counts) != sizeof counts) _exit(1);
    while (read(down[0], &byte, 1) < 0) {
      counts[1] += work();
      if (++counts[0] == 2 && write(up[1], counts, sizeof counts) != sizeof counts) _exit(1);
    }
    _exit(write(up[1], counts, sizeof counts) == sizeof counts ? 0 : 1);
  }
  close(down[0]);
  MUST(read(up[0], first, sizeof first) == sizeof first);
  for (int round = 1; round <= ROUNDS; round++) {
    own(round);
    if (round == 1) MUST(read(up[0], last, sizeof last) == sizeof last);
  }
  close(down[1]);
  MUST(read(up[0], last, sizeof last) == sizeof last);
  int status = 0;
  MUST(waitpid(child, &status, 0) == child);
  printf("it looked meanwhile: %d, wrong: %d, ended well: %d\n", last[0] > first[0], last[1], status == 0);
}
/* Each round has a text of its own length, so that half of one and half of another would be seen. */
static int text_of(int round, char *text) { return sprintf(text, "%d:%0*d", round, round % 50 + 1, round); }
static void new_index(int round) {
  char text[80];
  text_of(round, text);
  put("index.lock", text);
  must(rename("index.lock", "index") == 0, "rename");
}
static int read_index(void) {
  char text[80] = "", right[80];
  int fd = open("index", O_RDONLY);
  if (fd < 0 || access("index", R_OK) != 0) return 1;
  ssize_t count = read(fd, text, sizeof text - 1);
  struct stat found;
  int size = fstat(fd, &found) == 0 ? (int)found.st_size : -1;
  close(fd);
  return count != size || count != text_of(atoi(text), right) || strcmp(text, right) != 0;
}
static void file_race(void) {
  new_index(0);
  beside(read_index, new_index);
  printf("the last one: %d\n", read_index() == 0 && size_of("index") == ROUNDS % 50 + 5);
}
static void new_link(int round) {
  char target[32];
  snprintf(target, sizeof target, "target-%d-%d", round, round);
  must(symlink(target, "next") == 0 && rename("next", "link") == 0, "a new link");
}
static int read_link(void) {
  char target[32] = "";
  int one, other;
  ssize_t count = readlink("link", target, sizeof target - 1);
  return count < 0 || sscanf(target, "target-%d-%d", &one, &other) != 2 || one != other;
}
static void link_race(void) {
  new_link(0);
  beside(read_link, new_link);
  lstats("next");
}
/* An open for a name with a slash never makes or empties the file that takes the folder's place. */
static void swap_victim(int round) {
  must((round % 2 ? rmdir("victim") : unlink("victim")) == 0, "victim");
  if (round % 2) put("other", "kept");
  must((round % 2 ? rename("other", "victim") : mkdir("victim", 0755)) == 0, "victim");
}
static int open_victim(void) {
  struct stat found;
  int fd = open("victim/", O_RDWR | O_CREAT | O_TRUNC, 0644);
  if (fd >= 0) return 1;
  if (stat("victim", &found) == 0 && S_ISREG(found.st_mode) && found.st_size != 4) return 1;
  return errno == EISDIR || errno == ENOENT || errno == ENOTDIR ? 0 : 1;
}
static void slash_race(void) {
  MUST(mkdir("victim", 0755) == 0);
  beside(open_victim, swap_victim);
}
/* Of two that make a file only if it isn't there, one wins. Each winner adds a byte, so two would leave two. */
static int claims;
static int claim(void) {
  char name[24];
  snprintf(name, sizeof name, "claim-%d", claims++ % ROUNDS);
  int fd = open(name, O_WRONLY | O_APPEND | O_CREAT | O_EXCL, 0644);
  int is_wrong = fd < 0 ? errno != EEXIST : write(fd, "x", 1) != 1;
  if (fd >= 0) close(fd);
  return is_wrong;
}
static void claim_own(int round) {
  char name[24];
  snprintf(name, sizeof name, "claim-%d", ROUNDS - round);
  int fd = open(name, O_WRONLY | O_APPEND | O_CREAT | O_EXCL, 0644);
  must(fd < 0 ? errno == EEXIST : write(fd, "x", 1) == 1, name);
  if (fd >= 0) close(fd);
}
static void claim_race(void) {
  char name[24];
  int right = 0;
  beside(claim, claim_own);
  for (int at = 0; at < ROUNDS; at++) {
    snprintf(name, sizeof name, "claim-%d", at);
    right += size_of(name) == 1;
  }
  printf("%d of %d were made once\n", right, ROUNDS);
}

SCENES({"kinds", kinds}, {"no-replace", no_replace}, {"exchange", exchange}, {"old-file", old_file}, {"file-race", file_race},
       {"link-race", link_race}, {"slash-race", slash_race}, {"claim-race", claim_race})
