import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { audit, blockingAdvisories, lockfileChanges, nextAction, issueBody, signature, updateTargets, MARKER } from "../scripts/dependency-guard.mjs";

const url = "https://github.com/advisories/GHSA-w3gc-668g-rf8f";
const report = { vulnerabilities: {
  "cross-spawn": { name: "cross-spawn", severity: "high", via: [{ url }, { url }] },
  eslint: { name: "eslint", severity: "critical", via: ["cross-spawn"] },
  terser: { name: "terser", severity: "moderate", via: [] } } };
const lock = (version, extra = {}) => ({ packages: { "": { name: "site" }, "node_modules/cross-spawn": {
  version, resolved: `https://registry.npmjs.org/cross-spawn/-/cross-spawn-${version}.tgz`, integrity: "sha512-x", ...extra } } });

test("only high and critical advisories block, and an outage is never a clean audit", async () => {
  assert.deepEqual(blockingAdvisories(report).map((item) => item.name), ["cross-spawn", "eslint"]);
  assert.deepEqual(blockingAdvisories(report)[0].advisories, [url]);
  for (const value of [null, {}, { error: { code: "ENOTFOUND" } }]) assert.throws(() => blockingAdvisories(value), /audit_unavailable/);
  let calls = 0;
  const flaky = () => ({ stdout: ++calls < 3 ? '{"error":{}}' : '{"vulnerabilities":{}}' });
  assert.deepEqual(await audit([], flaky, async () => {}), []);
  await assert.rejects(audit([], () => ({ stdout: "" }), async () => {}), /audit_unavailable/);
});
test("lockfile fixes stay compatible, from the registry, with an unchanged manifest", () => {
  assert.deepEqual(lockfileChanges(lock("7.1.0"), lock("7.1.2")), [{ path: "node_modules/cross-spawn", from: "7.1.0", to: "7.1.2" }]);
  assert.throws(() => lockfileChanges(lock("7.1.0"), lock("8.0.0")), /incompatible_update/);
  assert.throws(() => lockfileChanges(lock("0.7.5"), lock("0.8.0")), /incompatible_update/);
  assert.throws(() => lockfileChanges(lock("7.1.0"), lock("7.1.2", { resolved: "https://evil.test/x.tgz" })), /unsafe_lockfile_change/);
  assert.throws(() => lockfileChanges(lock("7.1.0"), lock("7.1.2", { integrity: undefined })), /unsafe_lockfile_change/);
  const manifest = lock("7.1.2"); manifest.packages[""] = { name: "site", dependencies: { x: "1" } };
  assert.throws(() => lockfileChanges(lock("7.1.0"), manifest), /manifest/);
});
test("only packages with their own advisory are updated", () => {
  assert.deepEqual(updateTargets(blockingAdvisories(report)), ["cross-spawn"]);
  assert.throws(() => updateTargets([]), /no_bounded_update/);
  assert.throws(() => updateTargets([{ name: "--force", advisories: [url] }]), /no_bounded_update/);
});
test("one issue per advisory set, closed after a clean audit", () => {
  const found = blockingAdvisories(report);
  const open = { body: `${MARKER}\n<!-- state:${signature(found, true)} -->` };
  assert.equal(nextAction(undefined, [], false), "healthy");
  assert.equal(nextAction(undefined, found, true), "open");
  assert.equal(nextAction(open, found, true), "unchanged");
  assert.equal(nextAction(open, found, false), "update");
  assert.equal(nextAction(open, found.slice(1), true), "update");
  assert.equal(nextAction(open, [], false), "close");
  const text = issueBody({ found, changes: [], reason: "no_compatible_version", repository: "Issakimho/x", workflow: "cloudflare.yml" });
  assert.match(text, /Une intervention est nécessaire/);
});
test("the guard cannot write to main, install packages or run elsewhere", async () => {
  const source = await readFile(new URL("../scripts/dependency-guard.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /refs\/heads\/main`|"npm", \["(?:ci|install)"/);
  const workflow = await readFile(new URL("../.github/workflows/dependency-guard.yml", import.meta.url), "utf8");
  assert.match(workflow, /on:\n  workflow_call:/);
  assert.doesNotMatch(workflow, /pull_request|npm (?:ci|install)|deployments: write/);
});
