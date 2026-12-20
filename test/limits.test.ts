// Which agent errors count as a usage limit, so the task hands off to another account instead of failing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RATE_LIMIT_RE, resetsAtFrom } from '../src/drivers/types.ts';
import { DEAD_LOGIN } from '../src/signin.ts';

test('limits: Claude Code\'s "hit your … limit" wordings are usage limits', () => {
  for (const s of [
    "You've hit your weekly limit · resets 3pm (America/New_York)",
    "You've hit your weekly limit · resets Dec 21 at 3pm (America/New_York)",
    "You've hit your 5-hour limit · resets 6:30pm (America/New_York)",
    "You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage?from=cc_cli_limit",
    "You've hit your weekly Opus limit · resets 3pm",
    "You've hit your session limit · resets 6pm",
    'Claude AI usage limit reached|1766300000',
    'API Error: 429 Too Many Requests',
  ]) assert.ok(RATE_LIMIT_RE.test(s), s);
});

test('limits: ordinary failures are not usage limits', () => {
  for (const s of ['claude exited 1', 'TypeError: cannot read properties of undefined', 'The build failed: 3 tests broke', 'limited time offer', 'The request hit the context window limit', "You've hit your context limit", 'Prompt hit the maximum output token limit', "You've hit your session context window limit"])
    assert.ok(!RATE_LIMIT_RE.test(s), s);
  assert.ok(!DEAD_LOGIN.test("You've hit your weekly limit · resets 3pm"));
});

test('limits: the reset time a limit message names', () => {
  const now = Date.UTC(2026, 11, 20, 23, 11) / 1000; // 11:11pm UTC
  assert.equal(resetsAtFrom("You've hit your 5-hour limit · resets 1:10am (UTC)", now), Date.UTC(2026, 11, 21, 1, 10) / 1000);
  assert.equal(resetsAtFrom("You've hit your 5-hour limit · resets 11:30pm (UTC)", now), Date.UTC(2026, 11, 20, 23, 30) / 1000);
  assert.equal(resetsAtFrom("You've hit your weekly limit · resets 3pm (America/New_York)", now, 'America/New_York') != null, true);
  // A zone that isn't UTC or this machine's, a date, or no time at all: unknown (the limit then counts for an hour).
  for (const s of ["You've hit your weekly limit · resets 3pm (America/New_York)", "You've hit your weekly limit · resets Dec 21 at 3pm (UTC)", 'usage limit reached', "resets 13pm (UTC)"]) {
    assert.equal(resetsAtFrom(s, now, 'UTC'), null, s);
  }
});
