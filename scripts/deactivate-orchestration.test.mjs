import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ANTIGRAVITY_CORE_SKILLS, CODEX_CORE_SKILLS,
} from "../packages/guardrails/verify-orchestration.mjs";
import { activateOrchestration } from "./activate-orchestration.mjs";
import { deactivateOrchestration, stripExecutorInstructions } from "./deactivate-orchestration.mjs";

const start = "<!-- agy-codex-executor:start -->";
const end = "<!-- agy-codex-executor:end -->";
const managed = `${start}\nManaged instructions\n${end}`;
const repoRoot = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const cli = fileURLToPath(new URL("./deactivate-orchestration.mjs", import.meta.url));
const profiles = [
  "orchestration", "findings-reviewer.config.toml", "orchestration.config.toml",
  "review-sol.config.toml", "redteam-astra.config.toml",
];
const dispatchCommands = ["dispatch-codex", "dispatch-maas"];
const userHook = { PreInvocation: [{ type: "command", command: "printf user" }] };

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orchestration-deactivate-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const geminiRoot = path.join(home, "gemini");
  const codexRoot = path.join(home, "codex");
  const binDir = path.join(home, "bin");
  const config = path.join(geminiRoot, "config");
  const commandRoot = path.join(binDir, ".jesse-merhi-skills-commands");
  return {
    options: { home, geminiRoot, codexRoot, binDir, skipCodexLogin: true, skipCodexExecpolicy: true },
    geminiFile: path.join(geminiRoot, "GEMINI.md"),
    hooks: path.join(config, "hooks.json"),
    agySkills: path.join(config, "skills"),
    legacyView: path.join(config, ".skill-variants", "jesse-merhi-skills"),
    agents: path.join(codexRoot, "AGENTS.md"),
    rules: path.join(codexRoot, "rules", "guardrails.rules"),
    codexSkills: path.join(codexRoot, "skills"),
    codexView: path.join(codexRoot, ".skill-variants", "jesse-merhi-skills"),
    commandRoot,
    manifest: path.join(commandRoot, "manifest.json"),
  };
}

function write(filename, content) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
}

function read(filename) {
  return fs.readFileSync(filename, "utf8");
}

function readJson(filename) {
  return JSON.parse(read(filename));
}

function assertMissing(...filenames) {
  for (const filename of filenames) {
    assert.equal(fs.lstatSync(filename, { throwIfNoEntry: false }), undefined, filename);
  }
}

function cliPreview({ geminiRoot, codexRoot, binDir }) {
  return JSON.parse(execFileSync(process.execPath, [
    cli, "--dry-run", "--json", "--gemini-root", geminiRoot, "--codex-root", codexRoot, "--bin-dir", binDir,
  ], { encoding: "utf8" }));
}

function treeState(root) {
  const entries = [];
  const visit = (filename) => {
    const stat = fs.lstatSync(filename, { bigint: true });
    entries.push([filename, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs]);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(filename).sort()) visit(path.join(filename, name));
    } else {
      entries.push(stat.isSymbolicLink() ? fs.readlinkSync(filename) : fs.readFileSync(filename));
    }
  };
  visit(root);
  return entries;
}

test("strips one executor block and preserves user text and line endings", () => {
  const prefix = "# Local rules\r\n\tKeep whitespace. \r\n\r\n";
  const suffix = "# More rules\r\nUser text.\r\n\r\n";
  assert.equal(stripExecutorInstructions(prefix + managed.replaceAll("\n", "\r\n") + "\r\n\r\n" + suffix),
    prefix + suffix);
  assert.equal(stripExecutorInstructions(`${managed}\n\n\n${suffix}`), `\n${suffix}`);
  assert.equal(stripExecutorInstructions(`Local rules\n\n${managed}\n`), "Local rules\n");
});

test("strips an executor-only file and is idempotent for unmarked instructions", () => {
  assert.equal(stripExecutorInstructions(`${managed}\n`), "");
  const user = "\n# Local rules  \r\n\r\n";
  assert.equal(stripExecutorInstructions(stripExecutorInstructions(user)), user);
});

test("rejects unpaired, reversed, and duplicated executor markers", () => {
  for (const invalid of [start, end, `${end}\n${start}`, `${start}\n${managed}`, `${managed}\n${end}`]) {
    assert.throws(() => stripExecutorInstructions(invalid), /Invalid agy-codex-executor markers/);
  }
});

test("full deactivation previews without writes, preserves user files, and supports reactivation", (t) => {
  const f = fixture(t);
  assert.equal(activateOrchestration(f.options).verification.ok, true);
  const installedCommands = readJson(f.manifest).commands.map(({ name }) => path.join(f.options.binDir, name));
  const hooks = { ...readJson(f.hooks), "user-hook": userHook };
  write(f.hooks, JSON.stringify(hooks));
  fs.chmodSync(f.hooks, 0o640);
  write(path.join(f.legacyView, ".skill-variant-view.json"), JSON.stringify({
    schemaVersion: 1, sourceRoot: path.join(repoRoot, "skills"), profile: "gemini-4-neon", skills: [],
  }));
  const agents = "# Local Codex instructions\r\nKeep line endings.  \r\n";
  write(f.agents, `${read(f.agents)}\n${agents}`);
  const userFiles = new Map([
    [path.join(f.agySkills, "user-skill", "SKILL.md"), "# My Antigravity skill\n"],
    [path.join(f.codexSkills, "user-skill", "SKILL.md"), "# My Codex skill\n"],
    [path.join(f.codexSkills, ".system", "example", "SKILL.md"), "# Built-in skill\n"],
    [path.join(f.options.binDir, "user-command"), "#!/bin/sh\nprintf user\n"],
  ]);
  for (const [filename, content] of userFiles) write(filename, content);

  const before = treeState(f.options.home);
  const preview = cliPreview(f.options);
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.mode, "full");
  assert.deepEqual(treeState(f.options.home), before);

  const report = deactivateOrchestration(f.options);
  assert.deepEqual(report, { ...preview, dryRun: false });
  assert.ok(report.changedCount > 0);
  assert.equal(report.changedCount, report.removed.length + report.updated.length);
  assertMissing(f.geminiFile, f.rules, f.legacyView, f.codexView, f.commandRoot, ...installedCommands,
    ...profiles.map(name => path.join(f.options.codexRoot, name)),
    ...ANTIGRAVITY_CORE_SKILLS.map(name => path.join(f.agySkills, name)),
    ...CODEX_CORE_SKILLS.map(name => path.join(f.codexSkills, name)));
  assert.equal(read(f.hooks), `${JSON.stringify({ "user-hook": userHook }, null, 2)}\n`);
  assert.equal(fs.statSync(f.hooks).mode & 0o777, 0o640);
  assert.equal(read(f.agents), agents);
  for (const [filename, content] of userFiles) assert.equal(read(filename), content);

  const deactivated = treeState(f.options.home);
  assert.equal(deactivateOrchestration(f.options).changedCount, 0);
  // The second call briefly acquires a lock in the Codex root. Check the files below it.
  assert.deepEqual(treeState(f.options.home).filter(entry => entry[0] !== f.options.codexRoot),
    deactivated.filter(entry => entry[0] !== f.options.codexRoot));
  assert.equal(activateOrchestration(f.options).verification.ok, true);
});

test("orchestration-only with the command guard retains general skills and restores dispatch on activation", (t) => {
  const f = fixture(t);
  assert.equal(activateOrchestration(f.options).verification.ok, true);
  const guardHook = readJson(f.hooks)["deterministic-command-guard"];
  const guardRules = fs.readlinkSync(f.rules);
  const originalManifest = readJson(f.manifest);
  const inventoryLink = path.join(f.options.binDir, "skill-cleanup-inventory");
  const inventory = read(inventoryLink);

  const report = deactivateOrchestration({ ...f.options, orchestrationOnly: true, keepCommandGuard: true });
  assert.equal(report.mode, "orchestration-only");
  assert.equal(report.keepCommandGuard, true);
  assertMissing(f.geminiFile, f.agents, path.join(f.agySkills, "agy-codex-orchestrator"),
    path.join(f.options.codexRoot, "review-sol.config.toml"), path.join(f.options.codexRoot, "redteam-astra.config.toml"),
    ...dispatchCommands.flatMap(name => [path.join(f.options.binDir, name), path.join(f.commandRoot, name)]));
  assert.deepEqual(readJson(f.hooks), { "deterministic-command-guard": guardHook });
  assert.equal(fs.readlinkSync(f.rules), guardRules);
  assert.equal(read(inventoryLink), inventory);
  assert.deepEqual(readJson(f.manifest), {
    ...originalManifest, commands: originalManifest.commands.filter(({ name }) => !dispatchCommands.includes(name)),
  });
  for (const name of ["coding-standards", "code-review"]) {
    assert.ok(fs.statSync(path.join(f.agySkills, name, "SKILL.md")).isFile());
  }
  assert.ok(fs.lstatSync(path.join(f.codexSkills, "coding-standards")).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(f.options.codexRoot, "orchestration")).isSymbolicLink());
  assert.equal(deactivateOrchestration({ ...f.options, orchestrationOnly: true, keepCommandGuard: true }).changedCount, 0);
  assert.equal(activateOrchestration(f.options).verification.ok, true);
});

test("deactivation preserves user replacements and foreign ownership", (t) => {
  const f = fixture(t);
  const userGemini = "# Custom Gemini instructions\n";
  const dispatch = path.join(f.options.binDir, "dispatch-codex");
  const userDispatch = "#!/bin/sh\nprintf custom\n";
  const foreignSkill = path.join(f.agySkills, "foreign-skill");
  const profile = path.join(f.options.codexRoot, "review-sol.config.toml");
  const foreignSource = path.join(f.options.home, "foreign");
  write(f.geminiFile, userGemini);
  write(dispatch, userDispatch);
  write(path.join(f.commandRoot, "dispatch-codex"), "#!/bin/sh\n");
  write(f.manifest, JSON.stringify({
    schemaVersion: 1, sourceRoot: path.join(repoRoot, "skills"),
    commands: [{ name: "dispatch-codex", skill: "agy-codex-orchestrator", target: "/unused", runtime: ["node"] }],
  }));
  write(path.join(foreignSkill, ".jesse-merhi-skill.json"), JSON.stringify({
    schemaVersion: 1, sourceRoot: foreignSource, profile: "gemini-4-neon",
  }));
  fs.mkdirSync(f.options.codexRoot);
  fs.symlinkSync(path.join(foreignSource, "review-sol.config.toml"), profile);

  const preview = cliPreview(f.options);
  for (const filename of [f.geminiFile, dispatch, foreignSkill, profile]) assert.ok(preview.preserved.includes(filename));
  assert.deepEqual(preview.removed, [f.commandRoot]);

  const report = deactivateOrchestration(f.options);
  assert.deepEqual(report, { ...preview, dryRun: false });
  assert.equal(read(f.geminiFile), userGemini);
  assert.equal(read(dispatch), userDispatch);
  assert.equal(readJson(path.join(foreignSkill, ".jesse-merhi-skill.json")).sourceRoot, foreignSource);
  assert.equal(fs.readlinkSync(profile), path.join(foreignSource, "review-sol.config.toml"));
  assertMissing(f.commandRoot);
});

test("the health gate is disabled before malformed Codex instructions stop deactivation", (t) => {
  const f = fixture(t);
  const malformed = `${start}\nUnpaired managed block\n`;
  write(f.agents, malformed);
  write(f.hooks, JSON.stringify({ "orchestration-health-gate": {}, "user-hook": userHook }));
  fs.symlinkSync(path.join(repoRoot, "gemini", "GEMINI.md"), f.geminiFile);

  assert.throws(() => deactivateOrchestration(f.options), /Invalid agy-codex-executor markers/);
  assert.deepEqual(readJson(f.hooks), { "user-hook": userHook });
  assert.equal(read(f.agents), malformed);
  assert.ok(fs.lstatSync(f.geminiFile).isSymbolicLink());
});
