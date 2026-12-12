import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { validateReport } from "./notify.mjs";
import { toleratedGaps } from "./check.mjs";

// A site incident is already followed up by one assigned GitHub issue, or by the
// bounded French repair. A failed run would repeat the same email at every check.
// The run fails only when the monitor itself cannot vouch for its follow-up.
const FOLLOWED_UP = new Set(["opened", "updated", "unchanged", "awaiting_private_monitor"]);

export function unhealthySites(report) {
  return report.sites.filter(site => {
    const gaps = toleratedGaps(site.probes, site.codes);
    return site.status !== "healthy" || site.codes.length > 0
      || site.probes.some(probe => !gaps.includes(probe)
        && (probe.code !== "ok" || probe.cards < 1 || probe.ctas < probe.cards));
  });
}

export function assertIncidentsFollowedUp(report, incidents, now = Date.now()) {
  validateReport(report, now);
  if (incidents?.checkedAt !== report.checkedAt || !Array.isArray(incidents.actions)) throw new Error("incident_follow_up_missing");
  const failing = unhealthySites(report).map(site => site.site);
  const untracked = failing.filter(id => {
    const entries = incidents.actions.filter(entry => entry.site === id);
    return entries.length !== 1 || !FOLLOWED_UP.has(entries[0].action);
  });
  if (untracked.length) throw new Error(`public_catalog_incident_untracked:${untracked.join(",")}`);
  return failing;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = JSON.parse(await readFile("reports/latest.json", "utf8"));
  const failing = assertIncidentsFollowedUp(report, JSON.parse(await readFile("reports/incidents.json", "utf8")));
  if (failing.length) console.log(`::warning title=Public catalog incident::Followed up in the open issues or by the French repair: ${failing.join(", ")}`);
  else console.log("All public catalogs and current/+12h recommendation journeys are healthy.");
}
