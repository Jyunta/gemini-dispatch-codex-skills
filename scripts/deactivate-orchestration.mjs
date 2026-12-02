#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { decodeJsonRecord, resolveOrchestrationPaths } from "../packages/guardrails/verify-orchestration.mjs";
import { withOutputLock } from "../skills/writing-for-agents/scripts/materialize-skill-variants.mjs";

const orchestrationSkill = "agy-codex-orchestrator";
const reviewerProfiles = ["review-sol.config.toml", "redteam-astra.config.toml"];
const otherProfiles = ["orchestration", "findings-reviewer.config.toml", "orchestration.config.toml"];
const viewPath = path.join(".skill-variants", "jesse-merhi-skills");
const viewMarker = ".skill-variant-view.json";
const commandName = /^[a-z][a-z0-9-]*$/u;

export function stripExecutorInstructions(existing) {
  const markers = [...existing.matchAll(/^<!-- agy-codex-executor:(start|end) -->\r?$/gm)];
  if (markers.length === 0) return existing;
  const [start, end] = markers;
  if (markers.length !== 2 || start[1] !== "start" || end[1] !== "end") {
    throw new Error("Invalid agy-codex-executor markers in Codex AGENTS.md");
  }

  const prefix = existing.slice(0, start.index);
  const suffix = existing.slice(end.index + end[0].length).replace(/^\n/u, "");
  const blankLine = /^[\t ]*\r?\n/u;
  if (suffix === "") return prefix.replace(/(\r?\n)[\t ]*\r?\n$/u, "$1");
  if (prefix === "" || /\r?\n[\t ]*\r?\n$/u.test(prefix)) {
    return prefix + suffix.replace(blankLine, "");
  }
  return prefix + suffix;
}

function atomicWrite(filename, contents, mode) {
  const staging = fs.mkdtempSync(`${filename}.deactivate-`);
  try {
    const prepared = path.join(staging, "config");
    fs.writeFileSync(prepared, contents, { mode });
    fs.chmodSync(prepared, mode);
    fs.renameSync(prepared, filename);
  } finally {
    fs.rmSync(staging, { recursive: true });
  }
}

function readMarker(directory, name) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const filename = path.join(directory, name);
  if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return undefined;
  const contents = fs.readFileSync(filename, "utf8");
  try {
    return decodeJsonRecord(contents);
  } catch {
    return undefined;
  }
}

function canonicalPath(filename) {
  try {
    return fs.realpathSync(filename);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return path.resolve(filename);
  }
}

function ownsSource(marker, sourceRoot) {
  const source = marker?.sourceRoot;
  return typeof source === "string" && path.isAbsolute(source) && canonicalPath(source) === sourceRoot;
}

function isInside(filename, directory) {
  const relative = path.relative(directory, filename);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function directoryEntries(directory) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(directory).sort();
}

function updateHooks(filename, keepCommandGuard, changes) {
  const entry = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (entry === undefined) return;
  const file = fs.statSync(filename);
  if (!file.isFile()) throw new Error(`Expected a file at ${filename}`);
  const hooks = decodeJsonRecord(fs.readFileSync(filename, "utf8"));
  const removeKeys = keepCommandGuard
    ? ["orchestration-health-gate"]
    : ["orchestration-health-gate", "deterministic-command-guard"];
  const keys = removeKeys.filter(key => Object.hasOwn(hooks, key));
  if (keys.length === 0) return;
  for (const key of keys) delete hooks[key];
  changes.write(filename, `${JSON.stringify(hooks, null, 2)}\n`, entry);
}

function updateExecutorInstructions(filename, changes) {
  const entry = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (entry === undefined) return;
  if (!fs.statSync(filename).isFile()) throw new Error(`Expected a file at ${filename}`);
  const existing = fs.readFileSync(filename, "utf8");
  const stripped = stripExecutorInstructions(existing);
  if (stripped === existing) return;
  if (stripped.trim() === "") changes.remove(filename);
  else changes.write(filename, stripped, entry);
}

function removeView(view, skills, sourceRoot, changes) {
  if (!fs.lstatSync(view, { throwIfNoEntry: false })) return;
  if (!ownsSource(readMarker(view, viewMarker), sourceRoot)) {
    changes.preserve(view);
    return;
  }

  if (skills !== undefined) {
    for (const name of directoryEntries(skills)) {
      if (name === ".system") continue;
      changes.removeLink(path.join(skills, name), target => isInside(target, view), false);
    }
  }
  changes.remove(view, true);
}

function removeCommands(binDir, sourceRoot, orchestrationOnly, changes) {
  const outputRoot = path.join(binDir, ".jesse-merhi-skills-commands");
  if (!fs.lstatSync(outputRoot, { throwIfNoEntry: false })) return;
  const manifestName = "manifest.json";
  const manifest = readMarker(outputRoot, manifestName);
  if (!ownsSource(manifest, sourceRoot) || manifest.schemaVersion !== 1 || !Array.isArray(manifest.commands)
      || manifest.commands.some(command => typeof command?.name !== "string" || !commandName.test(command.name)
        || typeof command.skill !== "string" || !commandName.test(command.skill))) {
    changes.preserve(outputRoot);
    return;
  }
  const names = new Set(manifest.commands.map(command => command.name));
  if (names.size !== manifest.commands.length
      || directoryEntries(outputRoot).some(name => name !== manifestName
        && (!names.has(name) || fs.lstatSync(path.join(outputRoot, name)).isDirectory()))) {
    changes.preserve(outputRoot);
    return;
  }

  const selected = orchestrationOnly
    ? manifest.commands.filter(command => command.skill === orchestrationSkill)
    : manifest.commands;
  if (orchestrationOnly && selected.length === 0 && manifest.commands.length > 0) return;
  for (const { name } of selected) {
    changes.removeLink(path.join(binDir, name), target => target === path.join(outputRoot, name));
  }

  if (selected.length === manifest.commands.length) {
    changes.remove(outputRoot, true);
    return;
  }
  for (const { name } of selected) {
    const launcher = path.join(outputRoot, name);
    if (fs.lstatSync(launcher, { throwIfNoEntry: false })) changes.remove(launcher);
  }
  const filename = path.join(outputRoot, manifestName);
  const commands = manifest.commands.filter(command => command.skill !== orchestrationSkill);
  changes.write(filename, `${JSON.stringify({ ...manifest, commands }, null, 2)}\n`, fs.lstatSync(filename));
}

export function deactivateOrchestration(options = {}) {
  const { repoRoot, geminiRoot, codexRoot, binDir } = resolveOrchestrationPaths(options);
  const { dryRun = false, orchestrationOnly = false, keepCommandGuard = false } = options;
  const removed = [];
  const updated = [];
  const preserved = [];
  const changes = {
    remove(filename, recursive = false) {
      if (!dryRun) {
        if (recursive) fs.rmSync(filename, { recursive: true });
        else fs.unlinkSync(filename);
      }
      removed.push(filename);
    },
    write(filename, contents, entry) {
      if (!dryRun) atomicWrite(filename, contents, entry.isFile() ? entry.mode & 0o777 : 0o600);
      updated.push(filename);
    },
    preserve(filename) {
      preserved.push(filename);
    },
    removeLink(filename, ownsTarget, reportPreserved = true) {
      const entry = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (entry === undefined) return;
      if (entry.isSymbolicLink() && ownsTarget(path.resolve(path.dirname(filename), fs.readlinkSync(filename)))) {
        changes.remove(filename);
      } else if (reportPreserved) {
        changes.preserve(filename);
      }
    },
  };

  const deactivate = () => {
    const config = path.join(geminiRoot, "config");
    // Publish the hook edit before touching anything the health gate checks.
    updateHooks(path.join(config, "hooks.json"), keepCommandGuard, changes);
    updateExecutorInstructions(path.join(codexRoot, "AGENTS.md"), changes);

    const sourceRoot = canonicalPath(path.join(repoRoot, "skills"));
    changes.removeLink(path.join(geminiRoot, "GEMINI.md"), target => target === path.join(repoRoot, "gemini", "GEMINI.md"));
    const agySkills = path.join(config, "skills");
    for (const name of directoryEntries(agySkills)) {
      if (orchestrationOnly && name !== orchestrationSkill) continue;
      const skill = path.join(agySkills, name);
      if (ownsSource(readMarker(skill, ".jesse-merhi-skill.json"), sourceRoot)) changes.remove(skill, true);
      else changes.preserve(skill);
    }
    if (!orchestrationOnly) removeView(path.join(config, viewPath), undefined, sourceRoot, changes);

    removeCommands(binDir, sourceRoot, orchestrationOnly, changes);

    if (!keepCommandGuard) {
      changes.removeLink(path.join(codexRoot, "rules", "guardrails.rules"),
        target => target === path.join(repoRoot, "packages", "guardrails", "codex-guardrails.rules"));
    }
    const profiles = orchestrationOnly ? reviewerProfiles : [...otherProfiles, ...reviewerProfiles];
    const profileSource = canonicalPath(path.join(repoRoot, "codex"));
    for (const profile of profiles) {
      changes.removeLink(path.join(codexRoot, profile), target => isInside(target, profileSource));
    }
    if (!orchestrationOnly) removeView(path.join(codexRoot, viewPath), path.join(codexRoot, "skills"), sourceRoot, changes);

    return {
      ok: true, dryRun, mode: orchestrationOnly ? "orchestration-only" : "full", keepCommandGuard,
      removed, updated, preserved, changedCount: removed.length + updated.length,
    };
  };

  return dryRun ? deactivate() : withOutputLock(path.join(codexRoot, ".orchestration-activation"), deactivate);
}

if (import.meta.main ?? (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)) {
  let json = false;
  try {
    const { values } = parseArgs({
      options: {
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
        "orchestration-only": { type: "boolean" },
        "keep-command-guard": { type: "boolean" },
        "gemini-root": { type: "string" },
        "codex-root": { type: "string" },
        "bin-dir": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    json = values.json;
    if (values.help) {
      console.log("Usage: node scripts/deactivate-orchestration.mjs [--dry-run] [--json] [--orchestration-only] [--keep-command-guard] [--gemini-root PATH] [--codex-root PATH] [--bin-dir PATH]");
      console.log("By default, remove this repository's managed Antigravity and Codex installation.");
    } else {
      const report = deactivateOrchestration({
        geminiRoot: values["gemini-root"], codexRoot: values["codex-root"], binDir: values["bin-dir"],
        dryRun: values["dry-run"], orchestrationOnly: values["orchestration-only"], keepCommandGuard: values["keep-command-guard"],
      });
      if (json) console.log(JSON.stringify(report));
      else {
        for (const filename of report.updated) console.log(`${report.dryRun ? "Would update" : "Updated"} ${filename}`);
        for (const filename of report.removed) console.log(`${report.dryRun ? "Would remove" : "Removed"} ${filename}`);
        for (const filename of report.preserved) console.log(`Preserved ${filename}`);
        console.log(`${report.changedCount} ${report.dryRun ? "planned changes" : "changes"} (${report.mode}).`);
      }
    }
  } catch (error) {
    if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
