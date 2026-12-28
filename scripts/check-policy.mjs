#!/usr/bin/env node
// Drift check for the cross-repo policy that is NOT vendored by the
// standards sync: .github/dependabot.yml and the pnpm policy keys in
// pnpm-workspace.yaml.
//
// The sync workflow copies standards/*.md into consumer repos. These
// two files cannot be copied: their contents differ per repo (which
// ecosystems exist, which registries are needed, which packages are
// overridden). So instead of vendoring them we check invariants, and
// report drift.
//
// Usage:  node scripts/check-policy.mjs            (all repos)
//         node scripts/check-policy.mjs n3ary/app  (one repo)
// Exit code 1 when any repo drifts, so it can gate a workflow.
//
// Reads through the `gh` CLI, so it needs `gh auth` locally and
// GH_TOKEN in Actions.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const repoList = JSON.parse(
  readFileSync(new URL("./policy-repos.json", import.meta.url), "utf8"),
).repos;

const argv = process.argv.slice(2);
const repos = argv.length > 0 ? argv : repoList;

function gh(path) {
  try {
    return execFileSync("gh", ["api", path], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function getFile(repo, path) {
  const out = gh(`repos/${repo}/contents/${path}`);
  if (!out) return null;
  try {
    const parsed = JSON.parse(out);
    if (parsed.type !== "file" || typeof parsed.content !== "string") return null;
    return Buffer.from(parsed.content, "base64").toString("utf8");
  } catch {
    return null;
  }
}

function listDir(repo, path) {
  const out = gh(`repos/${repo}/contents/${path}`);
  if (!out) return null;
  try {
    const parsed = JSON.parse(out);
    if (!Array.isArray(parsed)) return null;
    return parsed.map((e) => e.name);
  } catch {
    return null;
  }
}

// Drop comments so a commented-out key never satisfies (or trips) a check.
function stripComments(text) {
  return text
    .split("\n")
    .map((line) => {
      const hash = line.indexOf("#");
      if (hash === -1) return line;
      if (line.slice(0, hash).trim() === "") return "";
      return line.slice(0, hash);
    })
    .join("\n");
}

// Split an updates: block into one chunk per "- package-ecosystem:" entry.
function updateEntries(dependabotYml) {
  const text = stripComments(dependabotYml);
  const lines = text.split("\n");
  const entries = [];
  let current = null;
  for (const line of lines) {
    const match = line.match(/^\s*-\s*package-ecosystem:\s*(\S+)\s*$/);
    if (match) {
      current = { ecosystem: match[1].replace(/['"]/g, ""), lines: [] };
      entries.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return entries;
}

function checkDependabot(repo, { hasPackageJson, hasWorkflows, needsN3aryRegistry }) {
  const problems = [];
  const raw = getFile(repo, ".github/dependabot.yml");

  if (!hasPackageJson && !hasWorkflows) return problems;

  if (raw === null) {
    problems.push(
      `.github/dependabot.yml is missing (repo has ${[
        hasPackageJson ? "package.json" : null,
        hasWorkflows ? "workflows" : null,
      ].filter(Boolean).join(" and ")})`,
    );
    return problems;
  }

  const entries = updateEntries(raw);
  const ecosystems = entries.map((e) => e.ecosystem);

  if (hasPackageJson && !ecosystems.includes("npm")) {
    problems.push("dependabot.yml has no npm update entry, but the repo has a package.json");
  }
  if (hasWorkflows && !ecosystems.includes("github-actions")) {
    problems.push("dependabot.yml has no github-actions update entry, but the repo has workflows");
  }
  if (!hasPackageJson && ecosystems.includes("npm")) {
    problems.push("dependabot.yml has an npm update entry, but the repo has no package.json");
  }

  for (const entry of entries) {
    const body = entry.lines.join("\n");
    if (!/^\s*groups:/m.test(body)) {
      problems.push(`${entry.ecosystem} update entry has no groups: block`);
      continue;
    }
    if (!/^\s*-\s*minor\s*$/m.test(body) || !/^\s*-\s*patch\s*$/m.test(body)) {
      problems.push(`${entry.ecosystem} group does not cover both minor and patch update-types`);
    }
  }

  if (needsN3aryRegistry) {
    const text = stripComments(raw);
    const npmEntry = entries.find((e) => e.ecosystem === "npm");
    const npmBody = npmEntry ? npmEntry.lines.join("\n") : "";
    if (!/^\s*registries:/m.test(npmBody) || !/github-npm/.test(npmBody)) {
      problems.push("npm entry does not use the github-npm registry, but the repo depends on @n3ary/*");
    }
    if (!/github-npm:/.test(text)) {
      problems.push("dependabot.yml does not define the github-npm registry");
    }
  }

  return problems;
}

// A repo with an active merge-queue ruleset needs its required checks to
// trigger on merge_group. If they do not, the queue builds an entry that
// waits for a status check nobody reports, and it eventually times out -
// which looks like "the queue is broken" rather than "this workflow is
// missing a trigger".
function hasActiveMergeQueue(repo) {
  const out = gh(`repos/${repo}/rulesets`);
  if (!out) return false;
  try {
    const rulesets = JSON.parse(out);
    if (!Array.isArray(rulesets)) return false;
    return rulesets.some(
      (rs) =>
        rs.enforcement === "active" &&
        Array.isArray(rs.rules) &&
        rs.rules.some((rule) => rule.type === "merge_queue"),
    );
  } catch {
    return false;
  }
}

function checkMergeQueueWiring(repo) {
  const problems = [];
  if (!hasActiveMergeQueue(repo)) return problems;

  const raw = getFile(repo, ".github/workflows/pr-check.yml");
  if (raw === null) {
    problems.push("repo has an active merge queue but no .github/workflows/pr-check.yml");
    return problems;
  }
  const text = stripComments(raw);
  if (!/^\s*merge_group:/m.test(text)) {
    problems.push("repo has an active merge queue but pr-check.yml does not trigger on merge_group");
  }
  return problems;
}

function checkPnpmPolicy(repo, { hasPackageJson, needsN3aryRegistry }) {
  const problems = [];
  if (!hasPackageJson) return problems;

  const raw = getFile(repo, "pnpm-workspace.yaml");
  if (raw === null) return problems; // npm-only repos are out of scope

  const text = stripComments(raw);
  // Only required for repos that consume @n3ary/* packages: those
  // tarballs get re-signed on publish, so pnpm's live re-verification
  // disagrees with the lockfile for a while after every publish. Repos
  // that only pull from npmjs do not have that failure mode, and
  // turning the check off there would weaken supply-chain protection
  // for no benefit.
  if (needsN3aryRegistry && !/^trustPolicy:\s*off\s*$/m.test(text)) {
    problems.push("pnpm-workspace.yaml does not set trustPolicy: off (required because the repo depends on @n3ary/*)");
  }
  if (!/^allowBuilds:/m.test(text)) {
    problems.push("pnpm-workspace.yaml has no allowBuilds: block");
  }
  return problems;
}

let drifted = 0;

for (const repo of repos) {
  const packageJsonRaw = getFile(repo, "package.json");
  const hasPackageJson = packageJsonRaw !== null;
  const workflows = listDir(repo, ".github/workflows");
  const hasWorkflows = Array.isArray(workflows) && workflows.some((n) => n.endsWith(".yml") || n.endsWith(".yaml"));

  let needsN3aryRegistry = false;
  if (packageJsonRaw) {
    try {
      const pkg = JSON.parse(packageJsonRaw);
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      needsN3aryRegistry = Object.keys(deps).some((d) => d.startsWith("@n3ary/"));
    } catch {
      needsN3aryRegistry = false;
    }
  }

  const problems = [
    ...checkDependabot(repo, { hasPackageJson, hasWorkflows, needsN3aryRegistry }),
    ...checkPnpmPolicy(repo, { hasPackageJson, needsN3aryRegistry }),
    ...checkMergeQueueWiring(repo),
  ];

  if (problems.length === 0) {
    console.log(`ok      ${repo}`);
  } else {
    drifted += 1;
    console.log(`DRIFT   ${repo}`);
    for (const p of problems) console.log(`          - ${p}`);
  }
}

console.log("");
console.log(drifted === 0 ? "no drift" : `${drifted} repo(s) drifted`);
process.exit(drifted === 0 ? 0 : 1);
