// Pure rebuild decision for a preview encoder whose encode() fails: a hiccup is
// left alone, a run of failures (or an encoder that says it is broken) makes the
// engine tear the encoder down and set it up again.
#include "common/encode_failure_policy.h"

#include <cstdlib>
#include <iostream>

using namespace broadify::pgm;

static void fail(const char *m) { std::cerr << "encode_failure_policy_test failed: " << m << std::endl; std::exit(1); }

int main() {
  // Short enough to beat the web viewer's 5 s stall watchdog many times over, long enough for a single hiccup.
  if (kMaxConsecutiveEncodeFailures < 2 || kMaxConsecutiveEncodeFailures > 30) fail("threshold out of range");

  EncodeFailurePolicy policy;
  if (policy.consecutiveFailures() != 0) fail("starts at zero");

  // Below the threshold nothing happens; the count is visible.
  for (uint32_t i = 1; i < kMaxConsecutiveEncodeFailures; ++i) {
    if (policy.onFailure()) fail("rebuilt before the threshold");
    if (policy.consecutiveFailures() != i) fail("count does not follow the failures");
  }
  // The Nth consecutive failure rebuilds, and the count starts over.
  if (!policy.onFailure()) fail("not rebuilt at the threshold");
  if (policy.consecutiveFailures() != 0) fail("count not reset after the rebuild");
  // ... so the next run needs N failures again, not one.
  if (policy.onFailure()) fail("rebuilt again on the next single failure");

  // A success in between is a hiccup: the count starts over.
  EncodeFailurePolicy hiccup;
  for (uint32_t i = 1; i < kMaxConsecutiveEncodeFailures; ++i) {
    if (hiccup.onFailure()) fail("hiccup: rebuilt before the threshold");
  }
  hiccup.onSuccess();
  if (hiccup.consecutiveFailures() != 0) fail("success must reset the count");
  for (uint32_t i = 1; i < kMaxConsecutiveEncodeFailures; ++i) {
    if (hiccup.onFailure()) fail("hiccup: rebuilt before the threshold after a success");
  }
  if (!hiccup.onFailure()) fail("hiccup: not rebuilt at the threshold after a success");

  // An encoder that reports itself broken is rebuilt on its first failed frame.
  EncodeFailurePolicy broken;
  if (!broken.onFailure(/*encoderBroken=*/true)) fail("a broken encoder must be rebuilt at once");
  if (broken.consecutiveFailures() != 0) fail("count not reset after the broken rebuild");

  // reset(): a new encoder or none at all.
  EncodeFailurePolicy fresh;
  fresh.onFailure();
  fresh.onFailure();
  fresh.reset();
  if (fresh.consecutiveFailures() != 0) fail("reset must clear the count");

  std::cout << "encode_failure_policy_test passed" << std::endl;
  return 0;
}
