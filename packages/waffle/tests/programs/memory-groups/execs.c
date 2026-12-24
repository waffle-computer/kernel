/* A member that becomes another program leaves the group, and the first one that ends leaves the others behind. */
#include "group.h"

static _Atomic int32_t word = 42;

#ifdef __wasm__
static int replace(const char *path, char *const *args) {
  struct {
    const char *path;
    char *const *args, *const *environment;
  } request = {path, args, 0};
  return exec(&request, sizeof request);
}
#else
static int replace(const char *path, char *const *args) { return execve(path, args, 0); }
#endif
static int become_echo(uintptr_t unused) {
  char *args[] = {"echo", "another program", 0};
  replace("/usr/bin/echo", args);
  return 9;
}
static int fail(uintptr_t unused) {
  char *args[] = {"none", 0};
  replace("/none", args);
  say("the member goes on when there is no such program");
  return 9;
}
static int execs(uintptr_t unused) {
  say_number("it ended with", ended(start_member("echo", 0)));
  say_number("the other ended with", ended(start_member("fail", 0)));
  say_number("the first one reads", word);
  return 0;
}

static int stay(uintptr_t unused) {
  rest(300);
  say("the member is still at work");
  return 0;
}
static int leaves(uintptr_t unused) {
  start_member("stay", 0);
  say("the first one ends");
  return 0;
}
const struct job jobs[] = {{"execs", execs}, {"echo", become_echo}, {"fail", fail}, {"leaves", leaves}, {"stay", stay}, {0}};
