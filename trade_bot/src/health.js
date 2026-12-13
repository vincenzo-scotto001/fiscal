// Health check: the Worker watches GitHub, and the #analysis workflow watches the Worker.
//
// Every hour, on its own cron trigger (so it has its own request budget), the Worker checks that:
//  - each bot workflow (ticker, fiscal, feeds, analysis) has run successfully lately,
//  - none of them has failed several times in a row,
//  - the GitHub token (GH_DISPATCH_TOKEN) works and isn't about to expire,
//  - the Worker's own cron jobs (/alert checks, the Friday scorecard) aren't throwing errors.
// It DMs the owner only when something's wrong: once when a problem starts, a reminder a day while it
// lasts, and once when it's fixed. Problems found between 10 PM and 8 AM ET wait until morning, and a
// problem that clears up overnight is never sent.
//
// Each run also writes a heartbeat (KV `health`.beat). analysis_bot.py checks it every 30 minutes, so
// if the Worker itself stops, the owner still hears about it.
// `/health` (owner only) runs the same checks and shows the result privately.

import { discord, timedFetch, log, etClock } from "./shared.js";

export const HEALTH_CRON = "7 * * * *"; // hourly, at :07 UTC
const STATE = "health";                 // KV: { beat, open: { key: { name, since, sent } }, dm }
const ERRORS = "health:errors";         // KV: { alerts|scorecard: { at, error } }, written only on failure
const WATCH = [
  {
    file: "ticker.yml", name: "Fiscal ticker", hours: 2,
    fix: "Posts will be late or missing until it's restarted: Actions → Fiscal ticker → Run workflow (leave \"wait\" unticked).",
  },
  { file: "fiscal.yml", name: "Earnings and macro posts", hours: 3 },
  { file: "feeds.yml", name: "Media feeds", hours: 3 },
  { file: "analysis.yml", name: "#analysis posts", hours: 3 },
];
const JOBS = { alerts: "/alert checks", scorecard: "Friday scorecard" };
const FAILS_IN_A_ROW = 3;
const TOKEN_WARN_DAYS = 14;
const ERROR_WINDOW_H = 2;
const REMIND_H = 24;
const QUIET_FROM = 22 * 60; // 10 PM ET
const QUIET_TO = 8 * 60;    // 8 AM ET
const H = 3600e3;
const TOKEN_FIX = "Make a new fine-grained token with the same settings (Actions: read and write on this repo), "
  + "replace the GH_DISPATCH_TOKEN secret, then run Actions → Deploy trade bot.";

// Hourly, from the Worker's cron trigger.
export async function runHealth(env, now = new Date()) {
  const state = await loadState(env);
  const report = await check(env, now);
  state.beat = now.toISOString();
  const minutes = etClock(now).minutes;
  if (minutes >= QUIET_TO && minutes < QUIET_FROM) {
    const open = { ...(state.open || {}) };
    const lines = [];
    for (const p of report.problems) {
      const o = open[p.key];
      if (!o) {
        lines.push(`⚠️ ${p.text}`);
        open[p.key] = { name: p.name, since: now.toISOString(), sent: now.toISOString() };
      } else if (now.getTime() - Date.parse(o.sent) >= REMIND_H * H) {
        lines.push(`⚠️ Still: ${p.text}`);
        open[p.key] = { ...o, sent: now.toISOString() };
      }
    }
    for (const [key, o] of Object.entries(open)) {
      const unknown = report.unknown.some((file) => key.endsWith(`:${file}`)) || (report.unknown.length && key === "token-expiry");
      if (!unknown && !report.problems.some((p) => p.key === key)) {
        lines.push(`✅ Back to normal: ${o.name}`);
        delete open[key];
      }
    }
    if (lines.length) {
      try {
        await dmOwner(env, state, ["**Fiscal health check**", ...lines].join("\n"));
        state.open = open; // only remembered as sent once the DM went through
      } catch (err) {
        delete state.dm;
        log("health dm failed", { error: String(err.message || err) });
      }
    }
  }
  await env.TRADES.put(STATE, JSON.stringify(state));
  log("health check", { problems: report.problems.map((p) => p.key), unknown: report.unknown });
  return report;
}

// /health (owner only): the same checks, shown privately.
export async function healthCommand(env) {
  const now = new Date();
  const [report, state] = await Promise.all([check(env, now), loadState(env)]);
  const last = state.beat ? `the last one ran ${ago(now - Date.parse(state.beat))}` : "it hasn't run yet";
  return [
    `**Fiscal health check** · ${etTime(now)}`,
    ...report.lines,
    "",
    `-# An hourly check DMs you only when something's wrong (${last}). Problems found 10 PM-8 AM ET wait until morning.`,
  ].join("\n").slice(0, 2000);
}

// Called by the cron handlers when a job throws, so the hourly check can report it.
export async function recordError(env, job, err, now = new Date()) {
  try {
    const errors = JSON.parse((await env.TRADES.get(ERRORS)) || "{}");
    errors[job] = { at: now.toISOString(), error: String(err?.message || err).slice(0, 200) };
    await env.TRADES.put(ERRORS, JSON.stringify(errors));
  } catch (e) {
    log("health record failed", { job, error: String(e.message || e) });
  }
}

// ------------------------------------------------------------------ the checks

async function check(env, now) {
  const problems = [];
  const lines = [];
  const unknown = [];
  const add = (p) => {
    problems.push(p);
    lines.push(`⚠️ ${p.text}`);
  };

  if (!env.GH_DISPATCH_TOKEN || !env.GITHUB_REPO) {
    unknown.push(...WATCH.map((w) => w.file));
    lines.push("➖ GitHub workflows: not checked (needs the GH_DISPATCH_TOKEN secret)");
  } else {
    const results = await Promise.all(WATCH.map(async (w) => {
      try {
        return { w, ...(await workflowRuns(env, w.file)) };
      } catch (err) {
        return { w, error: String(err.message || err) };
      }
    }));
    const rejected = results.find((r) => r.rejected);
    if (rejected) {
      unknown.push(...WATCH.map((w) => w.file));
      add({
        key: "github-auth", name: "GitHub token",
        text: `GitHub rejected the bot's token (HTTP ${rejected.rejected}), so /analysis can't start and the workflows `
          + `can't be checked. ${TOKEN_FIX}`,
      });
    } else {
      const assessed = results.map((r) => (r.error ? r : { ...r, a: assess(r.w, r.runs, now) }));
      const tickerDown = assessed.find((r) => r.w.file === "ticker.yml")?.a?.stale;
      for (const r of assessed) {
        const { w, a } = r;
        const link = `<https://github.com/${env.GITHUB_REPO}/actions/workflows/${w.file}>`;
        if (r.error) {
          unknown.push(w.file);
          lines.push(`➖ ${w.name}: couldn't check (${r.error})`);
        } else if (a.failing) {
          add({
            key: `failing:${w.file}`, name: w.name,
            text: `${w.name}: the last ${a.failCount} runs failed. Latest: <${a.failing.html_url}>`,
          });
        } else if (a.stale && w.file !== "ticker.yml" && tickerDown) {
          lines.push(`⚠️ ${w.name}: ${since(a, now)} (the ticker is down)`); // reported once, as the ticker
        } else if (a.stale) {
          add({ key: `stale:${w.file}`, name: w.name, text: `${w.name}: ${since(a, now)}. ${w.fix || ""} ${link}`.replace("  ", " ") });
        } else {
          lines.push(`✅ ${w.name}: last ran ${ago(now - a.lastOkAt)}`);
        }
      }
      const expires = results.map((r) => r.expires).find(Boolean);
      if (expires) {
        const days = Math.floor((expires - now) / (24 * H));
        if (days < TOKEN_WARN_DAYS) {
          add({
            key: "token-expiry", name: "GitHub token",
            text: `The GitHub token (GH_DISPATCH_TOKEN) expires ${etDate(expires)} (${days <= 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`}). `
              + `/analysis and this health check stop working then. ${TOKEN_FIX}`,
          });
        } else {
          lines.push(`✅ GitHub token: expires ${etDate(expires)}`);
        }
      } else if (results.some((r) => r.runs)) {
        lines.push("✅ GitHub token: works");
      }
    }
  }

  let errors = {};
  try {
    errors = JSON.parse((await env.TRADES.get(ERRORS)) || "{}");
  } catch { /* none */ }
  let workerOk = true;
  for (const [job, label] of Object.entries(JOBS)) {
    const e = errors[job];
    if (e && now - Date.parse(e.at) < ERROR_WINDOW_H * H) {
      workerOk = false;
      add({
        key: `worker:${job}`, name: label,
        text: `${label} hit an error at ${etTime(new Date(e.at))}: ${e.error}. `
          + "Details: Cloudflare → Workers & Pages → fiscal-trade-bot → Logs.",
      });
    }
  }
  if (workerOk) lines.push(`✅ ${Object.values(JOBS).join(" and ")}: no errors in the last ${ERROR_WINDOW_H} hours`);
  return { problems, lines, unknown };
}

async function workflowRuns(env, file) {
  const r = await timedFetch(env,
    `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${file}/runs?per_page=10&exclude_pull_requests=true`, {
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "fiscal-bot",
      },
    }, 8000);
  if (r.status === 401 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") !== "0")) return { rejected: r.status };
  if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`);
  const data = await r.json();
  return { runs: data.workflow_runs || [], expires: tokenExpiry(r.headers.get("github-authentication-token-expiration")) };
}

// "2027-11-26 01:50:58 UTC" (or with a -0700 style offset) → ms
function tokenExpiry(header) {
  if (!header) return null;
  const iso = header.trim().replace(" UTC", "Z").replace(/ ([+-]\d{2})(\d{2})$/, "$1:$2").replace(" ", "T");
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

function assess(w, runs, now) {
  // Runs still waiting or in progress don't count yet, and cancelled ones are ticks replaced by newer ones.
  const done = runs.filter((r) => r.status === "completed" && !["cancelled", "skipped"].includes(r.conclusion));
  const ok = done.find((r) => r.conclusion === "success");
  const lastOkAt = ok ? Date.parse(ok.updated_at) : null;
  let failCount = 0;
  while (failCount < done.length && done[failCount].conclusion !== "success") failCount++;
  return {
    lastOkAt,
    failCount,
    failing: failCount >= FAILS_IN_A_ROW ? done[0] : null,
    stale: !lastOkAt || now - lastOkAt > w.hours * H,
  };
}

function since(a, now) {
  return a.lastOkAt
    ? `no successful run since ${etTime(new Date(a.lastOkAt))} (${ago(now - a.lastOkAt)})`
    : "no successful run lately";
}

// ------------------------------------------------------------------ helpers

async function dmOwner(env, state, text) {
  if (!state.dm) state.dm = (await discord(env, "POST", "/users/@me/channels", { recipient_id: env.OWNER_ID })).id;
  await discord(env, "POST", `/channels/${state.dm}/messages`, { content: text.slice(0, 2000), allowed_mentions: { parse: [] } });
}

async function loadState(env) {
  try {
    return JSON.parse((await env.TRADES.get(STATE)) || "null") || {};
  } catch {
    return {};
  }
}

function ago(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 2) return "just now";
  if (min < 90) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} hours ago` : `${Math.round(h / 24)} days ago`;
}

function etTime(d) {
  return `${new Date(d).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;
}

function etDate(ms) {
  return new Date(ms).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });
}
