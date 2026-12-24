/* Areas that belong to the group: who holds one, what keeps it, and when it is gone. */
#include "group.h"

#ifdef __wasm__
struct passed {
  uint32_t area, pin, token;
  int32_t answer;
  _Atomic int32_t here, go;
};
static struct passed passed;
enum { LENGTH = 100000, KIND = 5 };

static int is_filled(uint32_t at, unsigned char with) {
  const unsigned char *bytes = (const unsigned char *)(uintptr_t)at;
  for (int i = 0; i < LENGTH; i++)
    if (bytes[i] != with) return 0;
  return 1;
}
static void fill(uint32_t at, unsigned char with) { memset((void *)(uintptr_t)at, with, LENGTH); }
/* What an attach answers. It gives back what it got. */
static int looks(uint32_t area) {
  uint32_t at;
  int answer = shm_attach(area, &at);
  if (answer == 0) shm_detach(area);
  return answer;
}

static int attach(uintptr_t at) {
  struct passed *from = (struct passed *)at;
  uint32_t place = 0;
  say_number("the member attaches", shm_attach(from->area, &place));
  say_whether("it sees what the first one has written", is_filled(place, 9));
  fill(place, 10);
  from->here = 1;
  until_other_than(&from->go, 0);
  say_whether("it is still there without the first one", is_filled(place, 10));
  return 0;
}
static int hold(uintptr_t unused) {
  uint32_t out[2];
  say_number("create", shm_create(LENGTH, 4096, out));
  say_whether("aligned", out[1] % 4096 == 0);
  say_whether("empty", is_filled(out[1], 0));
  fill(out[1], 9);
  passed.area = out[0];
  int pid = start_member("attach", (uintptr_t)&passed);
  until_other_than(&passed.here, 0);
  say_whether("the first one sees what the member has written", is_filled(out[1], 10));
  say_number("detach", shm_detach(out[0]));
  say_number("a second detach", shm_detach(out[0]));
  passed.go = 1;
  ended(pid);
  say_number("attach when nobody has it", looks(out[0]));
  say_number("an area that never was", looks(12345678));
  say_number("no length", shm_create(0, 16, out));
  say_number("an odd alignment", shm_create(16, 3, out));
  return 0;
}

/* Makes an area, does something with it and ends without giving it back. */
static int leave_behind(uintptr_t at) {
  struct passed *to = (struct passed *)at;
  uint32_t out[2];
  if (shm_create(LENGTH, 16, out) != 0) return 3;
  fill(out[1], 11);
  to->area = out[0];
  if (to->go == 1) shm_pin(out[0], &to->pin);
  if (to->go == 2) {
    shm_pin(out[0], &to->pin);
    say_number("the member's pin becomes the group's", shm_route_group(to->pin));
  }
  if (to->go == 3) say_number("the member publishes", shm_publish(KIND, out[0], 0, 77, &to->token));
  return 0;
}
static void after(int what) {
  passed.go = what;
  int status = ended(start_member("leave", (uintptr_t)&passed));
  if (status != 0) say_number("the member ended with", status);
}
static int unpin(uintptr_t pin) { return -shm_unpin(pin); }
static int pins(uintptr_t unused) {
  after(0);
  say_number("held by one that has ended", looks(passed.area));
  after(1);
  say_number("pinned by one that has ended", looks(passed.area));
  say_number("its pin", shm_unpin(passed.pin));
  after(2);
  uint32_t at = 0;
  say_number("pinned by the group", shm_attach(passed.area, &at));
  say_whether("with what was in it", is_filled(at, 11));
  shm_detach(passed.area);
  say_number("another member unpins it", ended(start_member("unpin", passed.pin)));
  say_number("a second time", shm_unpin(passed.pin));
  say_number("the area", looks(passed.area));
  return 0;
}

static int withdraw(uintptr_t token) { return -shm_withdraw(token); }
static int publications(uintptr_t unused) {
  uint32_t out[7], first[2], second[2];
  after(3);
  say_number("another kind", shm_publication_open(passed.token, KIND + 1, out));
  say_number("open what an ended one has published", shm_publication_open(passed.token, KIND, out));
  say_whether("its area, length and number", out[0] == passed.area && out[2] == LENGTH && out[6] == 77);
  say_whether("with what was in it", is_filled(out[1], 11));
  say_number("nothing for a second area", out[3] | out[4] | out[5]);
  say_number("detach", shm_detach(out[0]));
  say_number("withdraw what somebody else has published", shm_withdraw(passed.token));

  shm_create(LENGTH, 16, first);
  shm_create(LENGTH, 16, second);
  say_number("two areas", shm_publish(KIND, first[0], second[0], 0, &passed.token));
  shm_detach(first[0]);
  shm_detach(second[0]);
  say_number("they stay", looks(first[0]) | looks(second[0]));
  say_number("a member withdraws it", ended(start_member("withdraw", passed.token)));
  say_number("the first one withdraws it", shm_withdraw(passed.token));
  say_number("a second time", shm_withdraw(passed.token));
  say_number("the first area", looks(first[0]));
  say_number("the second", looks(second[0]));
  say_number("publish what nobody has", shm_publish(KIND, first[0], 0, 0, &passed.token));
  return 0;
}

/* The areas of members that end are used again: together these are more than a memory has. */
static int many(uintptr_t unused) {
  int wrong = 0;
  for (int round = 0; round < 1000; round++) {
    uint32_t out[2];
    enum { LARGE = 10 << 20 };
    if (shm_create(LARGE, PAGE, out) != 0) return say_number("no room in round", round), 1;
    unsigned char *last = (unsigned char *)(uintptr_t)(out[1] + LARGE - 1);
    wrong += *last != 0;
    *last = 1;
    shm_detach(out[0]);
  }
  say_number("areas of 1,000 that were not empty", wrong);
  return 0;
}
const struct job jobs[] = {
    {"hold", hold},   {"attach", attach}, {"pins", pins},         {"leave", leave_behind},
    {"unpin", unpin}, {"many", many},     {"publications", publications}, {"withdraw", withdraw},
    {0},
};
#else
const struct job jobs[] = {{0}};
#endif
