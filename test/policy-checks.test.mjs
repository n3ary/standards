// Unit tests for the policy checks.
//
// The checker is a gate: a false negative means drift ships unnoticed,
// a false positive means someone learns to ignore it. Both are worth
// pinning. Run with `node --test test/`.

import test from "node:test";
import assert from "node:assert/strict";
import {
  checkDependabotContent,
  checkMergeQueueWiringContent,
  checkPnpmPolicyContent,
  checkRequiredContexts,
  parseJobs,
  stripComments,
} from "../scripts/policy-checks.mjs";

const GROUPED = `version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      npm-minor-patch:
        patterns:
          - '*'
        update-types:
          - minor
          - patch
    registries:
      - github-npm

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      github-actions:
        patterns:
          - '*'
        update-types:
          - minor
          - patch
`;

const WITH_REGISTRY = `version: 2
registries:
  github-npm:
    type: npm-registry
    url: https://npm.pkg.github.com
    token: \$\{{secrets.NPM_TOKEN\}}
    scope: "@n3ary"

updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      npm-minor-patch:
        patterns:
          - '*'
        update-types:
          - minor
          - patch
    registries:
      - github-npm

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      github-actions:
        patterns:
          - '*'
        update-types:
          - minor
          - patch
`;

const BOTH = { hasPackageJson: true, hasWorkflows: true, needsN3aryRegistry: false };

test("stripComments drops full-line and trailing comments", () => {
  const out = stripComments("a: 1 # trailing\n# whole line\nb: 2");
  assert.equal(out.includes("# trailing"), false);
  assert.equal(out.includes("# whole line"), false);
  assert.equal(out.includes("b: 2"), true);
});

test("a fully grouped dependabot.yml passes", () => {
  assert.deepEqual(checkDependabotContent(GROUPED, BOTH), []);
});

test("a missing dependabot.yml is reported", () => {
  const problems = checkDependabotContent(null, BOTH);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /dependabot\.yml is missing/);
});

test("an update entry without groups is reported", () => {
  const ungrouped = GROUPED.replace(/\s*groups:\n(\s+\S+:\n(\s+.*\n)+)+/g, "");
  const problems = checkDependabotContent(ungrouped, BOTH);
  assert.ok(problems.some((p) => /no groups: block/.test(p)));
});

test("a group that skips patch updates is reported", () => {
  const noPatch = GROUPED.replace("          - patch\n", "");
  const problems = checkDependabotContent(noPatch, BOTH);
  assert.ok(problems.some((p) => /minor and patch/.test(p)));
});

test("a commented-out groups block does not count", () => {
  const commented = GROUPED.replace("    groups:", "    # groups:");
  const problems = checkDependabotContent(commented, BOTH);
  assert.ok(problems.some((p) => /no groups: block/.test(p)));
});

test("ecosystem entries must match what the repo actually has", () => {
  const npmOnly = GROUPED.replace(/  - package-ecosystem: github-actions[\s\S]*$/, "");
  const missing = checkDependabotContent(npmOnly, BOTH);
  assert.ok(missing.some((p) => /no github-actions update entry/.test(p)));

  const extra = checkDependabotContent(GROUPED, { ...BOTH, hasPackageJson: false });
  assert.ok(extra.some((p) => /no package\.json/.test(p)));
});

test("a repo depending on @n3ary/* must use the github-npm registry", () => {
  const problems = checkDependabotContent(GROUPED, {
    ...BOTH,
    needsN3aryRegistry: true,
  });
  assert.ok(problems.some((p) => /github-npm/.test(p)));
  assert.deepEqual(
    checkDependabotContent(WITH_REGISTRY, { ...BOTH, needsN3aryRegistry: true }),
    [],
  );
});

test("trustPolicy is only required for repos that consume @n3ary/*", () => {
  const noTrust = "packages:\n  - .\nallowBuilds:\n  esbuild: true\n";
  assert.deepEqual(checkPnpmPolicyContent(noTrust, { hasPackageJson: true, needsN3aryRegistry: false }), []);
  const problems = checkPnpmPolicyContent(noTrust, {
    hasPackageJson: true,
    needsN3aryRegistry: true,
  });
  assert.ok(problems.some((p) => /trustPolicy: off/.test(p)));
});

test("a pnpm-workspace.yaml without allowBuilds is reported", () => {
  const problems = checkPnpmPolicyContent("packages:\n  - .\n", {
    hasPackageJson: true,
    needsN3aryRegistry: false,
  });
  assert.ok(problems.some((p) => /allowBuilds/.test(p)));
});

test("merge queue wiring requires a merge_group trigger", () => {
  const wired = "on:\n  pull_request:\n    branches: [main]\n  merge_group:\n    branches: [main]\n";
  const unwired = "on:\n  pull_request:\n    branches: [main]\n";
  assert.deepEqual(checkMergeQueueWiringContent(wired), []);
  assert.ok(checkMergeQueueWiringContent(unwired).some((p) => /merge_group/.test(p)));
  assert.ok(checkMergeQueueWiringContent(null).some((p) => /no .github\/workflows\/pr-check\.yml/.test(p)));
});

const PR_CHECK = `name: '[check] PR validation (on PR)'
on:
  pull_request:
    branches: [main]
  merge_group:
    branches: [main]

jobs:
  pr-check:
    uses: n3ary/actions/.github/workflows/pr-check.yml@v24

  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
`;

test("parseJobs reads ids, names, uses and drift flag", () => {
  const jobs = parseJobs(PR_CHECK);
  assert.equal(jobs["pr-check"].uses, "n3ary/actions/.github/workflows/pr-check.yml@v24");
  assert.equal(jobs["validate"].name, null);
});

test("required contexts that real jobs report pass", () => {
  const contexts = [
    "validate",
    "pr-check / ASCII-only check",
    "pr-check / Standards drift check",
  ];
  assert.deepEqual(checkRequiredContexts(contexts, PR_CHECK), []);
});

test("a required context no job reports is flagged", () => {
  const problems = checkRequiredContexts(["validate", "lint"], PR_CHECK);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /"lint" is not reported/);
});

test("a required shared-check context must name a real wrapper job", () => {
  const problems = checkRequiredContexts(["pr-check / Nope"], PR_CHECK);
  assert.ok(problems.some((p) => /does not report/.test(p)));
});

test("requiring the drift check in a repo that disabled it is flagged", () => {
  const disabled = PR_CHECK.replace("uses: n3ary/actions/.github/workflows/pr-check.yml@v24", "uses: n3ary/actions/.github/workflows/pr-check.yml@v24\n    with:\n      enable-drift-check: false");
  const problems = checkRequiredContexts(["pr-check / Standards drift check"], disabled);
  assert.ok(problems.some((p) => /never be reported/.test(p)));
});

test("no required contexts means nothing to check", () => {
  assert.deepEqual(checkRequiredContexts([], PR_CHECK), []);
});
