/* Who waits for a lock, who gets it next, and what a wait that a signal ends leaves behind. */
#include "peers.h"
#include <signal.h>

static enum kind kind;
static struct order reads(int is_waiting) { return takes(kind, F_RDLCK, is_waiting); }
static struct order writes(int is_waiting) { return takes(kind, F_WRLCK, is_waiting); }
static struct order unlocks(void) { return takes(kind, F_UNLCK, 0); }
/* The same kind, but only a part of the file. */
static struct order part(int type, long long start, long long length, int is_waiting) {
  struct order order = takes(kind, type, is_waiting);
  order.start = start;
  order.length = length;
  return order;
}
static void begin_three(int size) {
  begin_peers(size);
  start(B, checked(fork()));
  start(C, checked(fork()));
  start(D, checked(fork()));
}

/* Which of the first `count` children answers first. */
static int first_of(int count) {
  struct pollfd all[3];
  for (int each = 0; each < count; each++) all[each] = (struct pollfd){peers[B + each].answers[0], POLLIN, 0};
  poll(all, count, PATIENCE_MS);
  int first = 0;
  while (first < count - 1 && !all[first].revents) first++;
  return B + first;
}

/* `flock` gives up what it has before it waits for more. Which of both is first is chance. */
static void upgraders(void) {
  begin_three(0);
  now(B, reads(0));
  now(C, reads(0));
  later(B, writes(1));
  ask(C, writes(1));
  int first = first_of(2), second = first == B ? C : B;
  printf("one gets it: %s\n", word_of(answer_of(first)));
  printf("the other still waits: %d\n", !comes(peers[second].answers[0], AT_REST_MS));
  ask(first, unlocks());
  answer_of(first);
  printf("then the other: %s\n", word_of(answer_of(second)));
}
static void failed_upgrade(void) {
  begin_three(0);
  now(B, reads(0));
  now(C, reads(0));
  now(B, writes(0));
  now(C, writes(0));
  now(B, reads(0));
}
static void downgrade(void) {
  begin_three(0);
  now(B, writes(0));
  later(C, reads(1));
  later(D, writes(1));
  now(B, reads(0));
  then(C);
  still_waits(D);
  interrupt(D);
  now(B, unlocks());
  now(D, writes(0));
  now(C, unlocks());
  now(D, writes(0));
}
/* D waits with a lock that takes less than the one it has. When it gets that, C can go on, who came first. */
static void queued_downgrade(void) {
  begin_three(4);
  now(D, part(F_WRLCK, 0, 1, 0));
  now(B, part(F_WRLCK, 1, 1, 0));
  later(C, part(F_RDLCK, 0, 1, 1));
  later(D, part(F_RDLCK, 0, 2, 1));
  now(B, part(F_UNLCK, 1, 1, 0));
  then(D);
  then(C);
  now(D, part(F_UNLCK, 0, 0, 0));
  look(A, record(kind == RECORDS ? F_GETLK : F_OFD_GETLK, F_WRLCK, 0, 1));
}
static void interrupted_range(void) {
  begin_three(64);
  now(C, part(F_WRLCK, 10, 10, 0));
  now(B, part(F_RDLCK, 0, 10, 0));
  later(B, part(F_WRLCK, 0, 20, 1));
  interrupt(B);
  now(D, part(F_RDLCK, 0, 10, 0));
  now(D, part(F_UNLCK, 0, 10, 0));
  now(D, part(F_WRLCK, 0, 10, 0));
  now(C, part(F_UNLCK, 0, 0, 0));
  now(D, part(F_WRLCK, 10, 0, 0));
  now(B, part(F_UNLCK, 0, 0, 0));
  now(D, part(F_WRLCK, 0, 0, 0));
}
static void interrupted_flock(void) {
  begin_three(0);
  now(B, reads(0));
  now(C, reads(0));
  later(B, writes(1));
  interrupt(B);
  now(C, writes(0));
  now(C, unlocks());
  now(D, writes(0));
  now(D, unlocks());
  now(B, writes(1));
}
static void never_waits(void) {
  begin_three(0);
  ask(B, (struct order){.act = STORM, .fd = OWN_FILE});
  while (!comes(peers[B].answers[0], 1)) send_to(peers[B].pid, SIGUSR1);
  printf("calls that a signal ended: %d\n", answer_of(B).fd);
}
static void killed_waiter(void) {
  begin_three(0);
  now(B, writes(0));
  later(C, writes(1));
  send_to(peers[C].pid, SIGKILL);
  printf("C %s\n", news_of(peers[C].pid, 0));
  now(B, unlocks());
  now(D, writes(0));
  now(D, unlocks());
  now(D, reads(0));
}

/* `count` processes each hold a part and want the one of the next. Exactly one hears EDEADLK, whoever is last. */
static void ring(int count, int is_leaving) {
  begin_three(8);
  for (int each = 0; each < count; each++) now(B + each, part(F_WRLCK, each, 1, 0));
  for (int each = 0; each < count; each++) ask(B + each, part(F_WRLCK, (each + 1) % count, 1, 1));
  int told = first_of(count) - B;
  printf("one is told: %s\n", word_of(answer_of(B + told)));
  /* Whoever waits for the one that was told goes on when that one lets go, and so on round the ring. */
  for (int step = 1; step <= count; step++) {
    int who = B + (told + count - step + 1) % count;
    if (step > 1) printf("the next one: %s\n", word_of(answer_of(who)));
    if (is_leaving) {
      ask(who, (struct order){.act = LEAVE});
      printf("it leaves: %s\n", news_of(peers[who].pid, 0));
      continue;
    }
    ask(who, part(F_UNLCK, 0, 0, 0));
    answer_of(who);
  }
  int whole = set_record(own_file, F_SETLK, F_WRLCK, 0, 0);
  say("afterwards A gets all", whole);
}
static void two_unlock(void) { ring(2, 0); }
static void three_unlock(void) { ring(3, 0); }
static void three_leave(void) { ring(3, 1); }
static void two_upgraders(void) {
  begin_three(0);
  now(B, reads(0));
  now(C, reads(0));
  ask(B, writes(1));
  ask(C, writes(1));
  int told = first_of(2);
  printf("one is told: %s\n", word_of(answer_of(told)));
  int other = told == B ? C : B;
  printf("the other still waits: %d\n", !comes(peers[other].answers[0], AT_REST_MS));
  ask(told, unlocks());
  answer_of(told);
  printf("then the other: %s\n", word_of(answer_of(other)));
}

/* The first of two that D waits for lets go, and then wants what D has. Now nobody waits in a ring any more. */
static void ring_opened(void) {
  begin_three(64);
  now(B, part(F_RDLCK, 0, 10, 0));
  now(C, part(F_RDLCK, 0, 10, 0));
  now(D, part(F_WRLCK, 20, 10, 0));
  later(D, part(F_WRLCK, 0, 10, 1));
  now(B, part(F_UNLCK, 0, 10, 0));
  still_waits(D);
  later(B, part(F_WRLCK, 20, 10, 1));
  now(C, part(F_UNLCK, 0, 10, 0));
  then(D);
  now(D, part(F_UNLCK, 0, 0, 0));
  then(B);
}
/* A wait that a signal ended is no part of a ring. */
static void ring_interrupted(void) {
  begin_three(64);
  now(B, part(F_WRLCK, 0, 1, 0));
  now(C, part(F_WRLCK, 1, 1, 0));
  later(B, part(F_WRLCK, 1, 1, 1));
  interrupt(B);
  later(C, part(F_WRLCK, 0, 1, 1));
  now(B, part(F_UNLCK, 0, 0, 0));
  then(C);
}

static const struct scene SCENES[] = {
    {"upgraders", upgraders},
    {"failed-upgrade", failed_upgrade},
    {"downgrade", downgrade},
    {"queued-downgrade", queued_downgrade},
    {"interrupted-range", interrupted_range},
    {"interrupted-flock", interrupted_flock},
    {"never-waits", never_waits},
    {"killed-waiter", killed_waiter},
    {"two-unlock", two_unlock},
    {"three-unlock", three_unlock},
    {"three-leave", three_leave},
    {"two-upgraders", two_upgraders},
    {"ring-opened", ring_opened},
    {"ring-interrupted", ring_interrupted},
};
int main(int argc, char **argv) {
  kind = kind_of(argc > 2 ? argv[2] : NULL);
  return PLAY(SCENES, argv[1]);
}
