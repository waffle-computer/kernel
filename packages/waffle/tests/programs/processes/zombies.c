/* What is left of a process that has ended, until its parent collects it. */
#include "common.h"
#include <signal.h>

static int is_listed(const char *folder, pid_t pid) {
  char name[12];
  snprintf(name, sizeof name, "%d", (int)pid);
  DIR *all = opendir(folder);
  int found = 0;
  for (struct dirent *entry; all && (entry = readdir(all));) found |= strcmp(entry->d_name, name) == 0;
  if (all) closedir(all);
  return found;
}
static const char *entries(DIR *folder) {
  static char text[96];
  int count = 0;
  errno = 0;
  rewinddir(folder);
  while (readdir(folder)) count++;
  /* Some C libraries call this the end, and some an error. */
  if (errno && errno != ENOENT) return error_name(errno);
  snprintf(text, sizeof text, "%d", count);
  return text;
}
static const char *link_at(const char *path) {
  static char text[256];
  ssize_t length = readlink(path, text, sizeof text - 1);
  if (length < 0) return error_name(errno);
  text[length] = 0;
  return text;
}
static void about(const char *when, pid_t child) {
  static char text[TEXT];
  printf("%s, listed: %d\n", when, is_listed("/proc", child));
  ssize_t length = read_path(proc_path(child, "status"), text, sizeof text);
  if (length < 0) printf("  status: %s\n", error_name(errno));
  else
    printf("  status: %s, %s, its parent is right: %d, its user: %d\n", field_of(text, "Name:\t"), field_of(text, "State:\t"),
           atoi(field_of(text, "PPid:\t")) == getpid(), (uid_t)atoi(field_of(text, "Uid:\t")) == getuid());
  length = read_path(proc_path(child, "comm"), text, sizeof text);
  printf("  comm: %s\n", length < 0 ? error_name(errno) : (text[strcspn(text, "\n")] = 0, text));
  printf("  exe: %s\n", link_at(proc_path(child, "exe")));
  char state = state_at(proc_path(child, "stat"));
  printf("  stat: %c\n", state ? state : '-');
}
static void waiting(char **args) {
  (void)args;
  tell(1, 'r');
  hear(0);
}
static void one(char **args) {
  (void)args;
  close_others();
  int up[2], down[2];
  two_ends(up);
  two_ends(down);
  must(symlink(path_of("zombies"), "a-zombie-name"), "symlink");
  pid_t child = checked(fork());
  if (child == 0) {
    char *command[] = {"its-first-word", "waiting", NULL};
    must(dup2(up[1], 1), "dup2");
    must(dup2(down[0], 0), "dup2");
    close_others();
    execv("a-zombie-name", command);
    _exit(1);
  }
  close(down[0]);
  expect(up[0], 'r');
  state_until(proc_path(child, "stat"), 'S');
  about("running", child);
  static char text[64];
  int cmdline = (int)must(open(proc_path(child, "cmdline"), O_RDONLY), "open");
  DIR *files = opendir(proc_path(child, "fd"));
  int link = (int)must(open(proc_path(child, "exe"), O_PATH | O_NOFOLLOW), "open");
  printf("held: cmdline %zd bytes or more, files %s\n", pread(cmdline, text, 4, 0), entries(files));
  tell(down[1], 'e');
  until_zombie(child);
  about("ended", child);
  printf("held: cmdline %zd bytes, files %s\n", pread(cmdline, text, 4, 0), entries(files));
  printf("held exe is a path: %d\n", readlinkat(link, "", text, sizeof text) >= 0);
  puts(end_of(child));
  about("collected", child);
  printf("held: cmdline %s, files %s\n", answer(pread(cmdline, text, 4, 0)), entries(files));
  printf("held exe is a path: %d\n", readlinkat(link, "", text, sizeof text) >= 0);
}
/* The dead child keeps its own name when its parent runs another program. */
static void look(char **args) { about("ended", (pid_t)atoi(args[0])); }
static void parent_execs(char **args) {
  (void)args;
  static char number[12];
  pid_t child = checked(fork());
  if (child == 0) _exit(3);
  until_zombie(child);
  snprintf(number, sizeof number, "%d", (int)child);
  must(symlink(path_of("zombies"), "another-name"), "symlink");
  char *command[] = {"x", "look", number, NULL};
  execv("another-name", command);
  give_up("execv");
}
static void cmdline(char **args) {
  (void)args;
  static char text[TEXT];
  pid_t child = checked(fork());
  if (child == 0) _exit(0);
  until_zombie(child);
  ssize_t length = read_path(proc_path(child, "cmdline"), text, sizeof text);
  printf("%s, %zd bytes\n", answer(length), length);
  end_of(child);
}
static void parent_ends(char **args) {
  (void)args;
  int line[2];
  two_ends(line);
  pid_t child = checked(fork());
  if (child == 0) {
    pid_t below = checked(fork());
    if (below == 0) _exit(0);
    until_zombie(below);
    static char text[TEXT];
    read_path(proc_path(below, "status"), text, sizeof text);
    printf("%s\n", field_of(text, "State:\t"));
    _exit(write(line[1], &below, sizeof below) != sizeof below);
  }
  pid_t below;
  if (read(line[0], &below, sizeof below) != sizeof below) give_up("read");
  puts(end_of(child));
  int waited = 0;
  while (waited < PATIENCE_MS && is_listed("/proc", below)) rest(1), waited++;
  printf("without a parent it goes: %d\n", waited < PATIENCE_MS);
}

/* Its parent has ended, so it has another one, and `/proc` has to name the same as `getppid`. */
static void orphan(char **args) {
  (void)args;
  int line[2], go[2];
  two_ends(line);
  two_ends(go);
  pid_t child = checked(fork());
  if (child == 0) {
    pid_t above = getpid();
    if (checked(fork()) != 0) _exit(0);
    close(go[1]);
    hear(go[0]);
    static char text[TEXT];
    read_path("/proc/self/status", text, sizeof text);
    printf("it has another parent: %d, the same in /proc: %d\n", getppid() != above, atoi(field_of(text, "PPid:\t")) == getppid());
    _exit(0);
  }
  puts(end_of(child));
  close(line[1]);
  close(go[1]);
  hear(line[0]);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"waiting", waiting}, {"one", one}, {"look", look}, {"parent-execs", parent_execs},
                                     {"cmdline", cmdline},
                                     {"parent-ends", parent_ends}, {"orphan", orphan}, {0}},
              args);
}
