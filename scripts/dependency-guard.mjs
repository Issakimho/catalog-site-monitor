// Shared by the private sites' "Dependency security" workflows. It reads the
// lockfile, prepares a compatible fix on a separate branch and keeps one issue
// per advisory set. It never installs packages, writes to main or deploys.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const BRANCH = "automation/dependency-security";
export const MARKER = "<!-- dependency-guard-v1 -->";
export const TITLE = "Dépendances : correction de sécurité à valider";
const BLOCKING = new Set(["high", "critical"]);

export function blockingAdvisories(report) {
  // A registry outage must never read as a clean audit.
  if (!report || typeof report.vulnerabilities !== "object" || !report.vulnerabilities) throw new Error("audit_unavailable");
  return Object.values(report.vulnerabilities).filter((item) => BLOCKING.has(item.severity)).map((item) => ({
    name: item.name, severity: item.severity,
    advisories: [...new Set((item.via ?? []).map((via) => via?.url).filter((url) => /^https:\/\/github\.com\/advisories\/GHSA-[a-z0-9-]+$/.test(url ?? "")))].sort()
  })).sort((a, b) => a.name.localeCompare(b.name));
}

const major = (version) => /^(\d+)\.(\d+)\./.exec(version ?? "")?.slice(1).map(Number);

// Only forward updates within the same compatible series, from the public registry.
export function lockfileChanges(before, after) {
  const a = before.packages ?? {}, b = after.packages ?? {};
  if (JSON.stringify(a[""]) !== JSON.stringify(b[""])) throw new Error("unsafe_lockfile_change:manifest");
  const changes = [];
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const from = a[path]?.version, to = b[path]?.version;
    if (!path || from === to || !to) continue;
    const entry = b[path];
    if (!/^https:\/\/registry\.npmjs\.org\//.test(entry.resolved ?? "") || !/^sha512-/.test(entry.integrity ?? "")) throw new Error(`unsafe_lockfile_change:${path}`);
    if (from) {
      const [x, y] = [major(from), major(to)];
      if (!x || !y || x[0] !== y[0] || (x[0] === 0 && x[1] !== y[1])) throw new Error(`incompatible_update:${path}`);
    }
    changes.push({ path, from: from ?? null, to });
  }
  return changes;
}

export const signature = (found, fixed) => createHash("sha256").update(JSON.stringify({ found, fixed })).digest("hex").slice(0, 16);

export function issueBody({ found, changes, reason, repository, workflow }) {
  const rows = found.map((item) => `- \`${item.name}\` (${item.severity}) ${item.advisories.join(" ")}`).join("\n");
  const fixed = changes.length > 0;
  return `${MARKER}\n<!-- state:${signature(found, fixed)} -->\n\n${rows}\n\n`
    + (fixed ? `Une correction compatible est prête sur la branche [\`${BRANCH}\`](https://github.com/${repository}/compare/main...${BRANCH}?expand=1). `
      + `Seul \`package-lock.json\` change. Le workflow \`${workflow}\` la valide ; vérifier son résultat avant de fusionner.\n\n`
      + changes.map((item) => `- \`${item.path.replace(/^.*node_modules\//, "")}\` ${item.from ?? "nouveau"} → ${item.to}`).join("\n")
      : `Aucune correction compatible automatique (${reason}). Une intervention est nécessaire.`)
    + "\n\nCet incident se ferme seul quand l’audit de `main` redevient sain.\n";
}

export function nextAction(open, found, fixed) {
  if (!found.length) return open ? "close" : "healthy";
  if (!open) return "open";
  return open.body?.includes(`<!-- state:${signature(found, fixed)} -->`) ? "unchanged" : "update";
}

const run = (program, args) => execFileSync(program, args, { encoding: "utf8", maxBuffer: 64_000_000 });

export async function audit(args, execute = spawnSync, wait = (ms) => new Promise((done) => setTimeout(done, ms))) {
  for (let attempt = 0; ; attempt++) {
    try { return blockingAdvisories(JSON.parse(execute("npm", ["audit", "--json", "--package-lock-only", ...args], { encoding: "utf8", maxBuffer: 64_000_000 }).stdout)); }
    catch { if (attempt === 2) throw new Error("audit_unavailable"); await wait(10_000 * (attempt + 1)); }
  }
}

// Packages with their own advisory. Others are only listed because they depend on them.
export function updateTargets(found) {
  const names = found.filter((item) => item.advisories.length).map((item) => item.name);
  if (!names.length || names.length > 10 || names.some((name) => !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name))) throw new Error("no_bounded_update");
  return names;
}

export async function prepareFix(args, found) {
  const before = JSON.parse(await readFile("package-lock.json", "utf8"));
  try {
    // A targeted update keeps unrelated packages unchanged; the second audit decides.
    spawnSync("npm", ["update", ...updateTargets(found), "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { encoding: "utf8" });
    const changes = lockfileChanges(before, JSON.parse(await readFile("package-lock.json", "utf8")));
    const files = run("git", ["diff", "--name-only"]).split("\n").filter(Boolean);
    if (files.some((file) => file !== "package-lock.json")) throw new Error("unexpected_changed_files");
    if (!changes.length) throw new Error("no_compatible_version");
    if ((await audit(args)).length) throw new Error("advisories_remain");
    return { changes, reason: null };
  } catch (error) {
    run("git", ["checkout", "--", "package.json", "package-lock.json"]);
    return { changes: [], reason: /^[a-z_]+/.exec(error.message)?.[0] ?? "unknown" };
  }
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY, workflow = process.env.VALIDATION_WORKFLOW;
  const args = process.env.AUDIT_OMIT_DEV === "true" ? ["--omit=dev"] : [];
  const dryRun = process.argv.includes("--dry-run");
  if (!dryRun && (!/^Issakimho\/[A-Za-z0-9_.-]+$/.test(repository ?? "") || !/^[a-z-]+\.yml$/.test(workflow ?? "") || process.env.GITHUB_REF !== "refs/heads/main")) throw new Error("untrusted_execution_context");
  const found = await audit(args);
  const fix = found.length ? await prepareFix(args, found) : { changes: [], reason: null };
  const body = issueBody({ found, ...fix, repository, workflow });
  if (dryRun) { console.log(JSON.stringify({ found, ...fix }, null, 2)); return; }
  const api = (path, method = "GET", payload) => {
    const out = execFileSync("gh", ["api", `repos/${repository}/${path}`, "--method", method, ...(payload ? ["--input", "-"] : [])],
      { encoding: "utf8", input: payload ? JSON.stringify(payload) : undefined });
    return out.trim() ? JSON.parse(out) : null;
  };
  const open = api("issues?state=open&per_page=100").find((issue) => !issue.pull_request
    && issue.user?.login === "github-actions[bot]" && issue.body?.includes(MARKER));
  const action = nextAction(open, found, fix.changes.length > 0);
  if (["open", "update"].includes(action)) {
    if (fix.changes.length) {
      run("git", ["switch", "-C", BRANCH]);
      run("git", ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit", "-m", "fix(security): update vulnerable dependencies", "--", "package-lock.json"]);
      run("git", ["push", "--force", "origin", `HEAD:refs/heads/${BRANCH}`]);
      run("gh", ["workflow", "run", workflow, "--repo", repository, "--ref", BRANCH]);
    }
    if (action === "open") api("issues", "POST", { title: TITLE, body, assignees: ["Issakimho"] });
    else {
      api(`issues/${open.number}`, "PATCH", { body });
      api(`issues/${open.number}/comments`, "POST", { body: "La liste des vulnérabilités ou sa correction a changé. Voir la description à jour." });
    }
  } else if (action === "close") api(`issues/${open.number}`, "PATCH", { state: "closed", state_reason: "completed" });
  console.log(JSON.stringify({ action, found: found.map((item) => item.name), changes: fix.changes, reason: fix.reason }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
