#include <atomic>
#include <condition_variable>
#include <iostream>
#include <mutex>
#include <thread>

std::mutex lock;
std::condition_variable ready;
constexpr int participants = 2;
int arrived;
std::atomic<int> destroyed;
std::atomic<int> caught;

struct Lifetime {
  ~Lifetime() { ++destroyed; }
};

void rendezvous() {
  std::unique_lock guard(lock);
  ++arrived;
  ready.notify_all();
  ready.wait(guard, [] { return arrived == participants; });
}

// Keep both handlers active across a blocking call, then rethrow the current
// exception. Sharing libc++abi's caught-exception stack would mix up the IDs.
void hold_exception(int id) {
  try {
    throw id;
  } catch (int) {
    rendezvous();
    throw;
  }
}

void worker(int id) {
  thread_local Lifetime lifetime;
  try {
    hold_exception(id);
  } catch (int value) {
    if (value == id)
      ++caught;
  }
}

int main(int argc, char **) {
  if (argc > 1) {
    std::thread([] { throw 1; }).join();
    return 2;
  }
  std::thread first(worker, 1);
  std::thread second(worker, 2);
  first.join();
  second.join();
  std::cout << "caught " << caught.load() << ", destroyed " << destroyed.load()
            << '\n';
}
