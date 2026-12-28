#!/usr/bin/env node
// Drift check for the cross-repo policy that is NOT vendored by the
// standards sync: .github/dependabot.yml, the pnpm policy keys in
// pnpm-workspace.yaml, merge-queue wiring, and required status checks
// that no job reports any more.
//
// The sync workflow copies standards/*.md into consumer repos. These
// files cannot be copied: their contents differ per repo (which
// ecosystems exist, which registries are needed, which packages are
// overridden). So instead of vendoring them we check invariants, and
// report drift.
//
// Usage:  node scripts/check-policy.mjs            (all repos)
//         node scripts/check-policy.mjs n3ary/app  (one repo)
// Exit code 1 when any repo drifts, so it can gate a workflow.
//
// Reads through the `gh` CLI, so it needs `gh auth` locally and
// GH_TOKEN in Actions. The checks themselves live in
// policy-checks.mjs and are unit tested in test/policy-checks.test.mjs.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  checkDependabotContent,
  checkMergeQueueWiringContent,
  checkPnpmPolicyContent,
  checkRequiredContexts,
} from "./policy-checks.mjs";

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

function requiredContexts(repo) {
  const out = gh(`repos/${repo}/branches/main/protection`);
  if (!out) return [];
  try {
    const parsed = JSON.parse(out);
    return parsed?.required_status_checks?.contexts ?? [];
  } catch {
    return [];
  }
}

let drifted = 0;

for (const repo of repos) {
  const packageJsonRaw = getFile(repo, "package.json");
  const hasPackageJson = packageJsonRaw !== null;
  const workflows = listDir(repo, ".github/workflows");
  const hasWorkflows =
    Array.isArray(workflows) &&
    workflows.some((n) => n.endsWith(".yml") || n.endsWith(".yaml"));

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

  const prCheckYml = getFile(repo, ".github/workflows/pr-check.yml");

  const problems = [
    ...checkDependabotContent(getFile(repo, ".github/dependabot.yml"), {
      hasPackageJson,
      hasWorkflows,
      needsN3aryRegistry,
    }),
    ...checkPnpmPolicyContent(getFile(repo, "pnpm-workspace.yaml"), {
      hasPackageJson,
      needsN3aryRegistry,
    }),
    ...(hasActiveMergeQueue(repo)
      ? checkMergeQueueWiringContent(prCheckYml)
      : []),
    ...checkRequiredContexts(requiredContexts(repo), prCheckYml),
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
