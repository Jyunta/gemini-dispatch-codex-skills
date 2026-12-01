#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, realpathSync } from 'node:fs';
import { access, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_MODEL = 'dsv4.1f';
const DEEPSEEK = 'deepseek-v4.1-flash';
const REDACTED = '<REDACTED>';
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const TOKEN = /\b(?:Bearer[ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/gi;
const SECRET_KEY = 'api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|private[_-]?key';
const YAML_BLOCK = new RegExp(String.raw`^(( *)(["']?)(?:${SECRET_KEY})\3 *: *[|>][-+1-9]{0,2} *(?:#.*)?\r?\n)((?:\2 +[^\r\n]*(?:\r?\n|$))+)`, 'gim');
const SECRET_PAIR = new RegExp(String.raw`(?:(?<![\w-])|(?<=^-))(["']?)(?:${SECRET_KEY})\1[ \t]*[:=][ \t]*("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|''|[^'\\])*'|[^"'\s,}\]#](?:[^\r\n,}\]#]|(?<![ \t])#)*)`, 'gim');

export function redactSecrets(text) {
  let count = 0;
  const mark = () => {
    count += 1;
    return REDACTED;
  };
  text = text.replace(PEM, mark).replace(YAML_BLOCK, (pair, header, indent, _quote, value) => {
    const secret = value.trim();
    if (secret === REDACTED || secret.length < 8) return pair;
    const newline = /\r?\n$/.exec(value)?.[0] ?? '';
    return header + indent + ' ' + mark() + newline;
  }).replace(SECRET_PAIR, (pair, _quote, value) => {
    const quoted = value.startsWith('"') || value.startsWith("'");
    const secret = quoted ? value.slice(1, -1) : value.trimEnd();
    if (secret === REDACTED || secret.length < 8) return pair;
    const replacement = mark();
    const prefix = pair.slice(0, -value.length);
    if (quoted) return prefix + value[0] + replacement + value.at(-1);
    return prefix + replacement + value.slice(secret.length);
  }).replace(TOKEN, mark);
  return { text, count };
}

function redactInput(text, apiKey) {
  const result = redactSecrets(text);
  if (!apiKey) return result;
  const parts = result.text.split(apiKey);
  return { text: parts.join(REDACTED), count: result.count + parts.length - 1 };
}

export async function loadMaasConfig(configPath) {
  const path = configPath ?? process.env.OPENCODE_CONFIG ?? join(homedir(), '.config/opencode/opencode.json');
  let config;
  try {
    config = await new Response(await readFile(path)).json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('OpenCode config must contain valid JSON.');
    throw new Error('Could not read OpenCode config. Check --config or OPENCODE_CONFIG.');
  }

  const provider = config?.providers?.['hw-maas'] ?? config?.provider?.['hw-maas'];
  const { baseURL, apiKey } = provider?.settings ?? {};
  if (typeof baseURL !== 'string' || !/^https?:\/\//i.test(baseURL)
      || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('OpenCode config must define hw-maas settings.baseURL and settings.apiKey.');
  }
  return { baseURL, apiKey, availableModels: Object.keys(provider.models ?? {}) };
}

export function resolveModelAlias(modelArg = DEFAULT_MODEL) {
  const model = modelArg.replace(/^hw-maas\//, '');
  if (model === DEFAULT_MODEL) return DEEPSEEK;
  if (model === 'glm5.3f') return 'glm-5.3-flash';
  return model;
}

export function resolveModelRoutes(modelArg, availableModels = []) {
  const primary = resolveModelAlias(modelArg);
  if (primary !== DEEPSEEK) return [primary];
  return [primary, ...['volcengine', 'baidu', 'dashscope']
    .map((provider) => `${provider}/${primary}`)
    .filter((route) => availableModels.includes(route))];
}

export async function callMaasChat({
  baseURL, apiKey, routes, messages, maxTokens, thinking, timeoutMs,
  fallbackDisableThinking = thinking?.type === 'enabled', fetchImpl = fetch,
}) {
  const started = performance.now();
  const endpoint = `${baseURL.replace(/\/$/, '')}/chat/completions`;
  let failure = 'No hw-maas routes were configured.';
  let thinkingFallback = false;
  routeAttempts: for (const [index, routeUsed] of routes.entries()) {
    let requestThinking = thinking;
    while (true) {
      const signal = AbortSignal.timeout(timeoutMs);
      let response;
      let payload;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: routeUsed, messages, max_tokens: maxTokens, temperature: 0, thinking: requestThinking }),
          signal,
        });
        if (response.ok) payload = await response.json();
      } catch (error) {
        if (response && error instanceof SyntaxError && !signal.aborted) {
          throw new Error('hw-maas returned invalid JSON.');
        }
        const timedOut = signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
        if (timedOut && requestThinking?.type === 'enabled' && fallbackDisableThinking) {
          requestThinking = { type: 'disabled' };
          thinkingFallback = true;
          continue;
        }
        failure = timedOut
          ? 'hw-maas request timed out.'
          : 'hw-maas network request failed.';
        continue routeAttempts;
      }

      if (!response.ok) {
        failure = `hw-maas returned HTTP ${response.status}.`;
        await response.body?.cancel().catch(() => {});
        if (response.status === 429 || response.status >= 500 && response.status <= 599) continue routeAttempts;
        throw new Error(failure);
      }

      const choice = payload?.choices?.[0];
      const { content, reasoning_content: reasoning } = choice?.message ?? {};
      if (typeof content !== 'string' || !content.trim()) {
        if ((typeof reasoning === 'string' && reasoning.trim()) || choice?.finish_reason === 'length') {
          if (response.status === 200 && requestThinking?.type === 'enabled' && fallbackDisableThinking) {
            requestThinking = { type: 'disabled' };
            thinkingFallback = true;
            continue;
          }
          throw new Error('hw-maas used the token budget without returning an answer. Raise --max-tokens.');
        }
        throw new Error('hw-maas returned an empty answer.');
      }

      return {
        routeUsed,
        responseModel: payload.model ?? routeUsed,
        content,
        usage: payload.usage ?? null,
        elapsedMs: Math.round(performance.now() - started),
        attempts: index + 1,
        thinkingFallback,
      };
    }
  }
  throw new Error(failure);
}

function safeSlice(text, start, end) {
  if (/[\uDC00-\uDFFF]/.test(text[start] ?? '')) start += 1;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end -= 1;
  return text.slice(start, Math.max(start, end));
}

export function truncateForDigest(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };

  const marker = '\n[TRUNCATED]\n';
  if (maxChars <= marker.length) return { text: '[TRUNCATED]'.slice(0, maxChars), truncated: true };
  const budget = maxChars - marker.length;
  const headEnd = Math.floor(budget * 0.4);
  const tailStart = text.length - Math.floor(budget * 0.5);
  const errorBudget = budget - headEnd - (text.length - tailStart);
  const head = safeSlice(text, 0, headEnd);
  const tail = safeSlice(text, tailStart, text.length);
  const errorLines = [];
  if (errorBudget > 1) {
    let remaining = errorBudget;
    const middle = text.slice(headEnd - (headEnd > 0 ? 1 : 0), tailStart + 1);
    for (const [, line] of middle.matchAll(/\n([^\r\n]+)(?=\r?\n)/g)) {
      const keyword = /error|exception|fail|traceback|panic/i.exec(line);
      if (!keyword) continue;
      const start = Math.max(0, keyword.index + keyword[0].length - (remaining - 1));
      const excerpt = safeSlice(line, start, Math.min(line.length, start + remaining - 1)).trimEnd();
      if (excerpt) {
        errorLines.push(excerpt + '\n');
        remaining -= excerpt.length + 1;
      }
      if (remaining <= 1) break;
    }
  }
  return { text: head + marker + errorLines.join('') + tail, truncated: true };
}

export function summarizeReviewFindings(markdown) {
  const counts = { Blocking: 0, High: 0, Medium: 0, Low: 0, INSUFFICIENT_CONTEXT: 0, NO_ISSUES_FOUND: 0 };
  let severity;
  let fence;
  for (const line of markdown.split(/\r?\n/)) {
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (fenceMarker && fenceMarker[1].startsWith(fence) && !fenceMarker[2].trim()) fence = undefined;
      continue;
    }
    if (fenceMarker) {
      fence = fenceMarker[1];
      continue;
    }
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) severity = ['Blocking', 'High', 'Medium', 'Low'].find((name) => name === heading[1]);
    if (severity && /^ {0,3}-\s+\[[^\]]+:\d+[^\]]*\]/.test(line)) counts[severity] += 1;
    const status = /^\s*(?:#{1,6}\s+)?(?:[-*]\s+)?[`*]*(INSUFFICIENT_CONTEXT|NO_ISSUES_FOUND)(?=$|[\s:`*：])/.exec(line);
    if (status) counts[status[1]] += 1;
  }
  return counts;
}

const DIGEST_PROMPT = `对提供的日志或文本生成精炼的结构化摘要，总计不超过 35 行。仅依据输入内容，保留关键证据和可确定的行号，不要编造，不要写客套话。按以下顺序使用标题：
## 结论摘要
## 关键行号/证据
## 异常与错误
## 建议下一步`;

const SCOUT_PREFIX = 'Read-only repository scouting. Do not modify files. Return at most 40 lines with exact file paths and line numbers.\n\n';

const REVIEW_PROMPT = `进行单轮、零工具的静态盲审，只依据提供的材料。不要猜测缺失的文件或符号。需要更多上下文时输出 INSUFFICIENT_CONTEXT 并列出所需的确切文件或符号。
将发现严格分组在 ### Blocking、### High、### Medium、### Low 下。每项按“- [file:line] issue | trigger | minimal fix”格式书写，最多 3 句。无实际问题时输出 NO_ISSUES_FOUND。`;

const optionsByCommand = {
  digest: ['model', 'focus', 'max-chars', 'max-tokens', 'thinking-budget', 'timeout', 'out', 'config'],
  scout: ['model', 'dir', 'prompt-file', 'timeout', 'out', 'opencode-bin'],
  'blind-review': ['bundle', 'git-ref', 'design', 'model', 'max-chars', 'max-tokens', 'thinking-budget', 'timeout', 'out-dir', 'config'],
};
const usageByCommand = {
  digest: `digest <file> [options]
  --model <name>       Model (default dsv4.1f)
  --focus <text>       Focus the digest on this topic
  --max-chars <n>      Input limit (default 180000)
  --max-tokens <n>     Total token budget (default 8192)
  --thinking-budget <n> Thinking token budget (default 2048, 0 disables)
  --no-thinking       Disable thinking, overriding --thinking-budget
  --timeout <sec>      Timeout per route (default 60)
  --out <path>         Write the digest (default /tmp/maas-dispatch/digest-*.md)
  --config <path>      OpenCode config path
  --verbose            Print the full digest`,
  scout: `scout [prompt] [options]
  --model <name>       Model (default dsv4.1f)
  --dir <path>         Repository directory (default current directory)
  --prompt-file <path> Read a prompt from a file
  --timeout <sec>      Process timeout (default 90)
  --out <path>         Write the scout log (default /tmp/maas-dispatch/scout-*.log)
  --opencode-bin <path> Override the OpenCode executable
  --verbose            Print the full scout log`,
  'blind-review': `blind-review (--bundle <path> | --git-ref <ref>) [options]
  --bundle <path>      Read a static review bundle
  --git-ref <ref>      Build a bundle from a commit or revision range
  --design <path>      Append design or contract context
  --model <list>       Comma-separated models (default dsv4.1f)
  --max-chars <n>      Input limit (default 220000)
  --max-tokens <n>     Total token budget (default 8192)
  --thinking-budget <n> Thinking token budget (default 0, disabled; try 3000 for deeper review)
  --no-thinking       Disable thinking, overriding --thinking-budget
  --timeout <sec>      Timeout per request (default 45)
  --out-dir <path>     Write review files (default /tmp/maas-dispatch/review-*)
  --config <path>      OpenCode config path
  --verbose            Print the full reviews`,
};

function integerOption(values, name, fallback, max = Number.MAX_SAFE_INTEGER, min = 1) {
  const input = values[name];
  if (input === undefined) return fallback;
  const number = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(number) || number < min || number > max) {
    const range = min === 0 ? 'non-negative' : 'positive';
    throw new Error(`--${name} must be a ${range} integer (maximum ${max}).`);
  }
  return number;
}

function defaultPath(command, extension = '') {
  return join('/tmp/maas-dispatch', `${command}-${Date.now()}-${randomUUID().slice(0, 8)}${extension}`);
}

async function writePrivate(path, content) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await file.chmod(0o600);
    await file.truncate(0);
    await file.writeFile(content);
  } finally {
    await file.close();
  }
}

function printBody(body, limit, preview, outPath, verbose) {
  const lines = body.trimEnd().split(/\r?\n/);
  if (verbose || lines.length <= limit) console.log(body.trimEnd());
  else console.log(lines.slice(0, preview).join('\n') + `\n[Output truncated. Full output: ${outPath}]`);
}

function receipt(values, hideKey) {
  return JSON.stringify(values, (_key, value) => typeof value === 'string' ? hideKey(value) : value);
}

function chatOptions(config, values, model, system, input, defaults) {
  const maxTokens = integerOption(values, 'max-tokens', defaults.maxTokens);
  const thinkingBudget = integerOption(values, 'thinking-budget', defaults.thinkingBudget, Number.MAX_SAFE_INTEGER, 0);
  const thinkingEnabled = !values['no-thinking'] && thinkingBudget > 0;
  if (thinkingEnabled && maxTokens <= thinkingBudget) {
    throw new Error('--max-tokens must exceed the thinking budget. Raise --max-tokens, lower --thinking-budget, or use --no-thinking.');
  }
  return {
    ...config,
    routes: resolveModelRoutes(model, config.availableModels),
    messages: [{ role: 'system', content: system }, { role: 'user', content: input }],
    maxTokens,
    thinking: thinkingEnabled ? { type: 'enabled', budget_tokens: thinkingBudget } : { type: 'disabled' },
    timeoutMs: integerOption(values, 'timeout', defaults.timeout, 4_294_967) * 1000,
  };
}

async function digest(file, values, config, hideKey) {
  const outPath = resolve(values.out ?? defaultPath('digest', '.md'));
  const maxChars = integerOption(values, 'max-chars', 180_000);
  const source = redactInput(await readFile(file, 'utf8'), config.apiKey);
  const focus = redactInput(values.focus ?? '', config.apiKey);
  const input = truncateForDigest(source.text, maxChars);
  const prompt = focus.text ? `关注重点：${focus.text}\n\n${input.text}` : input.text;
  const result = await callMaasChat(chatOptions(config, values, values.model, DIGEST_PROMPT, prompt, {
    maxTokens: 8192, thinkingBudget: 2048, timeout: 60,
  }));
  const { content, ...metadata } = result;
  const body = hideKey(content);
  const summary = receipt({
    ...metadata, redactedCount: source.count + focus.count, truncated: input.truncated, outPath,
  }, hideKey);
  await writePrivate(outPath, `<!-- dispatch-maas ${summary.replaceAll('--', '\\u002d\\u002d')} -->\n\n${body}\n`);
  console.log(summary);
  printBody(body, 45, 35, hideKey(outPath), values.verbose);
}

async function findOpenCode(override) {
  const explicit = override ?? process.env.OPENCODE_BIN;
  const candidates = explicit === undefined
    ? [...(process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'opencode')),
      join(homedir(), '.opencode/bin/opencode')]
    : [explicit];
  for (const candidate of candidates) {
    const path = resolve(candidate);
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Continue through PATH and the user install location.
    }
  }
  throw new Error('Could not find an executable OpenCode binary. Use --opencode-bin or OPENCODE_BIN.');
}

function captureProcess(command, args, { cwd, timeoutMs } = {}) {
  return new Promise((resolveResult, reject) => {
    const useProcessGroup = timeoutMs !== undefined && process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd, detached: useProcessGroup, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') child.kill('SIGKILL');
        }
      } else {
        child.kill('SIGKILL');
      }
    }, timeoutMs);

    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error(`Could not start ${command === 'git' ? 'git' : 'OpenCode'}.`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, exitCode: timedOut ? 124 : code ?? 1, signal, timedOut });
    });
  });
}

async function scout(prompt, values, config, hideKey) {
  if (prompt !== undefined && values['prompt-file'] !== undefined) {
    throw new Error('Provide either a scout prompt or --prompt-file.');
  }
  const dir = await realpath(resolve(values.dir ?? process.cwd()));
  const outPath = resolve(values.out ?? defaultPath('scout', '.log'));
  const source = values['prompt-file'] === undefined
    ? prompt ?? 'Map the repository’s main components and entry points.'
    : await readFile(values['prompt-file'], 'utf8');
  const finalPrompt = SCOUT_PREFIX + redactInput(source, config?.apiKey).text;
  const model = `hw-maas/${resolveModelAlias(values.model)}`;
  const bin = await findOpenCode(values['opencode-bin']);
  const timeoutMs = integerOption(values, 'timeout', 90, 2_147_483) * 1000;
  const started = performance.now();
  const { stdout, stderr, exitCode, signal, timedOut } = await captureProcess(
    bin, ['run', '--agent', 'plan', '--archived', '--model', model, finalPrompt], { cwd: dir, timeoutMs },
  );
  const elapsedMs = Math.round(performance.now() - started);
  const output = [stdout, stderr].filter(Boolean).join(stdout.endsWith('\n') ? '' : '\n');
  const body = redactInput(output, config?.apiKey).text;
  await writePrivate(outPath, body);
  console.log(receipt({ model, dir, exitCode, elapsedMs, outPath, ...(timedOut ? { timedOut } : { signal }) }, hideKey));
  const preview = exitCode === 0 && !values.verbose && stdout.trim()
    ? redactInput(stdout, config?.apiKey).text
    : body;
  if (preview) printBody(preview, 45, 45, hideKey(outPath), values.verbose);
  if (timedOut) console.error('OpenCode timed out. Raise --timeout to allow more time.');
  process.exitCode = exitCode;
}

async function gitOutput(args, errorMessage) {
  const { stdout, exitCode } = await captureProcess('git', ['--no-pager', ...args]);
  if (exitCode !== 0) throw new Error(errorMessage);
  return stdout;
}

async function gitBundle(ref) {
  const range = /^(.*?)\.(\.\.?)(.*)$/.exec(ref);
  const revisions = range ? [range[1] || 'HEAD', range[3] || 'HEAD'] : [ref];
  const hashes = await Promise.all(revisions.map(async (revision) => {
    const hash = await gitOutput(
      ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      'Could not resolve --git-ref to a commit or revision range.',
    );
    return hash.trim();
  }));
  if (range) {
    const comparison = hashes.join(`.${range[2]}`);
    return gitOutput(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', comparison, '--'],
      'Could not build a review bundle from the git range.');
  }
  return gitOutput(['show', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', hashes[0], '--'],
    'Could not build a review bundle from the git commit.');
}

async function blindReview(values, config, hideKey) {
  const outDir = resolve(values['out-dir'] ?? defaultPath('review'));
  const maxChars = integerOption(values, 'max-chars', 220_000);
  const models = (values.model ?? DEFAULT_MODEL).split(',').map((model) => model.trim());
  if (models.some((model) => !resolveModelAlias(model))) throw new Error('--model must list non-empty model names.');

  const fromGit = values['git-ref'] !== undefined;
  let bundle = fromGit ? await gitBundle(values['git-ref']) : await readFile(values.bundle, 'utf8');
  if (values.design !== undefined) bundle += `\n\n## Design / contract\n\n${await readFile(values.design, 'utf8')}`;
  const source = redactInput(bundle, config.apiKey);
  const input = truncateForDigest(source.text, maxChars);
  if (fromGit) await writePrivate(join(outDir, 'bundle.md'), source.text);

  const filenames = new Set(['bundle']);
  const reports = models.map((model) => {
    const stem = model.replace(/[^a-z0-9_-]/gi, '_').slice(0, 160);
    let filename = stem;
    for (let suffix = 2; filenames.has(filename.toLowerCase()); suffix += 1) filename = `${stem}-${suffix}`;
    filenames.add(filename.toLowerCase());
    return { model, reportPath: join(outDir, `${filename}.md`) };
  });

  const outcomes = await Promise.allSettled(reports.map(async (report) => {
    const { model, reportPath } = report;
    const started = performance.now();
    try {
      const result = await callMaasChat(chatOptions(config, values, model, REVIEW_PROMPT, input.text, {
        maxTokens: 8192, thinkingBudget: 0, timeout: 45,
      }));
      report.result = result;
      const body = hideKey(result.content);
      await writePrivate(reportPath, body);
      return { ...result, counts: summarizeReviewFindings(body), body };
    } finally {
      report.elapsedMs = Math.round(performance.now() - started);
    }
  }));

  for (const [index, outcome] of outcomes.entries()) {
    const { model, reportPath, elapsedMs, result } = reports[index];
    const common = { model, redactedCount: source.count, truncated: input.truncated };
    if (outcome.status === 'rejected') {
      process.exitCode = 1;
      console.log(receipt({
        ...common, routeUsed: result?.routeUsed ?? null, status: 'error', elapsedMs,
        usage: result?.usage ?? null, thinkingFallback: result?.thinkingFallback ?? false,
        counts: null, reportPath: null, error: outcome.reason.message,
      }, hideKey));
      continue;
    }
    const { routeUsed, usage, thinkingFallback, counts, body } = outcome.value;
    console.log(receipt({ ...common, routeUsed, status: 'ok', elapsedMs, usage, thinkingFallback, counts, reportPath }, hideKey));
    if (values.verbose) console.log(body);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === '--help' || command === '-h') {
    console.log('Usage: dispatch-maas <digest | scout | blind-review> [options]\n'
      + 'Run dispatch-maas <command> --help for options.');
    return;
  }
  if (!Object.hasOwn(optionsByCommand, command)) throw new Error('Unknown command. Run dispatch-maas --help.');

  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ...Object.fromEntries(optionsByCommand[command].map((name) => [name, { type: 'string' }])),
        ...(command === 'scout' ? {} : { 'no-thinking': { type: 'boolean' } }),
        help: { type: 'boolean', short: 'h' },
        verbose: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new Error(`Invalid arguments (${error.code}). Run dispatch-maas ${command} --help.`);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(`Usage: dispatch-maas ${usageByCommand[command]}\n  -h, --help           Show this help`);
    return;
  }
  if (command === 'digest' && positionals.length !== 1) throw new Error('digest requires exactly one file.');
  if (command === 'scout' && positionals.length > 1) throw new Error('Quote the scout prompt as a single argument.');
  if (command === 'blind-review'
      && (positionals.length || (values.bundle === undefined) === (values['git-ref'] === undefined))) {
    throw new Error('blind-review requires exactly one of --bundle or --git-ref.');
  }

  const config = command === 'scout'
    ? await loadMaasConfig().catch(() => undefined)
    : await loadMaasConfig(values.config);
  const hideKey = (text) => config ? text.replaceAll(config.apiKey, REDACTED) : text;
  try {
    if (command === 'digest') await digest(positionals[0], values, config, hideKey);
    if (command === 'scout') await scout(positionals[0], values, config, hideKey);
    if (command === 'blind-review') await blindReview(values, config, hideKey);
  } catch (error) {
    throw new Error(hideKey(error.message));
  }
}

if (process.argv[1] && existsSync(process.argv[1])
    && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`dispatch-maas: ${error.message}`);
    process.exitCode = 1;
  });
}
