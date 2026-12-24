/* Locks of a description, which every process with that descriptor shares. B is the child that has it, C looks. */
#include "peers.h"
#include <signal.h>

static const char *kind;
static int shared, look_at;
static int is(const char *name) { return strcmp(kind, name) == 0; }
static struct order lock(int type) {
  if (is("ofd")) return on(shared, record(F_OFD_SETLK, type, 0, 64));
  return on(shared, takes(FLOCKS, type, 0));
}
static void begin_shared(void) {
  begin_peers(64);
  look_at = is("folder") ? OWN_FOLDER : OWN_FILE;
  start(C, checked(fork()));
  shared = need(is("folder") ? open("d", O_RDONLY | O_DIRECTORY) : open("f", O_RDWR), "open");
}
static void after(const char *what) { printf("after %s: %s\n", what, seen(C, look_at)); }

static void child_is_last(void) {
  begin_shared();
  now(A, lock(F_WRLCK));
  start(B, checked(fork()));
  after("the fork");
  close(shared);
  after("the close in the parent");
  leave(B);
  after("the end of the child");
}
static void parent_is_last(void) {
  begin_shared();
  start(B, checked(fork()));
  now(B, lock(F_WRLCK));
  after("a lock that the child took");
  leave(B);
  after("the end of the child");
  close(shared);
  after("the close in the parent");
}
static void changes(void) {
  begin_shared();
  now(A, lock(F_WRLCK));
  start(B, checked(fork()));
  now(B, lock(F_RDLCK));
  after("the child's downgrade");
  now(B, lock(F_WRLCK));
  after("the child's upgrade");
  now(B, lock(F_UNLCK));
  after("the child's unlock");
}
static void child_closes(void) {
  begin_shared();
  now(A, lock(F_WRLCK));
  start(B, checked(fork()));
  ask(B, (struct order){.act = CLOSE, .fd = shared});
  answer_of(B);
  after("the close in the child");
  close(shared);
  after("the close in the parent");
  leave(B);
}

static const struct scene SCENES[] = {
    {"child-is-last", child_is_last},
    {"parent-is-last", parent_is_last},
    {"changes", changes},
    {"child-closes", child_closes},
};
int main(int argc, char **argv) {
  kind = argc > 2 ? argv[2] : "flock";
  return PLAY(SCENES, argv[1]);
}
