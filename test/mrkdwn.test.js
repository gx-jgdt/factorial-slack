import { test } from 'node:test';
import assert from 'node:assert/strict';

// index.js checks both env vars at import time, and only runs main() when executed
// directly - so these are never used to reach Factorial or Slack
process.env.FACTORIAL_API_KEY = 'unused-by-this-test';
process.env.SLACK_WEBHOOK_URL = 'unused-by-this-test';
const { mrkdwn } = await import('../src/index.js');

test('neutralises a channel-wide ping hidden in a name', () => {
  assert.equal(mrkdwn('Javier <!channel>'), 'Javier &lt;!channel&gt;');
});

test('neutralises a link hidden in a name', () => {
  assert.equal(
    mrkdwn('<https://evil.example|Payroll update>'),
    '&lt;https://evil.example|Payroll update&gt;',
  );
});

test('escapes & once, not twice', () => {
  assert.equal(mrkdwn('Legal & Finance'), 'Legal &amp; Finance');
  assert.equal(mrkdwn('a < b & c > d'), 'a &lt; b &amp; c &gt; d');
});

test('leaves ordinary names untouched', () => {
  assert.equal(mrkdwn('Lucía Sanz-Peña'), 'Lucía Sanz-Peña');
});
