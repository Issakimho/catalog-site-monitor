import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sites } from "../config/sites.mjs";
import { assertIncidentsFollowedUp, unhealthySites } from "../scripts/health-gate.mjs";

const now = Date.parse("2026-09-23T16:00:00Z");
const report = () => ({schemaVersion:1, checkedAt:new Date(now).toISOString(), sites:sites.map(site => ({
  site:site.id, origin:site.origin, status:"healthy", codes:[],
  probes:[0,12].flatMap(forecastHours => ["drawing","bim","rendering"].map(profile => ({profile,forecastHours,cards:2,ctas:2,code:"ok"})))
}))});
const followUp = (r, actions={}) => ({checkedAt:r.checkedAt, actions:r.sites.map(site => ({site:site.site, action:actions[site.site] ?? "healthy"}))});
const failing = r => unhealthySites(r).map(site => site.site);

test("healthy sites pass and an incident with a follow-up does not repeat a failure email", () => {
  assert.deepEqual(assertIncidentsFollowedUp(report(), followUp(report()), now), []);
  for (const status of ["warning", "critical"]) for (const action of ["opened", "updated", "unchanged", "awaiting_private_monitor"]) {
    const r=report(); r.sites[2].status=status; r.sites[2].codes=["snapshot_overdue"];
    assert.deepEqual(assertIncidentsFollowedUp(r, followUp(r,{de:action}), now), ["de"]);
  }
});
test("an unhealthy site without a recorded follow-up fails the run", () => {
  const r=report(); r.sites[2].status="critical"; r.sites[0].status="warning";
  assert.throws(() => assertIncidentsFollowedUp(r, followUp(r), now), /public_catalog_incident_untracked:fr,de/);
  assert.throws(() => assertIncidentsFollowedUp(r, followUp(r,{de:"unchanged"}), now), /untracked:fr$/);
  for (const action of ["closed", "healthy", "", undefined]) {
    const f=followUp(r,{fr:"opened",de:"opened"}); f.actions[2].action=action;
    assert.throws(() => assertIncidentsFollowedUp(r, f, now), /untracked:de/);
  }
  const duplicate=followUp(r,{fr:"opened",de:"opened"}); duplicate.actions.push({site:"de",action:"opened"});
  assert.throws(() => assertIncidentsFollowedUp(r, duplicate, now), /untracked:de/);
  assert.throws(() => assertIncidentsFollowedUp(r, undefined, now), /incident_follow_up_missing/);
  assert.throws(() => assertIncidentsFollowedUp(r, {...followUp(r), checkedAt:"2026-09-22T16:00:00Z"}, now), /incident_follow_up_missing/);
});
test("zero results, missing purchase links and forecast failures cannot hide behind a healthy label", () => {
  for (const forecastHours of [0,12]) {
    for (const change of [{cards:0,ctas:0}, {ctas:1}, {code:"no_recommendations"}]) {
      const r=report();Object.assign(r.sites[2].probes.find(p=>p.forecastHours===forecastHours),change);
      assert.deepEqual(failing(r), ["de"]);
    }
  }
  const r=report();r.sites[2].codes=["snapshot_overdue"];
  assert.deepEqual(failing(r), ["de"]);
});
test("one explained stock gap is tolerated, two or an expired snapshot are not", () => {
  const gap = (r, profile) => Object.assign(r.sites[2].probes.find(p=>p.forecastHours===0&&p.profile===profile),{cards:0,ctas:0,code:"no_fit"});
  const r=report(); gap(r,"rendering");
  assert.deepEqual(failing(r), []);
  gap(r,"bim");
  assert.deepEqual(failing(r), ["de"]);
  const expired=report(); gap(expired,"rendering"); expired.sites[2].codes=["too_few_fresh_products"];
  assert.deepEqual(failing(expired), ["de"]);
});
test("missing sites and old reports cannot produce a green run", () => {
  const r=report();r.sites.pop();
  assert.throws(() => assertIncidentsFollowedUp(r, followUp(r), now), /invalid_or_old_report/);
  assert.throws(() => assertIncidentsFollowedUp(report(), followUp(report()), now+2*3_600_000), /invalid_or_old_report/);
});
test("incidents are reconciled before the workflow requires their follow-up", async () => {
  const workflow=await readFile(new URL("../.github/workflows/monitor.yml",import.meta.url),"utf8");
  assert.ok(workflow.indexOf("run: npm run notify") < workflow.indexOf("run: node scripts/health-gate.mjs"));
  assert.ok(workflow.includes("run: node scripts/health-gate.mjs"));
});
