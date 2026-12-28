// Pure policy checks. No I/O, no `gh`, no process state - everything
// here takes file contents and returns a list of human-readable
// problems, so it can be unit tested.
//
// scripts/check-policy.mjs does the fetching and the reporting.

export const SHARED_WRAPPER_JOB_NAMES = [
  "ASCII-only check",
  "Standards drift check",
];

// Drop comments so a commented-out key never satisfies (or trips) a check.
export function stripComments(text) {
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
export function updateEntries(dependabotYml) {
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

export function checkDependabotContent(raw, { hasPackageJson, hasWorkflows, needsN3aryRegistry }) {
  const problems = [];
  if (!hasPackageJson && !hasWorkflows) return problems;

  if (raw === null) {
    problems.push(
      `.github/dependabot.yml is missing (repo has ${
        [hasPackageJson ? "package.json" : null, hasWorkflows ? "workflows" : null]
          .filter(Boolean)
          .join(" and ")
      })`,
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

export function checkPnpmPolicyContent(raw, { hasPackageJson, needsN3aryRegistry }) {
  const problems = [];
  if (!hasPackageJson) return problems;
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

// A repo with an active merge-queue ruleset needs its required checks to
// trigger on merge_group. If they do not, the queue builds an entry that
// waits for a status check nobody reports, and it eventually times out.
export function checkMergeQueueWiringContent(prCheckYml) {
  const problems = [];
  if (prCheckYml === null) {
    problems.push("repo has an active merge queue but no .github/workflows/pr-check.yml");
    return problems;
  }
  const text = stripComments(prCheckYml);
  if (!/^\s*merge_group:/m.test(text)) {
    problems.push("repo has an active merge queue but pr-check.yml does not trigger on merge_group");
  }
  return problems;
}

// Job ids, display names, and whether they call the shared wrapper.
export function parseJobs(prCheckYml) {
  const text = stripComments(prCheckYml);
  const lines = text.split("\n");
  const jobs = {};
  let inJobs = false;
  let current = null;
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^\S/.test(line)) {
      inJobs = false;
      current = null;
      continue;
    }
    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      current = { id: jobMatch[1], name: null, uses: null, driftEnabled: null };
      jobs[current.id] = current;
      continue;
    }
    if (!current) continue;
    const nameMatch = line.match(/^ {4}name:\s*(.+?)\s*$/);
    if (nameMatch) current.name = nameMatch[1].replace(/^['"]|['"]$/g, "");
    const usesMatch = line.match(/^ {4}uses:\s*(\S+)\s*$/);
    if (usesMatch) current.uses = usesMatch[1];
    const driftMatch = line.match(/^ {6}enable-drift-check:\s*(.+?)\s*$/);
    if (driftMatch) current.driftEnabled = driftMatch[1].replace(/^['"]|['"]$/g, "");
  }
  return jobs;
}

// A required status check that no job reports blocks every merge, and in
// a merge queue it stalls the entry until it times out. That is usually
// caused by a renamed job, or by requiring the drift check in a repo that
// disabled it.
export function checkRequiredContexts(contexts, prCheckYml) {
  const problems = [];
  if (!Array.isArray(contexts) || contexts.length === 0) return problems;
  if (prCheckYml === null) {
    problems.push(
      `branch protection requires ${contexts.length} check(s) but there is no .github/workflows/pr-check.yml`,
    );
    return problems;
  }

  const jobs = parseJobs(prCheckYml);
  for (const context of contexts) {
    if (context.includes(" / ")) {
      const [callerId, innerName] = context.split(" / ");
      const job = jobs[callerId];
      if (!job) {
        problems.push(`required check "${context}" has no matching job "${callerId}" in pr-check.yml`);
        continue;
      }
      if (!job.uses || !job.uses.includes("n3ary/actions/.github/workflows/pr-check.yml")) {
        problems.push(`required check "${context}" points at job "${callerId}", which does not call the shared PR check`);
        continue;
      }
      if (!SHARED_WRAPPER_JOB_NAMES.includes(innerName)) {
        problems.push(`required check "${context}" names "${innerName}", which the shared PR check does not report`);
        continue;
      }
      if (innerName === "Standards drift check" && job.driftEnabled === "false") {
        problems.push(`required check "${context}" is disabled in pr-check.yml (enable-drift-check: false), so it will never be reported`);
      }
      continue;
    }
    const match = Object.values(jobs).find((job) => (job.name ?? job.id) === context);
    if (!match) {
      problems.push(`required check "${context}" is not reported by any job in pr-check.yml`);
    }
  }
  return problems;
}
