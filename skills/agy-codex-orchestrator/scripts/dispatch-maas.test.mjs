import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  callMaasChat, redactSecrets, resolveModelRoutes, summarizeReviewFindings, truncateForDigest,
} from './dispatch-maas.mjs';

const cli = fileURLToPath(new URL('./dispatch-maas.mjs', import.meta.url));
const run = promisify(execFile);
const key = 'fixture-credential-without-known-prefix';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-maas-test-'));
  t.after(() => rm(dir, { recursive: true }));
  return dir;
}

test('redacts credential formats without losing surrounding evidence', () => {
  const inputs = [
    ['Authorization: Bearer Abcdefghijkl0123', 'Authorization: <REDACTED>'],
    ['sk-abcdefghijklmnop', '<REDACTED>'],
    ['AIza01234567890123456789', '<REDACTED>'],
    ['ghp_01234567890123456789', '<REDACTED>'],
    ['github_pat_01234567890123456789', '<REDACTED>'],
    ['xoxb-1234567890', '<REDACTED>'],
    ['AKIA0123456789012345', '<REDACTED>'],
    ['{"apiKey":"arbitrary-credential","port":443}', '{"apiKey":"<REDACTED>","port":443}'],
    ['refresh_token: "value with spaces"', 'refresh_token: "<REDACTED>"'],
    ['  private_key: |-\n    multi-line\n    private value\n  port: 443',
      '  private_key: |-\n   <REDACTED>\n  port: 443'],
    ['CLIENT_SECRET=long#secret # comment', 'CLIENT_SECRET=<REDACTED> # comment'],
    ['-PASSWORD=old-password', '-PASSWORD=<REDACTED>'],
    ['password: short', 'password: short'],
    ['-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----', '<REDACTED>'],
  ];
  assert.deepEqual(redactSecrets(inputs.map(([input]) => input).join('\n')), {
    text: inputs.map(([, expected]) => expected).join('\n'),
    count: 13,
  });
});

test('keeps the head, tail and an omitted error inside the character budget', () => {
  const log = 'START🙂' + '🙂'.repeat(200) + '\nERROR database down\n' + '🙂'.repeat(200) + '🙂END';
  const result = truncateForDigest(log, 321);
  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= 321);
  assert.ok(result.text.isWellFormed());
  assert.match(result.text, /^START[\s\S]*\[TRUNCATED\][\s\S]*ERROR database down[\s\S]*END$/);
  assert.deepEqual(truncateForDigest('small log', 100), { text: 'small log', truncated: false });
});

test('backs off through the configured DeepSeek routes and reports the actual response', async () => {
  const primary = 'deepseek-v4.1-flash';
  const routes = resolveModelRoutes('hw-maas/dsv4.1f', [
    'dashscope/' + primary, 'volcengine/' + primary, 'baidu/' + primary,
  ]);
  const requestModels = [];
  const result = await callMaasChat({
    baseURL: 'https://maas.invalid/v1/', apiKey: key, routes, messages: [], maxTokens: 20, timeoutMs: 500,
    async fetchImpl(url, { body, signal }) {
      assert.equal(url, 'https://maas.invalid/v1/chat/completions');
      assert.ok(signal instanceof AbortSignal);
      requestModels.push(JSON.parse(body).model);
      if (requestModels.length === 1) return new Response('busy', { status: 429 });
      if (requestModels.length === 2) throw new DOMException('expired', 'TimeoutError');
      if (requestModels.length === 3) return new Response('down', { status: 503 });
      return Response.json({ model: 'reported-model', choices: [{ message: { content: 'answer' } }] });
    },
  });
  assert.deepEqual(requestModels, [primary, 'volcengine/' + primary, 'baidu/' + primary, 'dashscope/' + primary]);
  assert.equal(result.routeUsed, 'dashscope/' + primary);
  assert.equal(result.attempts, 4);
  assert.equal(result.responseModel, 'reported-model');
  assert.equal(result.content, 'answer');
});

test('retries the same route once with thinking disabled after budget exhaustion', async () => {
  const thinking = { type: 'enabled', budget_tokens: 12 };
  const requests = [];
  const result = await callMaasChat({
    baseURL: 'https://maas.invalid', apiKey: key, routes: ['primary', 'backup'],
    messages: [], maxTokens: 20, thinking, timeoutMs: 500,
    async fetchImpl(_url, { body }) {
      const request = JSON.parse(body);
      requests.push({ model: request.model, thinking: request.thinking });
      if (requests.length === 1) {
        return Response.json({ choices: [{
          message: { content: '', reasoning_content: 'thinking' }, finish_reason: 'length',
        }] });
      }
      return Response.json({ choices: [{ message: { content: 'answer' } }] });
    },
  });
  assert.deepEqual(requests, [
    { model: 'primary', thinking },
    { model: 'primary', thinking: { type: 'disabled' } },
  ]);
  assert.equal(result.routeUsed, 'primary');
  assert.equal(result.content, 'answer');
  assert.equal(result.thinkingFallback, true);
});

test('retries the same route once with thinking disabled after a timeout', async () => {
  const thinking = { type: 'enabled', budget_tokens: 3000 };
  const requests = [];
  const result = await callMaasChat({
    baseURL: 'https://maas.invalid', apiKey: key, routes: ['primary', 'backup'],
    messages: [], maxTokens: 8192, thinking, timeoutMs: 500,
    async fetchImpl(_url, { body }) {
      const request = JSON.parse(body);
      requests.push({ model: request.model, thinking: request.thinking });
      if (requests.length === 1) throw new DOMException('expired', 'TimeoutError');
      return Response.json({ choices: [{ message: { content: 'answer' } }] });
    },
  });
  assert.deepEqual(requests, [
    { model: 'primary', thinking },
    { model: 'primary', thinking: { type: 'disabled' } },
  ]);
  assert.equal(result.routeUsed, 'primary');
  assert.equal(result.content, 'answer');
  assert.equal(result.thinkingFallback, true);
});

test('stops requesting after a non-retryable status or when thinking fallback is unavailable', async () => {
  const enabled = { type: 'enabled', budget_tokens: 12 };
  const fixtures = [
    { status: 401, expected: /HTTP 401/, requestCount: 1 },
    { thinking: { type: 'disabled' }, requestCount: 1 },
    { thinking: enabled, fallbackDisableThinking: false, requestCount: 1 },
    { thinking: enabled, requestCount: 2 },
  ];
  for (const { status, expected = /--max-tokens/, requestCount, ...options } of fixtures) {
    let requests = 0;
    await assert.rejects(callMaasChat({
      baseURL: 'https://maas.invalid', apiKey: key, routes: ['primary', 'backup'],
      messages: [], maxTokens: 20, timeoutMs: 500, ...options,
      fetchImpl: async () => {
        requests += 1;
        assert.ok(requests <= requestCount);
        if (status) return new Response(key, { status });
        return Response.json({ choices: [{ message: {}, finish_reason: 'length' }] });
      },
    }), (error) => expected.test(error.message) && !error.message.includes(key));
    assert.equal(requests, requestCount);
  }
});

test('serializes enabled and disabled thinking and omits an undefined value', async () => {
  for (const thinking of [{ type: 'enabled', budget_tokens: 12 }, { type: 'disabled' }, undefined]) {
    let payload;
    await callMaasChat({
      baseURL: 'https://maas.invalid', apiKey: key, routes: ['primary'],
      messages: [], maxTokens: 20, thinking, timeoutMs: 500,
      async fetchImpl(_url, { body }) {
        payload = JSON.parse(body);
        return Response.json({ choices: [{ message: { content: 'answer' } }] });
      },
    });
    assert.equal(Object.hasOwn(payload, 'thinking'), thinking !== undefined);
    assert.deepEqual(payload.thinking, thinking);
  }
});

test('counts actual review findings and status markers outside code blocks', () => {
  const review = [
    '### Blocking', '- [src/main.js:17] crash | empty input | add guard', '  - supporting detail',
    '### High', '- [src/model.js:24] stale answer | retry | reset state',
    '### Notes', '- [src/notes.js:1] supporting context',
    '```md', '### Low', '- [fake.js:3] example', 'NO_ISSUES_FOUND', '```',
    'INSUFFICIENT_CONTEXT: src/owner.js',
  ].join('\n');
  assert.deepEqual(summarizeReviewFindings(review), {
    Blocking: 1, High: 1, Medium: 0, Low: 0, INSUFFICIENT_CONTEXT: 1, NO_ISSUES_FOUND: 0,
  });
  assert.equal(summarizeReviewFindings('**NO_ISSUES_FOUND**').NO_ISSUES_FOUND, 1);
});

test('digest and concurrent blind review use redacted input and persist private reports', async (t) => {
  const dir = await fixture(t);
  const config = join(dir, 'config.json');
  const input = join(dir, 'input.txt');
  const digest = join(dir, 'digest.md');
  const design = join(dir, 'design.md');
  const outDir = join(dir, 'reports');
  await writeFile(config, JSON.stringify({ provider: { 'hw-maas': {
    settings: { baseURL: 'https://maas.invalid/v1', apiKey: key }, models: {},
  } } }));
  await writeFile(input, `source evidence\npassword: another-fixture-secret\n${key}`);
  await writeFile(design, 'design evidence');
  await writeFile(digest, 'preexisting output', { mode: 0o644 });

  const mockFetch = `
    let reviewers = 0;
    let release;
    const ready = new Promise((resolve) => { release = resolve; });
    const key = ${JSON.stringify(key)};
    const createTimeout = AbortSignal.timeout;
    const timeouts = new WeakMap();
    AbortSignal.timeout = (ms) => {
      const signal = createTimeout(ms);
      timeouts.set(signal, ms);
      return signal;
    };
    globalThis.fetch = async (url, options) => {
      const { model, messages, max_tokens, temperature, thinking } = JSON.parse(options.body);
      const input = messages[1].content;
      if (url !== 'https://maas.invalid/v1/chat/completions' || options.headers.Authorization !== 'Bearer ' + key
        || temperature !== 0 || input.includes(key) || input.includes('another-fixture-secret')
        || !input.includes('source evidence')) return new Response(null, { status: 400 });
      const reviewing = input.includes('design evidence');
      if (max_tokens !== 8192 || timeouts.get(options.signal) !== (reviewing ? 45000 : 60000)
        || thinking?.type !== (reviewing ? 'disabled' : 'enabled')
        || (!reviewing && thinking.budget_tokens !== 2048)) {
        return new Response(null, { status: 400 });
      }
      if (reviewing) {
        if (++reviewers === 2) release();
        await Promise.race([ready, new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Expected parallel reviews')), 1000);
          timer.unref();
        })]);
        if (model === 'glm-5.3-flash') return new Response(key, { status: 401 });
      }
      const content = reviewing ? 'NO_ISSUES_FOUND' : '结论：source evidence ' + key;
      return Response.json({ choices: [{ message: { content } }], usage: { total_tokens: 17 } });
    };
  `;
  const launch = (...args) => run(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(mockFetch), cli, ...args, '--config', config],
    { timeout: 5000 });

  const digestResult = await launch('digest', input, '--focus', key, '--out', digest);
  const [digestReceipt, digestBody] = digestResult.stdout.split('\n');
  assert.equal(JSON.parse(digestReceipt).redactedCount, 3);
  assert.equal(JSON.parse(digestReceipt).thinkingFallback, false);
  assert.match(digestBody, /source evidence <REDACTED>/);
  const saved = await readFile(digest, 'utf8');
  assert.match(saved, /<!-- dispatch-maas .*\n\n结论/);
  assert.ok(!saved.includes(key));
  assert.equal((await stat(digest)).mode & 0o777, 0o600);

  const review = await launch('blind-review', '--bundle', input, '--design', design,
    '--model', 'dsv4.1f,glm5.3f', '--out-dir', outDir).catch((error) => error);
  assert.equal(review.code, 1);
  assert.ok(!review.stdout.includes(key));
  const [success, failure] = review.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(success.counts.NO_ISSUES_FOUND, 1);
  assert.equal(success.thinkingFallback, false);
  assert.equal(failure.status, 'error');
  assert.match(failure.error, /HTTP 401/);
  assert.equal(await readFile(success.reportPath, 'utf8'), 'NO_ISSUES_FOUND');
  assert.equal((await stat(success.reportPath)).mode & 0o777, 0o600);
});

test('scout forwards the plan prompt and records both streams on a nonzero exit', async (t) => {
  const dir = await fixture(t);
  const binary = join(dir, 'fake-opencode');
  const output = join(dir, 'scout.log');
  await writeFile(binary, `#!${process.execPath}
    console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
    console.error('scout diagnostic');
    process.exitCode = 7;
  `, { mode: 0o755 });
  const scout = await run(process.execPath, [cli, 'scout', 'Find the entry point',
    '--dir', dir, '--opencode-bin', binary, '--model', 'glm5.3f', '--out', output],
  { timeout: 5000 }).catch((error) => error);
  assert.equal(scout.code, 7);
  assert.equal(JSON.parse(scout.stdout.split('\n')[0]).exitCode, 7);
  assert.match(scout.stdout, /scout diagnostic/);
  const [data, diagnostic] = (await readFile(output, 'utf8')).trimEnd().split('\n');
  const { args, cwd } = JSON.parse(data);
  assert.deepEqual(args.slice(0, -1), ['run', '--agent', 'plan', '--archived', '--model', 'hw-maas/glm-5.3-flash']);
  assert.match(args.at(-1), /Do not modify files[\s\S]*Find the entry point$/);
  assert.equal(cwd, await realpath(dir));
  assert.equal(diagnostic, 'scout diagnostic');
  assert.equal((await stat(output)).mode & 0o777, 0o600);
});

test('scout hides tool traces in a successful preview and saves both streams', async (t) => {
  const dir = await fixture(t);
  const binary = join(dir, 'fake-opencode');
  const output = join(dir, 'scout.log');
  await writeFile(binary, `#!${process.execPath}
    console.log('scout result');
    console.error('OpenCode tool trace');
  `, { mode: 0o755 });
  const args = [cli, 'scout', '--dir', dir, '--opencode-bin', binary, '--out', output];
  const { stdout, stderr } = await run(process.execPath, args, { timeout: 5000 });
  const [receipt, ...preview] = stdout.trimEnd().split('\n');
  assert.equal(JSON.parse(receipt).exitCode, 0);
  assert.deepEqual(preview, ['scout result']);
  assert.doesNotMatch(stderr, /OpenCode tool trace/);
  assert.equal(await readFile(output, 'utf8'), 'scout result\nOpenCode tool trace\n');

  const verbose = await run(process.execPath, [...args, '--verbose'], { timeout: 5000 });
  assert.match(verbose.stdout, /scout result\nOpenCode tool trace/);
});

test('scout terminates an overdue process and keeps its partial output', async (t) => {
  const dir = await fixture(t);
  const binary = join(dir, 'fake-opencode');
  const output = join(dir, 'scout.log');
  await writeFile(binary, `#!${process.execPath}
    console.log('partial scout evidence');
    setInterval(() => {}, 1000);
  `, { mode: 0o755 });
  const scout = await run(process.execPath, [cli, 'scout', '--dir', dir, '--opencode-bin', binary,
    '--timeout', '1', '--out', output], { timeout: 5000 }).catch((error) => error);
  assert.equal(scout.code, 124);
  assert.equal(JSON.parse(scout.stdout.split('\n')[0]).timedOut, true);
  assert.match(await readFile(output, 'utf8'), /partial scout evidence/);
});
