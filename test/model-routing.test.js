import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const HOUR = 3600_000;
const FABLE = 'claude-fable-5';
const OI = '7d_oi';

function makeAccounts(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `acct-${i}`,
    type: 'oauth',
    accessToken: `tok-${i}`,
    refreshToken: `r-${i}`,
    expiresAt: Date.now() + HOUR,
  }));
}

// Mark an account "measured" (has real unified data) so selection runs the
// use-or-lose path instead of cold-start warm-up.
function measure(am, idx, sessionUtil = 0.10, weeklyUtil = 0.10, now = Date.now()) {
  am.accounts[idx].quota.unified5h = sessionUtil;
  am.accounts[idx].quota.unified5hReset = now + 4 * HOUR;
  am.accounts[idx].quota.unified7d = weeklyUtil;
  am.accounts[idx].quota.unified7dReset = now + 5 * 24 * HOUR;
}

function setFable(am, idx, util, resetInMs = 6 * 24 * HOUR, now = Date.now()) {
  am.accounts[idx].quota.modelWeekly[OI] = { utilization: util, reset: now + resetInMs };
}

// ── account-manager primitives ────────────────────────────────────────────

test('noteModelWindow + isModelWindowExhausted: learned model, over threshold', () => {
  const am = new AccountManager(makeAccounts(2), 0.98);
  am.noteModelWindow(FABLE, OI);
  setFable(am, 0, 1.0);   // exhausted
  setFable(am, 1, 0.30);  // fine
  assert.equal(am.isModelWindowExhausted(0, FABLE), true);
  assert.equal(am.isModelWindowExhausted(1, FABLE), false);
});

test('isModelWindowExhausted: unlearned model and unknown-quota account are never exhausted', () => {
  const am = new AccountManager(makeAccounts(2), 0.98);
  setFable(am, 0, 1.0);
  // Model not learned yet → no window known → not exhausted.
  assert.equal(am.isModelWindowExhausted(0, FABLE), false);
  am.noteModelWindow(FABLE, OI);
  // acct-1 has no modelWeekly data for the window → optimistic, not exhausted.
  assert.equal(am.isModelWindowExhausted(1, FABLE), false);
});

test('modelWindowExhaustedAccounts: only over-threshold accounts of a learned model', () => {
  const am = new AccountManager(makeAccounts(3), 0.98);
  am.noteModelWindow(FABLE, OI);
  setFable(am, 0, 1.0);    // exhausted
  setFable(am, 1, 0.985);  // >= 0.98 → exhausted
  setFable(am, 2, 0.50);   // fine
  const out = am.modelWindowExhaustedAccounts(FABLE);
  assert.deepEqual([...out].map(a => a.name).sort(), ['acct-0', 'acct-1']);
  // Unlearned model → empty regardless of quota state.
  assert.equal(am.modelWindowExhaustedAccounts('claude-sonnet-5').size, 0);
});

test('isUnifiedNearQuota ignores unified-status: it is the part-2 discriminator', () => {
  const am = new AccountManager(makeAccounts(1), 0.98);
  measure(am, 0, 0.05, 0.06);              // unified genuinely low
  am.accounts[0].quota.unifiedStatus = 'rejected'; // a Fable 429 sets this even so
  am.noteModelWindow(FABLE, OI);
  setFable(am, 0, 1.0);
  // isExhausted() trusts the rejected flag; isUnifiedNearQuota() must not.
  assert.equal(am.isExhausted(0), true);
  assert.equal(am.isUnifiedNearQuota(0), false);
  // Now the account's unified weekly is genuinely spent → both true.
  am.accounts[0].quota.unified7d = 1.0;
  assert.equal(am.isUnifiedNearQuota(0), true);
});

test('selection: a Fable-exhausted account is excluded for the Fable model', () => {
  const am = new AccountManager(makeAccounts(2), 0.98);
  const now = Date.now();
  measure(am, 0, 0.10, 0.10, now);
  measure(am, 1, 0.20, 0.20, now);
  // acct-0 would win use-or-lose (lower usage) but its Fable window is spent.
  am.noteModelWindow(FABLE, OI);
  setFable(am, 0, 1.0);
  const exclude = am.modelWindowExhaustedAccounts(FABLE);
  assert.equal(am.getActiveAccount(exclude).name, 'acct-1');
  // Without the model exclusion, acct-0 is still chosen (unaffected for other models).
  assert.equal(am.getActiveAccount().name, 'acct-0');
});

test('fallback guard: when every account is Fable-exhausted, the exclusion leaves nothing usable', () => {
  const am = new AccountManager(makeAccounts(2), 0.98);
  measure(am, 0);
  measure(am, 1);
  am.noteModelWindow(FABLE, OI);
  setFable(am, 0, 1.0);
  setFable(am, 1, 1.0);
  const exclude = am.modelWindowExhaustedAccounts(FABLE);
  assert.equal(exclude.size, 2);
  // server.js drops the model exclusion in this case (anyUsable/anyCapped false)
  // so routing is no worse than today rather than stranding the request.
  assert.equal(am.anyUsable(exclude), false);
  assert.equal(am.anyCapped(exclude), false);
});

test('affinity home that is Fable-excluded is skipped', async () => {
  const accts = makeAccounts(2);
  accts[0].priority = 0; // pin acct-0 so the first acquire homes affinity there
  const am = new AccountManager(accts, 0.98);
  measure(am, 0);
  measure(am, 1);
  const key = {}; // WeakMap-valid affinity key (a client socket stand-in)
  const home = await am.acquireAccount(null, 0, null, key);
  assert.equal(home.name, 'acct-0');
  am.releaseAccount(home);
  // acct-0's Fable window is now spent → excluded for the Fable request even
  // though it is this connection's affinity home.
  am.noteModelWindow(FABLE, OI);
  setFable(am, 0, 1.0);
  const exclude = am.modelWindowExhaustedAccounts(FABLE);
  const picked = await am.acquireAccount(exclude, 0, null, key);
  assert.equal(picked.name, 'acct-1');
});

// ── server integration (part-2: no global throttle on a model-scoped 429) ──

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function startProxy(am, upstreamPort) {
  return createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false, // isolate from background warm-up probes
  });
}

// A model-scoped (Fable) 429: the binding limit is the 7d_oi window, so upstream
// sets unified-status: rejected AND 7d_oi utilization ~1, while the account's
// OVERALL unified 5h/7d utilization stays low.
function fable429(res) {
  const resetSec = Math.floor((Date.now() + 6 * 24 * HOUR) / 1000);
  res.writeHead(429, {
    'retry-after': '300',
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-5h-utilization': '0.05',
    'anthropic-ratelimit-unified-7d-utilization': '0.06',
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
    'anthropic-ratelimit-unified-7d_oi-reset': String(resetSec),
    'content-type': 'application/json',
  });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
}

test('model-scoped (Fable) 429 fails over WITHOUT throttling the account', async () => {
  const upstream = http.createServer((req, res) => {
    const auth = req.headers['authorization'] || '';
    if (auth.includes('tok-0')) fable429(res);            // acct-0 Fable exhausted
    else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(makeAccounts(2), 0.98);
  const proxy = startProxy(am, upstreamPort);
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: FABLE, messages: [] }),
    });
    await res.text();
    assert.equal(res.status, 200);                          // served by the Fable-available account
    assert.equal(am.accounts[0].status, 'active');          // ← part-2: NOT globally throttled
    assert.equal(am.accounts[0].quota.modelWeekly[OI].utilization, 1.0); // window recorded
    assert.ok(am.modelWindowLabels.get(FABLE)?.has(OI));    // model→window learned
  } finally {
    proxy.close();
    upstream.close();
  }
});

// A GENUINE account exhaustion (unified 7d spent) that happens on a Fable request
// must STILL throttle — part-2 only spares the account when unified is fine.
function unifiedExhaustion429(res) {
  res.writeHead(429, {
    'retry-after': '300',
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-7d-utilization': '1.0', // unified genuinely spent
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
    'content-type': 'application/json',
  });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
}

test('genuine unified exhaustion on a Fable request still throttles the account', async () => {
  const upstream = http.createServer((req, res) => {
    const auth = req.headers['authorization'] || '';
    if (auth.includes('tok-0')) unifiedExhaustion429(res);
    else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(makeAccounts(2), 0.98);
  const proxy = startProxy(am, upstreamPort);
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: FABLE, messages: [] }),
    });
    await res.text();
    assert.equal(res.status, 200);                    // served by the healthy account
    assert.equal(am.accounts[0].status, 'throttled'); // real exhaustion → still throttled
  } finally {
    proxy.close();
    upstream.close();
  }
});
