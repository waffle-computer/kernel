/* Who may move whom between process groups and sessions. */
#include "common.h"
#include <spawn.h>

static pid_t copy(void) { return fork(); }
extern char **environ;

static const char *moved(pid_t pid, pid_t group) { return did(setpgid(pid, group)); }
static void stays(void) {
  say("here");
  hear();
}
static struct job somebody(pid_t group) {
  struct job job = start(stays, group);
  said(job);
  return job;
}
/* The number of a child that has been collected. Nobody has it now. */
static pid_t gone(void) {
  struct job job = somebody(SAME_GROUP);
  tell(job);
  end_of(job);
  return job.pid;
}

static void tells_where(void) {
  char line[64];
  snprintf(line, sizeof line, "group %s, session %s", getpgrp() == getppid() ? "of the parent" : "another", getsid(0) == getppid() ? "of the parent" : "another");
  say(line);
  hear();
  int is_new = setsid() == getpid();
  snprintf(line, sizeof line, "setsid %d, group %d, session %d", is_new, getpgrp() == getpid(), getsid(0) == getpid());
  say(line);
  hear();
}
static void inherits_there(void) {
  printf("the leader: group %d, session %d\n", getpgrp() == getpid(), getsid(0) == getpid());
  struct job job = start(tells_where, SAME_GROUP);
  printf("a child: %s\n", said(job));
  tell(job);
  printf("then: %s\n", said(job));
  printf("seen by its parent: group %d, session %d\n", getpgid(job.pid) == job.pid, getsid(job.pid) == job.pid);
  tell(job);
  puts(end_of(job));
}
static void inherits(void) { in_session(inherits_there); }

/* Tells the number of a child of its own. */
static void has_a_child(void) {
  struct job job = somebody(SAME_GROUP);
  char line[16];
  snprintf(line, sizeof line, "%d", job.pid);
  say(line);
  hear();
  tell(job);
  end_of(job);
}
static void leads_a_session(void) {
  say(did(setsid()));
  hear();
}
static void leads_a_group(void) {
  setpgid(0, 0);
  say(did(setsid()));
}
static void errors_there(void) {
  printf("the leader of a session: setsid %s", did(setsid()));
  printf(", setpgid %s\n", moved(0, 0));
  struct job job = start(leads_a_group, SAME_GROUP);
  printf("the leader of a group: setsid %s\n", said(job));
  end_of(job);

  struct job one = somebody(OWN_GROUP), two = somebody(OWN_GROUP);
  pid_t nobody = gone();
  printf("to a group that isn't there: %s\n", moved(one.pid, nobody));
  printf("to a negative group: %s\n", moved(one.pid, -1));
  printf("a process that isn't there: %s\n", moved(nobody, 0));
  printf("into the group of another child: %s", moved(two.pid, one.pid));
  printf(", %d\n", getpgid(two.pid) == one.pid);
  printf("and back to its own: %s", moved(two.pid, two.pid));
  printf(", %d\n", getpgid(two.pid) == two.pid);
  printf("getpgid of nobody: %s", did(getpgid(nobody)));
  printf(", getsid: %s\n", did(getsid(nobody)));

  struct job parent = start(has_a_child, SAME_GROUP);
  pid_t grandchild = atoi(said(parent));
  printf("a grandchild: %s\n", grandchild > 1 ? moved(grandchild, 0) : "none");
  tell(parent);
  end_of(parent);

  struct job other = start(leads_a_session, SAME_GROUP);
  printf("a child in a session of its own: setsid %s", said(other));
  printf(", then %s\n", moved(other.pid, 0));
  printf("into a group of another session: %s\n", moved(one.pid, other.pid));
  tell(other);
  end_of(other);
  tell(one);
  tell(two);
  end_of(one);
  end_of(two);
}
static void errors(void) { in_session(errors_there); }

/* After its exec only the child itself may move it. */
static char *program;
static void becomes_another(void) {
  dup2(up, 20);
  dup2(down, 21);
  char *args[] = {program, "after-exec", NULL};
  execv(program, args);
  say(error_name(errno));
}
static void after_exec(void) {
  up = 20;
  down = 21;
  say("another program");
  hear();
  say(moved(0, 0));
  hear();
}
static void executed(void) {
  struct job job = start(becomes_another, SAME_GROUP);
  printf("%s: ", said(job));
  printf("its parent %s", moved(job.pid, 0));
  tell(job);
  printf(", itself %s", said(job));
  printf(", %d\n", getpgid(job.pid) == job.pid);
  tell(job);
  puts(end_of(job));
}

static const char *whose(pid_t its, pid_t child, pid_t parent, pid_t asked) {
  if (its == child) return "a new one";
  if (its == parent) return "of the parent";
  return its == asked ? "the one it asked for" : "another";
}
/* The same by `posix_spawn`. Answers the error of the start, or where the child is. */
static const char *spawned(short flags, pid_t group) {
  int hold[2];
  pid_t child = 0;
  posix_spawnattr_t how;
  posix_spawn_file_actions_t files;
  if (pipe(hold) != 0) give_up("pipe");
  posix_spawnattr_init(&how);
  posix_spawnattr_setflags(&how, flags);
  posix_spawnattr_setpgroup(&how, group);
  posix_spawn_file_actions_init(&files);
  posix_spawn_file_actions_adddup2(&files, hold[0], 21);
  posix_spawn_file_actions_addclose(&files, hold[1]);
  char *args[] = {program, "waits", NULL};
  int error = posix_spawn(&child, program, &files, &how, args, environ);
  close(hold[0]);
  char *line = text();
  snprintf(line, TEXT_BYTES, "%s", error_name(error));
  if (error == 0)
    snprintf(line, TEXT_BYTES, "group %s, session %s", whose(getpgid(child), child, getpgrp(), group), whose(getsid(child), child, getsid(0), 0));
  close(hold[1]);
  if (error == 0) news_with(child, 0);
  return line;
}
static void waits(void) {
  down = 21;
  char what;
  read(down, &what, 1);
}
static void spawns_there(void) {
  struct job one = somebody(OWN_GROUP), other = start(leads_a_session, SAME_GROUP);
  said(other);
  pid_t nobody = gone();
  printf("with nothing: %s\n", spawned(0, 0));
  printf("a new group: %s\n", spawned(POSIX_SPAWN_SETPGROUP, 0));
  printf("the group of another child: %s\n", spawned(POSIX_SPAWN_SETPGROUP, one.pid));
  printf("a new session: %s\n", spawned(POSIX_SPAWN_SETSID, 0));
  printf("a group that isn't there: %s\n", spawned(POSIX_SPAWN_SETPGROUP, nobody));
  printf("a negative one: %s\n", spawned(POSIX_SPAWN_SETPGROUP, -1));
  printf("a group of another session: %s\n", spawned(POSIX_SPAWN_SETPGROUP, other.pid));
  printf("a new group and a new session: %s\n", spawned(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSID, 0));
  tell(one);
  tell(other);
  end_of(one);
  end_of(other);
  int status;
  printf("children left: %s\n", did(waitpid(-1, &status, WNOHANG)));
}

static void spawns(void) { in_session(spawns_there); }

/* A signal for a group reaches each process in it once, and nobody else. */
static int hits;
static void on_usr1(int signal) { hits++; }
static void counts(void) {
  char line[16];
  handle(SIGUSR1, on_usr1, SA_RESTART);
  say("here");
  hear();
  snprintf(line, sizeof line, "%d", hits);
  say(line);
}
static void sends_to_its_group(void) {
  char line[16];
  handle(SIGUSR1, on_usr1, SA_RESTART);
  hear();
  kill(0, SIGUSR1);
  snprintf(line, sizeof line, "%d", hits);
  say(line);
}
static void group_signal(void) {
  struct job one = start(counts, OWN_GROUP);
  said(one);
  struct job two = start(counts, one.pid), outside = start(counts, OWN_GROUP);
  said(two);
  said(outside);
  send_to_group(one.pid, SIGUSR1);
  tell(one);
  tell(two);
  tell(outside);
  printf("in the group: %s %s", said(one), said(two));
  printf(", outside: %s\n", said(outside));
  end_of(one);
  end_of(two);
  end_of(outside);
  struct job leader = start(sends_to_its_group, OWN_GROUP);
  struct job member = start(counts, leader.pid);
  said(member);
  tell(leader);
  printf("a sender that names no group: itself %s", said(leader));
  tell(member);
  printf(", the other one %s\n", said(member));
  end_of(leader);
  end_of(member);
}

/* A group lives as long as somebody is in it, also without its leader. Then it is no group any more. */
static void emptied(void) {
  struct job leader = somebody(OWN_GROUP);
  struct job member = somebody(leader.pid), other = somebody(OWN_GROUP);
  tell(leader);
  end_of(leader);
  printf("without its leader: signal %s", did(send_to_group(leader.pid, 0)));
  printf(", join %s\n", moved(other.pid, leader.pid));
  moved(other.pid, other.pid);
  tell(member);
  end_of(member);
  printf("with nobody: signal %s", did(send_to_group(leader.pid, 0)));
  printf(", join %s\n", moved(other.pid, leader.pid));
  tell(other);
  end_of(other);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"inherits", inherits}, {"errors", errors},       {"executed", executed}, {"after-exec", after_exec}, {"spawns", spawns},
      {"waits", waits},       {"signals", group_signal}, {"emptied", emptied},   {0},
  };
  program = path_of(args[0]);
  return play(count, args, scenes);
}
