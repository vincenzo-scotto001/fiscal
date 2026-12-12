// /scorecard (owner only): a recap of closed trades, in % only like the trade cards, posted in #trade.
//  - /scorecard preview   the next scorecard as it stands, visible only to the owner
//  - /scorecard post      post it in #trade now
//  - /scorecard settings  turn the Friday post on or off, and set how many closed trades it needs
//
// The Friday post is OFF until the owner turns it on. When it's on, it goes out on Fridays after the
// close, but only if at least `min` trades closed since the last scorecard. In a quiet week nothing
// posts and those trades roll into the next scorecard (looking back at most 4 weeks).
//
// Like the trade cards: no position size, share count or contract count (none is ever stored), no
// trade numbers, and no ping. Each closed trade is the KV key `closed:<id>`, with the fields below as
// its list metadata, so a scorecard takes one list call.

import { UserError, NOT_ADVICE, STYLES, discord, log, signed, contractName, monthDay, etClock } from "./shared.js";
import { etDay } from "./ai.js";

const SETTINGS = "scorecard";    // KV: { weekly, min, lastPostedAt, checkedDay }
const DEFAULT_MIN = 3;
const LOOKBACK_DAYS = 28;        // quiet weeks roll over, but not forever
const POST_FROM = 16 * 60 + 30;  // Fridays from 4:30 PM ET (the Worker's cron runs until 4:55 PM ET in winter)
const MAX_LINES = 10;
const COLOR = 0x3b82f6;

// What the scorecard needs from a closed trade (stored as the closed key's metadata).
export function closedRecord(c) {
  return {
    id: c.id, book: c.book, kind: c.kind, side: c.side, ticker: c.ticker, style: c.style,
    option: c.option || null, pct: c.pct, openedAt: c.openedAt, closedAt: c.closedAt,
  };
}

export async function handleScorecard(interaction, env) {
  const sub = interaction.data.options?.[0] || {};
  const o = Object.fromEntries((sub.options || []).map((x) => [x.name, x.value]));
  const now = new Date();
  const settings = await loadSettings(env);
  switch (sub.name) {
    case "preview": {
      const trades = since(await closedTrades(env), settings, now);
      const status = statusText(settings, trades.length);
      if (!trades.length) return `No closed trades since the last scorecard (it looks back up to 4 weeks).\n${status}`;
      return { content: `**Preview: only you can see this.**\n${status}`, embeds: [scorecardEmbed(trades, now)] };
    }
    case "post": {
      const trades = since(await closedTrades(env), settings, now);
      if (!trades.length) throw new UserError("No closed trades since the last scorecard (it looks back up to 4 weeks), so there's nothing to post.");
      await postScorecard(env, settings, trades, now);
      return `Posted the scorecard (${count(trades.length)}) in <#${env.TRADE_CHANNEL_ID}>.`;
    }
    case "settings": {
      if (o.weekly === "on" || o.weekly === "off") settings.weekly = o.weekly === "on";
      if (Number.isInteger(o.min_trades) && o.min_trades >= 1) settings.min = o.min_trades;
      if (o.weekly !== undefined || o.min_trades !== undefined) await saveSettings(env, settings);
      return statusText(settings);
    }
    default:
      throw new UserError("Pick preview, post or settings.");
  }
}

// Called by the Worker's cron trigger every 5 minutes; does anything only on Fridays after 4:30 PM ET.
export async function runScorecard(env, now = new Date()) {
  const clock = etClock(now);
  if (clock.weekday !== "Fri" || clock.minutes < POST_FROM) return { posted: false };
  const settings = await loadSettings(env);
  const day = etDay(now);
  if (!settings.weekly || settings.checkedDay === day) return { posted: false };
  const trades = since(await closedTrades(env), settings, now);
  if (trades.length < settings.min) {
    settings.checkedDay = day; // quiet week: skip, and these trades roll into the next scorecard
    await saveSettings(env, settings);
    log("scorecard skipped", { day, closed: trades.length, needed: settings.min });
    return { posted: false, closed: trades.length };
  }
  await postScorecard(env, settings, trades, now); // if Discord fails, the next run tries again
  return { posted: true, closed: trades.length };
}

async function postScorecard(env, settings, trades, now) {
  await discord(env, "POST", `/channels/${env.TRADE_CHANNEL_ID}/messages`,
    { embeds: [scorecardEmbed(trades, now)], allowed_mentions: { parse: [] } });
  settings.lastPostedAt = now.toISOString();
  settings.checkedDay = etDay(now);
  await saveSettings(env, settings);
  log("scorecard posted", { closed: trades.length });
}

// ------------------------------------------------------------------ the card

export function scorecardEmbed(trades, now = new Date()) {
  const n = trades.length;
  const wins = trades.filter((t) => t.pct > 0);
  const losses = trades.filter((t) => t.pct < 0);
  const flat = n - wins.length - losses.length;
  const avg = (list) => list.reduce((sum, t) => sum + t.pct, 0) / list.length;

  const lines = [
    `**${count(n)}** · ${wins.length} won · ${losses.length} lost${flat ? ` · ${flat} flat` : ""}`,
    `Win rate **${Math.round((wins.length / n) * 100)}%**`,
  ];
  const averages = [wins.length ? `average win **${signed(avg(wins))}**` : "", losses.length ? `average loss **${signed(avg(losses))}**` : ""]
    .filter(Boolean).join(" · ");
  if (averages) lines.push(averages.charAt(0).toUpperCase() + averages.slice(1));
  if (n >= 2) {
    const sorted = [...trades].sort((a, b) => b.pct - a.pct);
    lines.push(`Best: ${label(sorted[0])} **${signed(sorted[0].pct)}** · Worst: ${label(sorted.at(-1))} **${signed(sorted.at(-1).pct)}**`);
  }

  const shown = trades.slice(-MAX_LINES).map((t) => `• ${label(t)} · ${STYLES[t.style] || "Trade"} · **${signed(t.pct)}**`);
  if (n > MAX_LINES) shown.unshift(`…and ${n - MAX_LINES} earlier`);

  const first = etDay(new Date(trades[0].closedAt));
  const last = etDay(new Date(trades.at(-1).closedAt));
  return {
    title: `📊 Trade scorecard · ${first === last ? monthDay(first) : `${monthDay(first)} – ${monthDay(last)}`}`,
    description: lines.join("\n"),
    fields: [{ name: "Closed", value: shown.join("\n").slice(0, 1024) }],
    color: COLOR,
    footer: { text: `Each trade counts equally · Past results don't guarantee future results · ${NOT_ADVICE}` },
    timestamp: now.toISOString(),
  };
}

function label(t) {
  if (t.kind === "option") return `${contractName(t)}${t.option?.expiry ? ` ${monthDay(t.option.expiry)}` : ""}`;
  return t.side === "short" ? `${t.ticker} (short)` : t.ticker;
}

function count(n) {
  return `${n} closed trade${n === 1 ? "" : "s"}`;
}

function statusText(settings, closed) {
  const rule = `needs **${settings.min}** closed trade${settings.min === 1 ? "" : "s"} since the last scorecard`;
  const head = settings.weekly
    ? `Friday scorecard: **on** (posts after the close, ${rule}; quiet weeks roll over).`
    : `Friday scorecard: **off**. Members see nothing until you turn it on with \`/scorecard settings weekly:On\` (it ${rule}).`;
  if (closed === undefined) return head;
  const verdict = closed >= settings.min ? "would post" : `would skip (${closed} of ${settings.min}) and roll these into next week`;
  return `${head}\nRight now it ${verdict}.`;
}

// ------------------------------------------------------------------ storage

async function loadSettings(env) {
  let saved = null;
  try {
    saved = JSON.parse((await env.TRADES.get(SETTINGS)) || "null");
  } catch { /* defaults */ }
  return { weekly: false, min: DEFAULT_MIN, lastPostedAt: null, checkedDay: null, ...(saved || {}) };
}

async function saveSettings(env, settings) {
  await env.TRADES.put(SETTINGS, JSON.stringify(settings));
}

// Closed trades since the last scorecard, at most 4 weeks back, oldest first.
function since(trades, settings, now) {
  const floor = Math.max(now.getTime() - LOOKBACK_DAYS * 86400e3, settings.lastPostedAt ? Date.parse(settings.lastPostedAt) : 0);
  return trades.filter((t) => {
    const at = Date.parse(t.closedAt);
    return at > floor && at <= now.getTime() && Number.isFinite(t.pct);
  });
}

async function closedTrades(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.TRADES.list({ prefix: "closed:", cursor });
    for (const k of page.keys) {
      if (k.metadata?.closedAt) {
        out.push(k.metadata);
        continue;
      }
      // Closed before the scorecard existed: read it once and save its metadata for next time.
      const raw = await env.TRADES.get(k.name);
      const c = raw ? JSON.parse(raw) : null;
      if (!c?.closedAt) continue;
      const rec = closedRecord(c);
      out.push(rec);
      await env.TRADES.put(k.name, raw, { metadata: rec });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out.sort((a, b) => a.closedAt.localeCompare(b.closedAt));
}
