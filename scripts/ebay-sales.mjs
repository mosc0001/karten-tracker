// Karten-Tracker: eBay-Verkäufe abfragen, auswerten und als Preis speichern.
//
// Ablauf pro Durchlauf:
//   1. Karten laden, fehlende TCGdex-Angaben (Kartenanzahl des Sets, Ausführungen) nachtragen
//   2. Fällige Karten nach Wert sortieren und innerhalb der Budgetgrenzen auswählen
//   3. Suche: mit EBAY_SCRAPER=own selbst (kostenlos, nur von einem Heimanschluss aus), sonst ein gebündelter Apify-Lauf
//      (Detailseiten laufen weiter über Apify: nur dort stehen der echte Preisvorschlagsbetrag und die Steuerangabe)
//   4. Detailseiten nur für Treffer, bei denen Zustand oder Sprache im Titel fehlen
//   5. Verkäufe speichern, dann für ALLE Karten den Wert neu berechnen (auch ohne neue Abfrage)

import {
  parseSale, matchCard, cardFromRow, toDbRow, saleFromDb, rowFromDb, triage, snapshotPayload, saleKey, queryKey, setIdOf, numberVariants, autoQueries, withSiblingFacts,
  manualSaleRow, plainQueries,
} from "./ebay-logic.mjs";
import { scrapeSearches, BlockedError } from "./ebay-scrape.mjs";

const env = process.env;
const num = (v, d) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);
const DAY = 86400000;

const CFG = {
  supabaseUrl: (env.SUPABASE_URL || "").replace(/\/$/, ""),
  supabaseKey: env.SUPABASE_SECRET_KEY || "",
  apifyToken: env.APIFY_TOKEN || "",
  actor: env.EBAY_ACTOR || "memo23~ebay-search-scraper-ppe",
  // own = Suchseiten selbst abrufen (kostenlos; eBay sperrt aber Rechenzentren, also nur auf einem eigenen Rechner),
  // apify = wie bisher. Bei einer Sperre hört "own" für den Rest des Laufs auf (siehe ownFallback).
  scraper: String(env.EBAY_SCRAPER || "apify").toLowerCase(),
  ownDelayMs: num(env.EBAY_OWN_DELAY_MS, 2500),       // Pause zwischen zwei eigenen Abrufen
  // Sperrt eBay den eigenen Abruf: "none" = restliche Karten bleiben fällig (nächster Lauf), "apify" = Rest über Apify
  ownFallback: String(env.EBAY_OWN_FALLBACK || "none").toLowerCase(),
  runBudget: num(env.EBAY_RUN_BUDGET_USD, 1.2),       // höchstens so viel pro Durchlauf (Schätzung)
  monthBudget: num(env.EBAY_MONTH_BUDGET_USD, 4.0),   // höchstens so viel pro Monat (Schätzung)
  // Einzelabfrage (manueller Start mit Kartenangabe): nur diese Karte(n), unabhängig von Fälligkeit und Monatsbudget
  onlyCard: String(env.EBAY_ONLY_CARD || "").trim(),
  onlyBudget: num(env.EBAY_ONLY_BUDGET_USD, 2.0),
  topN: num(env.EBAY_TOP_N, 15),                      // die wertvollsten Karten ...
  topEveryDays: num(env.EBAY_TOP_EVERY_DAYS, 7),      // ... werden so oft abgefragt
  restEveryDays: num(env.EBAY_REST_EVERY_DAYS, 14),   // alle übrigen so oft
  backfillRows: num(env.EBAY_BACKFILL_ROWS, 240),     // Treffer je Suche beim ersten Laden (≈ volle 90 Tage)
  updateRows: num(env.EBAY_UPDATE_ROWS, 15),          // mindestens so viele Treffer je Suche bei Aktualisierungen
  maxDetailPages: num(env.EBAY_MAX_DETAIL_PAGES, 400),
  imageBudget: num(env.EBAY_IMAGE_BUDGET_USD, 0),     // Bilder nachholen: höchstens so viel pro Lauf (0 = aus)
  imageMaxPages: num(env.EBAY_IMAGE_MAX_PAGES, 300),  // ... und höchstens so viele Detailseiten pro Lauf
  imageMaxDays: num(env.EBAY_IMAGE_MAX_DAYS, 85),     // nur Verkäufe, die eBay noch zeigt (etwa 90 Tage)
  plainMaxCards: num(env.EBAY_PLAIN_MAX_CARDS, 10),   // Ausweichsuche: höchstens so viele Karten pro Lauf testen
  plainMinSales: num(env.EBAY_PLAIN_MIN_SALES, 5),    // ... wenn eine Karte weniger passende Verkäufe (12 Monate) hat
  plainRetryDays: num(env.EBAY_PLAIN_RETRY_DAYS, 180),// ... und frühestens nach so vielen Tagen erneut
  pollMs: num(env.EBAY_POLL_MS, 5000),
  pollMaxMs: num(env.EBAY_POLL_MAX_MS, 25 * 60 * 1000),
};

// Kosten in Dollar, aus den Testläufen geschätzt (siehe Anleitung)
// Apify-Preise (memo23, Stand 28.11.2026): Start 0,02 $, Suchzeile 0,003 $, Detailseite 0,0045 $.
// Die Preis-Zusammenfassung je Suche (0,02 $) ist abgeschaltet (includeSummary: false), daher searchUrl 0.
const COST = { searchRun: 0.02, searchUrl: 0, searchRow: 0.003, detailRun: 0.025, detailPage: 0.0045 };

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (n) => Math.round(n * 100) / 100;

// Statusmeldung für die App (Tabelle app_status, ab update6.sql).
// Ein Fehler hier darf den Job nie stoppen: Ohne Tabelle wird nur ein Hinweis protokolliert.
async function writeStatus(patch) {
  try {
    const old = await sb("app_status?select=value&key=eq.ebay_job");
    const prev = (old && old[0] && old[0].value) || {};
    await sb("app_status?on_conflict=key", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify([{ key: "ebay_job", value: { ...prev, ...patch }, updated_at: new Date().toISOString() }]),
    });
  } catch (e) {
    log("Hinweis: Status für die App nicht gespeichert (update6.sql ausgeführt?): " + String(e.message).slice(0, 160));
  }
}

if (!CFG.supabaseUrl || !CFG.supabaseKey) {
  console.error("SUPABASE_URL oder SUPABASE_SECRET_KEY fehlt (GitHub Secrets prüfen).");
  process.exit(1);
}

/* ---------- Supabase ---------- */
const sbHeaders = { apikey: CFG.supabaseKey, "Content-Type": "application/json" };
if (CFG.supabaseKey.startsWith("eyJ")) sbHeaders.Authorization = `Bearer ${CFG.supabaseKey}`;

async function sb(path, init = {}) {
  const res = await fetch(`${CFG.supabaseUrl}/rest/v1/${path}`, { ...init, headers: { ...sbHeaders, ...(init.headers || {}) } });
  if (!res.ok) throw new Error(`Supabase ${res.status} bei ${path.split("?")[0]}: ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function sbAll(path, pageSize = 1000) {
  const out = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await sb(`${path}${path.includes("?") ? "&" : "?"}limit=${pageSize}&offset=${offset}`);
    out.push(...page);
    if (page.length < pageSize) break;
  }
  return out;
}

async function upsert(table, rows, conflict, chunk = 200) {
  for (let i = 0; i < rows.length; i += chunk) {
    await sb(`${table}?on_conflict=${conflict}`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows.slice(i, i + chunk)),
    });
  }
}

/* ---------- Apify ---------- */
async function apify(path, init = {}) {
  const res = await fetch(`https://api.apify.com/v2${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${CFG.apifyToken}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error(`Apify ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

// capUsd: harte Kostengrenze bei Apify für Dienste mit Abrechnung pro Ereignis, falls die Schätzung danebenliegt
async function runActor(input, label, capUsd) {
  const cap = capUsd > 0 ? `?maxTotalChargeUsd=${Math.max(0.05, capUsd).toFixed(2)}` : "";
  const start = await apify(`/acts/${CFG.actor}/runs${cap}`, { method: "POST", body: JSON.stringify(input) });
  let run = start.data;
  const t0 = Date.now();
  while (!["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(run.status)) {
    if (Date.now() - t0 > CFG.pollMaxMs) throw new Error(`${label}: Zeitüberschreitung`);
    await sleep(CFG.pollMs);
    run = (await apify(`/actor-runs/${run.id}`)).data;
  }
  if (run.status !== "SUCCEEDED") throw new Error(`${label}: Lauf endete mit ${run.status}`);
  const items = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await apify(`/datasets/${run.defaultDatasetId}/items?format=json&limit=1000&offset=${offset}`);
    items.push(...page);
    if (page.length < 1000) break;
  }
  return { items, usd: typeof run.usageTotalUsd === "number" ? run.usageTotalUsd : null };
}

const proxy = { useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL"], apifyProxyCountry: "DE" };
const OWN = CFG.scraper === "own";
// Eigene Suchen kosten nichts: Schätzungen für die Suche auf null, Detailseiten bleiben bei Apify
if (OWN) { COST.searchRun = 0; COST.searchUrl = 0; COST.searchRow = 0; }
const own = { searches: 0, rows: 0, blocked: null };

/* Suchen ausführen: selbst (EBAY_SCRAPER=own) oder über Apify. Bei einer Sperre des eigenen Abrufs bleibt der Rest
   unerledigt (undone), außer EBAY_OWN_FALLBACK=apify. Gibt { items, usd, apifyUrls, undone } zurück. */
async function runSearch(queries, rows, label, capUsd) {
  let items = [], rest = queries;
  if (OWN && !own.blocked) {
    try {
      // eigene Abrufe kosten nichts: mindestens eine volle Seite (60) holen, das macht die Historie vollständiger
      items = await scrapeSearches(queries.map((q) => ({ q, maxItems: Math.max(rows, 60) })), { delayMs: CFG.ownDelayMs });
      rest = [];
      own.searches += queries.length;
    } catch (e) {
      if (!(e instanceof BlockedError)) throw e;
      own.blocked = e.message;
      items = e.partial || [];
      const done = new Set(e.done || []);
      own.searches += done.size;
      rest = queries.filter((q) => !done.has(q));
      const viaApify = CFG.ownFallback === "apify" && CFG.apifyToken;
      log(`${e.message}. ${rest.length} Suche(n) ${viaApify ? "gehen an Apify" : "bleiben für den nächsten Lauf liegen"}.`);
    }
    own.rows += items.length;
    if (!rest.length) log(`${label}: ${queries.length} Suchen selbst abgerufen, ${items.length} Zeilen.`);
  }
  if (!rest.length) return { items, usd: 0, apifyUrls: 0, undone: [] };
  if (OWN && !(CFG.ownFallback === "apify" && CFG.apifyToken)) return { items, usd: 0, apifyUrls: 0, undone: rest };
  const r = await runActor({ startUrls: rest.map((q) => ({ url: searchUrl(q) })), marketplace: "ebay.de", detailedItems: false, maxItems: rows, includeSummary: false, proxy }, label, capUsd);
  return { items: [...items, ...r.items], usd: r.usd, apifyUrls: rest.length, undone: [] };
}
const searchUrl = (q) => `https://www.ebay.de/sch/i.html?_nkw=${encodeURIComponent(q).replace(/%20/g, "+")}&LH_Sold=1&LH_Complete=1&_sop=13`;
const qKey = queryKey;
// Suchbegriffe einer Karte: eigener Suchbegriff, sonst die beiden automatischen (Setname und Kartennummer)
const queriesOf = (card) => (card.ebay_query && card.ebay_query.trim()) ? [{ q: card.ebay_query.trim(), src: "set" }]
  : autoQueries(card).map((q, i) => ({ q, src: i === 0 ? "set" : "num" }));

function rowQuery(r) {
  // Apify liefert den Suchbegriff seit Ende November 2026 als searchQuery/searchUrl (vorher basic_info.skw bzw. _skw in der URL)
  if (r.searchQuery) return qKey(r.searchQuery);
  if (r.searchUrl) { const n = String(r.searchUrl).match(/[?&]_nkw=([^&]+)/); if (n) return qKey(decodeURIComponent(n[1].replace(/\+/g, " "))); }
  const skw = (r.basic_info && r.basic_info.skw) || null;
  if (skw) return qKey(skw);
  const m = String(r.url || "").match(/[?&]_skw=([^&]+)/);
  return m ? qKey(decodeURIComponent(m[1].replace(/\+/g, " "))) : null;
}

async function pool(n, items, fn) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { while (q.length) await fn(q.shift()); }));
}

/* ======================================================================== */
async function main() {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const stats = { cards: 0, searchRows: 0, urls: 0, searchRuns: 0, detailPages: 0, detailRuns: 0, apifyUsd: 0, apifyUsdKnown: false, failed: 0, ok: 0 };

  // Von Hand gesetzte Zustände (Spalte stage_override, ab update-zustand.sql) mitlesen; ohne die Spalte läuft der Job wie bisher
  const saleCols = await sb("ebay_sales?select=stage_override&limit=1").then(() => "card_id,item_id,sold_at,price_eur,title,url,parsed,stage_override",
    () => { log("Hinweis: Spalte stage_override fehlt (update-zustand.sql ausführen), von Hand gesetzte Zustände werden nicht berücksichtigt."); return "card_id,item_id,sold_at,price_eur,title,url,parsed"; });

  /* 1. Karten und Hilfswerte */
  // Grading-Spalten (ab update-grading.sql) mitlesen; ohne sie laufen alle Karten als ungradet
  const gradeCols = await sb("cards?select=grader,grade,grade_label&limit=1").then(() => ",grader,grade,grade_label",
    () => { log("Hinweis: Grading-Spalten fehlen (update-grading.sql ausführen), alle Karten gelten als ungradet."); return ""; });
  // In der App ausgeblendete Karten (hidden_at, ab update-ausblenden.sql): nicht abfragen, keinen Tageswert schreiben
  const hiddenCol = await sb("cards?select=hidden_at&limit=1").then(() => true, () => false);
  const cardsAll = await sbAll(`cards?select=id,name,set_name,card_number,language,condition,finish,foil,first_edition,quantity,tcgdex_id,ebay_query,set_total,tcg_meta,ebay_checked_at${gradeCols}${hiddenCol ? ",hidden_at" : ""}&order=created_at`);
  const cards = cardsAll.filter((c) => !c.hidden_at);
  log(`${cards.length} Karten${cardsAll.length > cards.length ? ` (${cardsAll.length - cards.length} ausgeblendet, werden übersprungen)` : ""}.`);

  // Sprachwechsel in der App: Verkäufe der alten Suche verwerfen (die App selbst darf nicht löschen).
  // Die Karte ist von der App schon fällig gestellt und wird unten neu gesucht.
  const resets = cards.filter((c) => c.tcg_meta && c.tcg_meta.salesReset);
  if (resets.length) {
    await sb(`ebay_sales?card_id=in.(${resets.map((c) => c.id).join(",")})`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
    for (const c of resets) {
      const { salesReset, ...meta } = c.tcg_meta;
      const next = Object.keys(meta).length ? meta : null;
      await sb(`cards?id=eq.${c.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ tcg_meta: next }) });
      c.tcg_meta = next;
    }
    log(`Sprach- oder Grading-Wechsel: Verkäufe von ${resets.length} Karte(n) verworfen, sie werden neu gesucht.`);
  }

  // Kartenanzahl und Ausführungen von TCGdex nachtragen (kostenlos)
  const needMeta = cards.filter((c) => c.tcgdex_id && (!c.tcg_meta || !("setId" in c.tcg_meta))).slice(0, 80);
  await pool(4, needMeta, async (c) => {
    try {
      const res = await fetch(`https://api.tcgdex.net/v2/${c.language === "JP" ? "ja" : c.language.toLowerCase()}/cards/${encodeURIComponent(c.tcgdex_id)}`);
      if (!res.ok) return;
      const t = await res.json();
      const patch = {
        set_total: (t.set && t.set.cardCount && t.set.cardCount.official) || null,
        tcg_meta: { ...(c.tcg_meta || {}), variants: t.variants || null, setId: (t.set && t.set.id) || null },
      };
      await sb(`cards?id=eq.${c.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(patch) });
      Object.assign(c, patch);
    } catch (e) { /* nächste Runde */ }
  });

  // Zwillinge: Karten mit denselben Suchbegriffen (gleiche Karte, nur Zustand, Menge, Edition oder Note anders)
  // finden bei eBay dieselben Verkäufe; welche davon passen, entscheidet erst die Auswertung je Karte.
  // Eine neue Karte mit schon abgefragtem Zwilling übernimmt dessen Verkäufe, statt neu zu suchen (keine Apify-Kosten).
  const twinKey = (c) => queriesOf(c).map((x) => qKey(x.q)).sort().join(" | ");
  const twins = new Map();
  for (const c of cards) { const k = twinKey(c); if (!twins.has(k)) twins.set(k, []); twins.get(k).push(c); }
  const twinsOf = (c) => (twins.get(twinKey(c)) || []).filter((t) => t.id !== c.id);
  // Gleiche Merkmale bis auf Zustand und Menge: dann gelten auch deine Ausschlüsse für den Zwilling
  const sameCard = (a, b) => ["language", "first_edition", "finish", "foil", "grader", "grade", "grade_label"].every((k) => (a[k] ?? null) === (b[k] ?? null)) &&
    ((a.tcg_meta && a.tcg_meta.pattern) || null) === ((b.tcg_meta && b.tcg_meta.pattern) || null);
  for (const c of cards.filter((x) => !x.ebay_checked_at)) {
    const donor = twinsOf(c).filter((t) => t.ebay_checked_at).sort((a, b) => String(b.ebay_checked_at).localeCompare(String(a.ebay_checked_at)))[0];
    if (!donor) continue;
    const rows = await sbAll(`ebay_sales?select=${saleCols},excluded&card_id=eq.${donor.id}&order=id`);
    const same = sameCard(c, donor);
    const copy = rows.map((r) => ({ ...r, card_id: c.id, excluded: same ? r.excluded : false }));
    if (copy.length) await upsert("ebay_sales", copy, "card_id,item_id,sold_at,price_eur");
    await sb(`cards?id=eq.${c.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ebay_checked_at: donor.ebay_checked_at }) });
    c.ebay_checked_at = donor.ebay_checked_at;
    log(`Zwilling: ${c.name} (${c.set_name || ""}) übernimmt ${copy.length} Verkäufe einer gleichen Karte, keine neue Suche.`);
  }

  // Reihenfolge nach bisherigem Wert (Cardmarket-Trend als Näherung, bis eBay-Werte vorliegen)
  const latest = await sbAll("card_latest_prices?select=card_id,source,price_eur,details");
  const valueOf = new Map(), hadEbay = new Set();
  for (const r of latest) {
    const none = r.details && r.details.none;
    if (r.source === "ebay_sold" && !none) { valueOf.set(r.card_id, Number(r.price_eur)); hadEbay.add(r.card_id); }
    else if (r.source === "cm_trend" && !valueOf.has(r.card_id)) valueOf.set(r.card_id, Number(r.price_eur));
  }
  const worth = (c) => (valueOf.get(c.id) || 0) * (c.quantity || 1);
  const ranked = [...cards].sort((a, b) => worth(b) - worth(a));

  /* 2. Budget und Auswahl */
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  let runsThisMonth;
  try {
    runsThisMonth = await sb(`ebay_runs?select=est_cost_usd,apify_cost_usd&started_at=gte.${monthStart}`);
  } catch (e) {
    throw new Error("Tabelle ebay_runs nicht lesbar. Wurde update5.sql in Supabase ausgeführt? " + e.message);
  }
  const spent = runsThisMonth.reduce((s, r) => s + Math.max(Number(r.est_cost_usd || 0), Number(r.apify_cost_usd || 0)), 0);
  // Einzelabfrage: Karte über Namen ("Machamp" oder "Machamp | Expedition") oder den Anfang der Karten-ID finden
  const onlyIds = new Set();
  // Testmodus: "probe: Suche 1 ; Suche 2" im Feld Karte zählt nur die Treffer je Suche, speichert nichts
  if (/^probe:/i.test(CFG.onlyCard || "")) {
    const qs = CFG.onlyCard.replace(/^probe:/i, "").split(";").map((x) => x.trim()).filter(Boolean);
    const { items, usd } = await runActor({ startUrls: qs.map((q) => ({ url: searchUrl(q) })), marketplace: "ebay.de", detailedItems: false, maxItems: 60, includeSummary: false, proxy }, "Test", 1);
    const by = new Map();
    for (const it of items) { const k = rowQuery(it); if (k) (by.get(k) || by.set(k, []).get(k)).push(it.title); }
    for (const q of qs) { const t = by.get(qKey(q)) || []; log(`Test "${q}": ${t.length} Treffer${t.length ? `, z. B. "${t.slice(0, 2).join('" / "')}"` : ""}`); }
    const dates = {}; for (const it of items) { const d = String(it.soldDate ?? it.soldDateIso ?? "(leer)"); const f = d.replace(/\d+/g, "9"); (dates[f] ||= []).push(d); }
    for (const [f, l] of Object.entries(dates)) log(`Datumsformat "${f}": ${l.length}× , z. B. ${JSON.stringify(l.slice(0, 3))}, erkannt: ${parseSale({ ...items[0], soldDate: l[0] }).soldAt}`);
    log(`Kosten laut Apify: ${usd}`);
    return;
  }
  if (CFG.onlyCard) {
    const nz = (x) => String(x || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
    const [qName, qSet] = CFG.onlyCard.split("|").map(nz);
    let hits = cards.filter((c) => qName.length >= 6 && /^[0-9a-f-]+$/.test(qName) && c.id.startsWith(qName));
    if (!hits.length) hits = cards.filter((c) => nz(c.name) === qName && (!qSet || nz(c.set_name).includes(qSet)));
    if (!hits.length) hits = cards.filter((c) => nz(c.name).includes(qName) && (!qSet || nz(c.set_name).includes(qSet)));
    const list = hits.map((c) => `${c.name} (${c.set_name || "?"} ${c.card_number || ""}, ${c.language}, ${c.condition || ""}, ID ${c.id.slice(0, 8)})`).join("; ");
    if (!hits.length) log(`Einzelabfrage "${CFG.onlyCard}": keine passende Karte gefunden, es wird nur neu gerechnet.`);
    else if (hits.length > 5) log(`Einzelabfrage "${CFG.onlyCard}": ${hits.length} Karten passen, bitte genauer angeben (Name | Set oder ID-Anfang). Gefunden: ${list}`);
    else { for (const c of hits) onlyIds.add(c.id); log(`Einzelabfrage "${CFG.onlyCard}": ${list}`); }
  }
  // Einzelabfrage: eigenes kleines Budget, auch wenn das Monatsbudget erreicht ist (die Kosten zählen trotzdem zum Monat)
  const available = CFG.onlyCard
    ? (onlyIds.size ? Math.min(CFG.onlyBudget, CFG.runBudget) : 0)
    : Math.max(0, Math.min(CFG.runBudget, CFG.monthBudget - spent));
  log(`Budget: Monat ${CFG.monthBudget.toFixed(2)} $, bisher ${spent.toFixed(2)} $, dieser Lauf höchstens ${available.toFixed(2)} $${CFG.onlyCard ? " (Einzelabfrage)" : ""}.`);

  // Wie viele Treffer braucht eine Suche? Aus den gespeicherten Verkäufen der letzten 90 Tage:
  // Treffer pro Tag (Suche mit Setnamen: alle; Nummernsuche: Titel mit der eigenen Nummer) × Tage seit der
  // letzten Abfrage, mit Puffer. Erstladen: volle 90 Tage, höchstens EBAY_BACKFILL_ROWS.
  const BUCKETS = [...new Set([CFG.updateRows, 30, 60, 120, CFG.backfillRows])].filter((b) => b >= CFG.updateRows && b <= CFG.backfillRows).sort((a, b) => a - b);
  const bucket = (n) => BUCKETS.find((b) => b >= n) || CFG.backfillRows;
  const salesByCard = new Map();
  if (CFG.apifyToken || OWN) {
    for (const r of await sbAll(`ebay_sales?select=card_id,sold_at,title&sold_at=gte.${new Date(now - 90 * DAY).toISOString()}`)) {
      if (!salesByCard.has(r.card_id)) salesByCard.set(r.card_id, []);
      salesByCard.get(r.card_id).push(r);
    }
  }
  const ratesOf = (c) => {
    const rs = salesByCard.get(c.id) || [];
    if (!rs.length) return null;
    const earliest = Math.min(...rs.map((r) => new Date(r.sold_at).getTime()));
    const span = Math.max(7, (now - earliest) / DAY);
    const rx = numberVariants(c.card_number, c.set_total).length
      ? new RegExp(`(^|[^0-9])0*${Number(c.card_number)}\\s*/\\s*0*${Number(c.set_total)}([^0-9]|$)`) : null;
    return { set: rs.length / span, num: rx ? rs.filter((r) => rx.test(r.title || "")).length / span : 0 };
  };
  const searchesFor = (c) => {
    const qs = queriesOf(c);
    const rate = ratesOf(c);
    const full = !c.ebay_checked_at;
    const gap = full ? 90 : Math.min(90, (now - new Date(c.ebay_checked_at)) / DAY);
    return qs.map(({ q, src }) => {
      // expected: so viele Zeilen liefert Apify voraussichtlich (bezahlt wird nur, was geliefert wird);
      // rows: angeforderte Obergrenze mit Puffer
      const expected = rate ? Math.ceil(rate[src] * (full ? 90 : gap)) : 60;
      const rows = full && !rate ? CFG.backfillRows : bucket(Math.ceil(expected * (full ? 1.3 : 1.5)) + 10);
      return { card: c, q, src, rows, expected: Math.min(expected, rows), est: COST.searchUrl + Math.min(expected, rows) * COST.searchRow };
    });
  };

  const detailShare = 0.25; // grob: Anteil neuer Treffer, der eine Detailseite braucht
  let budget = available - (BUCKETS.length + 1) * COST.searchRun - COST.detailRun;
  const backfill = [], update = [], searches = [];
  const isDue = (c, i) => !c.ebay_checked_at || now - new Date(c.ebay_checked_at) > (i < CFG.topN ? CFG.topEveryDays : CFG.restEveryDays) * DAY;
  const dueTotal = ranked.filter(isDue).length;
  if (OWN || (CFG.apifyToken && budget > 0)) {
    const picked = new Set();
    ranked.forEach((c, i) => {
      if (picked.has(c.id) || !(CFG.onlyCard ? onlyIds.has(c.id) : isDue(c, i))) return;
      const ss = searchesFor(c);
      const est = ss.reduce((a, x) => a + x.est + x.expected * detailShare * COST.detailPage, 0);
      // eigene Suche: alle fälligen Karten (kostenlos); Detailseiten begrenzt später das Apify-Budget
      if (!OWN && est > budget) return;
      budget -= est;
      searches.push(...ss);
      picked.add(c.id);
      (c.ebay_checked_at ? update : backfill).push(c);
      // Zwillinge laufen mit derselben Suche mit (gleiche Adresse, keine zusätzlichen Kosten) und bleiben so gleich aktuell
      for (const t of twinsOf(c)) {
        if (picked.has(t.id)) continue;
        picked.add(t.id);
        searches.push(...ss.map((x) => ({ ...x, card: t, est: 0, expected: 0 })));
        (t.ebay_checked_at ? update : backfill).push(t);
      }
    });
  } else if (!CFG.apifyToken) {
    log("APIFY_TOKEN fehlt: Es wird nur neu gerechnet, nichts abgefragt.");
  } else {
    log("Kein Budget mehr frei: Es wird nur neu gerechnet.");
  }
  log(`Fällig und im Budget: ${backfill.length} zum vollständigen Laden, ${update.length} zum Aktualisieren; ` +
    `${searches.length} Suchen (${BUCKETS.map((b) => `${b} Treffer: ${searches.filter((x) => x.rows === b).length}`).join(", ")}).`);

  /* 3. Gebündelte Suche: ein Apify-Lauf je Trefferzahl */
  const searchRowsByCard = new Map(); // cardId -> Suchzeilen (aus beiden Suchen, mit Herkunft)
  const requested = new Map();        // cardId -> angeforderte Treffer der Setnamen-Suche (für den Lücken-Wächter)
  const incomplete = new Set();       // Karten mit nicht abgerufener Suche (eigener Abruf gesperrt)
  for (const x of searches) if (x.src === "set") requested.set(x.card.id, x.rows);
  for (const rows of BUCKETS) {
    const group = searches.filter((x) => x.rows === rows);
    if (!group.length) continue;
    const label = `Suche (${rows} Treffer)`;
    const byQ = new Map();
    for (const x of group) {
      const k = qKey(x.q);
      if (!byQ.has(k)) byQ.set(k, { q: x.q, items: [] });
      byQ.get(k).items.push(x);
    }
    const qs = [...byQ.values()].map((x) => x.q);
    try {
      log(`${label}: ${qs.length} Suchen${!OWN ? " in einem Lauf" : !own.blocked ? " (selbst)" : CFG.ownFallback === "apify" && CFG.apifyToken ? " über Apify (eigener Abruf gesperrt)" : " übersprungen (eigener Abruf gesperrt)"} ...`);
      const spentSoFar = stats.searchRuns * COST.searchRun + stats.urls * COST.searchUrl + stats.searchRows * COST.searchRow;
      const { items, usd, apifyUrls, undone } = await runSearch(qs, rows, label, available - spentSoFar);
      // nicht abgerufene Suchen: Karte gilt als nicht abgefragt und bleibt fällig
      for (const q of undone) for (const x of byQ.get(qKey(q)).items) incomplete.add(x.card.id);
      if (apifyUrls) { stats.searchRuns++; stats.urls += apifyUrls; }
      if (usd !== null && apifyUrls) { stats.apifyUsd += usd; stats.apifyUsdKnown = true; }
      const rowsByQ = new Map();
      for (const it of items) {
        if (it._analytics || !it.itemId) continue;
        if (it._source !== "own") stats.searchRows++;
        const k = rowQuery(it);
        if (!k) continue;
        if (!rowsByQ.has(k)) rowsByQ.set(k, []);
        rowsByQ.get(k).push(it);
      }
      for (const [k, x] of byQ) {
        const got = rowsByQ.get(k) || [];
        for (const s0 of x.items) {
          if (!searchRowsByCard.has(s0.card.id)) { searchRowsByCard.set(s0.card.id, []); stats.cards++; }
          searchRowsByCard.get(s0.card.id).push(...got.map((r) => ({ ...r, _src: s0.src })));
        }
      }
      if (onlyIds.size) {
        // Einzelabfrage: Zuordnung der Zeilen zu den Suchen offenlegen
        for (const [k, x] of byQ) log(`  Suche "${x.q}": ${(rowsByQ.get(k) || []).length} Zeilen`);
        const lost = [...rowsByQ.keys()].filter((k) => !byQ.has(k));
        // Welche Felder liefert Apify (Preisvorschlag, Herkunft)?
        const keys = {};
        for (const it of items) for (const [k, v] of Object.entries(it)) if (v !== null && v !== undefined && v !== "" && v !== false) keys[k] = (keys[k] || 0) + 1;
        log(`  Felder in ${items.length} Zeilen: ${Object.entries(keys).map(([k, n]) => `${k}:${n}`).join(", ")}`);
        const offerRows = items.filter((it) => JSON.stringify(it).match(/offer|vorschlag/i));
        if (offerRows.length) log(`  Zeilen mit Preisvorschlag-Hinweis: ${offerRows.length}, z. B. ${JSON.stringify(offerRows[0]).slice(0, 1200)}`);
        if (lost.length) log(`  ${lost.reduce((a, k) => a + rowsByQ.get(k).length, 0)} Zeilen keiner Suche zugeordnet, z. B. "${lost.slice(0, 3).join('" / "')}"`);
        if (!rowsByQ.size && items.length) {
          const it0 = items.find((x) => x.itemId) || items[0];
          log(`  ${items.length} Zeilen ohne Suchbegriff. Felder: ${Object.keys(it0).join(", ")}`);
          // Felder, die auf die Suche verweisen könnten
          const hint = JSON.stringify(it0).match(/"[^"]*"\s*:\s*"[^"]*(_nkw|sch\/i\.html|skw|keyword|query)[^"]*"/gi);
          log(`  Hinweise auf die Suche: ${hint ? hint.slice(0, 5).join(" | ") : "keine"}`);
          log(`  Ganze Zeile: ${JSON.stringify(it0).slice(0, 3000)}`);
        }
      }
      const maxGot = Math.max(0, ...[...rowsByQ.values()].map((v) => v.length));
      if (!OWN && rows > 100 && maxGot <= 100 && maxGot > 0) log(`Hinweis: ${rows} Treffer angefordert, Apify lieferte höchstens ${maxGot} je Suche.`);
      stats.ok++;
    } catch (e) {
      console.error(`${label} fehlgeschlagen: ${e.message}`);
      stats.failed++;
    }
  }

  /* 4. Neue Verkäufe, Vorauswahl, Detailseiten */
  if (incomplete.size) log(`${incomplete.size} Karte(n) nicht vollständig abgefragt, sie bleiben fällig.`);
  const processed = ranked.filter((c) => searchRowsByCard.has(c.id) && !incomplete.has(c.id));
  const existing = new Map(); // cardId -> Map(key -> Tabellenzeile)
  if (processed.length) {
    const ids = processed.map((c) => c.id).join(",");
    for (const r of await sbAll(`ebay_sales?select=card_id,item_id,sold_at,price_eur,title,url,parsed&card_id=in.(${ids})&order=id`)) {
      if (!existing.has(r.card_id)) existing.set(r.card_id, new Map());
      // derselbe Verkauf kann (aus alten Läufen) mehrfach gespeichert sein: die Fassung mit Detailseite gilt
      const m = existing.get(r.card_id), k = saleKey(saleFromDb(r)), prev = m.get(k);
      if (!prev || ((r.parsed && r.parsed.hasDetail) && !(prev.parsed && prev.parsed.hasDetail))) m.set(k, r);
    }
  }

  const work = []; // { card, engineCard, row, sale, existingRow?, need: 'ok'|'detail' }
  const imagePatch = new Map(); // gespeicherte Verkäufe, die nur ein Bild aus der neuen Suche bekommen
  // Lücken-Wächter: Hat eine Aktualisierung die angeforderten Treffer ausgeschöpft, ohne einen schon
  // gespeicherten Verkauf zu erreichen, fehlt dazwischen etwas. Die Karte wird beim nächsten Lauf voll geladen.
  const gapCards = new Set();
  const dropWhy = {}; // Einzelabfrage: Ergebnis je Verkauf
  for (const c of processed) {
    const ec = cardFromRow(c);
    const have = existing.get(c.id) || new Map();
    const seen = new Set();
    const setRows = searchRowsByCard.get(c.id).filter((r) => r._src === "set");
    if (c.ebay_checked_at && have.size && setRows.length >= (requested.get(c.id) || Infinity) &&
        !setRows.some((r) => { const sl = parseSale(r); return sl.soldAt && have.has(saleKey(sl)); })) gapCards.add(c.id);
    for (const row of searchRowsByCard.get(c.id)) {
      const sale = parseSale(row);
      if (!sale.soldAt) continue;
      const key = saleKey(sale);
      if (have.has(key)) {
        // schon gespeichert: nichts überschreiben, nur fehlendes Bild und fehlende Herkunft aus der Suchzeile übernehmen
        const old = have.get(key);
        const p0 = old.parsed || {};
        const add = {};
        if (sale.image && !p0.image) add.image = sale.image;
        if (!("country" in p0) && sale.country !== undefined) { add.country = sale.country; add.location = sale.location; }
        if (Object.keys(add).length) imagePatch.set(`${c.id}|${key}`, { ...old, parsed: { ...p0, ...add } });
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      const why = {};
      const need = triage(ec, sale, why);
      if (onlyIds.size) { const k2 = need === "drop" ? why.reason || "drop" : need; (dropWhy[k2] ||= []).push(sale.title); }
      work.push({ card: c, ec, row, sale, need });
    }
    // gespeicherte Zeilen ohne Detailseite, die eine brauchen (frühere Läufe waren zu knapp)
    for (const r of have.values()) {
      const p = r.parsed || {};
      if (p.hasDetail || p.detailTried) continue;
      const row = rowFromDb(r);
      const sale = parseSale(row);
      if (triage(ec, sale) === "detail") work.push({ card: c, ec, row, sale, need: "detail", upgrade: true });
    }
  }

  if (onlyIds.size) for (const [k, list] of Object.entries(dropWhy))
    log(`  ${k}: ${list.length} Verkäufe, z. B. "${list.slice(0, 3).join('" / "')}"`);
  // Detailseiten: jede Artikelnummer nur einmal, vorhandene Ergebnisse anderer Karten wiederverwenden
  const wantItems = [...new Set(work.filter((w) => w.need === "detail").map((w) => w.sale.itemId))];
  const siblings = new Map(); // itemId -> parsed mit Detailseite
  if (wantItems.length) {
    for (let i = 0; i < wantItems.length; i += 80) {
      const part = wantItems.slice(i, i + 80);
      for (const r of await sbAll(`ebay_sales?select=item_id,parsed&item_id=in.(${part.join(",")})&order=id`)) {
        if (r.parsed && r.parsed.hasDetail && !siblings.has(r.item_id)) siblings.set(r.item_id, r.parsed);
      }
    }
  }
  let toFetch = wantItems.filter((id) => !siblings.has(id));
  const pageBudget = Math.max(0, Math.floor((available - 0.04 - stats.searchRuns * COST.searchRun - stats.urls * COST.searchUrl - stats.searchRows * COST.searchRow - COST.detailRun) / COST.detailPage));
  const cap = Math.max(0, Math.min(CFG.maxDetailPages, pageBudget));
  if (toFetch.length > cap) { log(`Detailseiten: ${toFetch.length} gewünscht, ${cap} im Budget. Der Rest folgt beim nächsten Lauf.`); toFetch = toFetch.slice(0, cap); }

  const details = new Map();
  if (toFetch.length && CFG.apifyToken) {
    try {
      log(`Detailseiten: ${toFetch.length} Artikel in einem Lauf ...`);
      const { items, usd } = await runActor({
        startUrls: toFetch.map((id) => ({ url: `https://www.ebay.de/itm/${id}` })),
        marketplace: "ebay.de", detailedItems: true, maxItems: toFetch.length, proxy,
      }, "Detailseiten", COST.detailRun + toFetch.length * COST.detailPage * 1.5);
      stats.detailRuns++; stats.detailPages += toFetch.length;
      if (usd !== null) { stats.apifyUsd += usd; stats.apifyUsdKnown = true; }
      for (const it of items) if (it.itemId) details.set(String(it.itemId), it);
      stats.ok++;
    } catch (e) {
      console.error(`Detailseiten fehlgeschlagen: ${e.message}`);
      stats.failed++;
    }
  }
  const attempted = new Set(stats.detailRuns ? toFetch : []);

  /* 5. Speichern */
  const out = new Map();
  for (const w of work) {
    let sale;
    const sib = siblings.get(w.sale.itemId);
    if (w.need === "detail" && sib) {
      sale = withSiblingFacts(w.sale, sib);
    } else if (w.need === "detail" && details.has(w.sale.itemId)) {
      sale = parseSale(w.row, details.get(w.sale.itemId));
    } else {
      sale = w.sale;
      if (w.need === "detail" && attempted.has(w.sale.itemId)) sale.detailTried = true;
    }
    if (w.upgrade && !sale.hasDetail && !sale.detailTried) continue; // nichts Neues erfahren
    const dbRow = toDbRow(w.card.id, sale, w.row);
    out.set(`${dbRow.card_id}|${saleKey(sale)}`, dbRow);
  }
  for (const [k, r] of imagePatch) if (!out.has(k)) out.set(k, r);
  if (imagePatch.size) log(`Bild oder Herkunft aus erneut gefundenen Verkäufen übernommen: ${imagePatch.size}.`);
  if (out.size) await upsert("ebay_sales", [...out.values()], "card_id,item_id,sold_at,price_eur");
  log(`${out.size} Verkäufe gespeichert oder aktualisiert.`);

  if (processed.length) {
    const okCards = processed.filter((c) => !gapCards.has(c.id));
    for (let i = 0; i < okCards.length; i += 20) {
      const part = okCards.slice(i, i + 20).map((c) => c.id).join(",");
      await sb(`cards?id=in.(${part})`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ebay_checked_at: now.toISOString() }) });
    }
    if (gapCards.size) {
      await sb(`cards?id=in.(${[...gapCards].join(",")})`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ebay_checked_at: null }) });
      log(`Lücken-Wächter: ${gapCards.size} Karte(n) beim nächsten Lauf vollständig laden.`);
    }
  }

  const estSoFar = () => stats.searchRuns * COST.searchRun + stats.urls * COST.searchUrl + stats.searchRows * COST.searchRow +
    stats.detailRuns * COST.detailRun + stats.detailPages * COST.detailPage;

  /* 5f. Ausweichsuche: Bei manchen Karten lässt eBay.de mit Ausschlusswörtern und Oder-Klammern fast alle Treffer weg
     (gemessen: Machamp Expedition reverse 0 statt 21, Giovanni's Machamp 3 statt 118 passende Verkäufe). Hat eine gerade
     abgefragte Karte weniger als EBAY_PLAIN_MIN_SALES passende Verkäufe in 12 Monaten (jeder Zustand), sucht der Job
     einmal mit einfachen Begriffen (plainQueries). Finden die mehr, sucht er die Karte künftig so (tcg_meta.searchMode).
     Getestet wird eine Karte höchstens alle EBAY_PLAIN_RETRY_DAYS Tage. Karten mit eigenem Suchbegriff bleiben unberührt. */
  const plainCount = (c, sales) => {
    const res = matchCard(cardFromRow(c), sales, { now });
    return res.relaxedN + res.rejected.filter((x) => x.reason === "condition" || x.reason === "unknown_condition").length;
  };
  const plainCand = (CFG.apifyToken || OWN) ? processed.filter((c) => !(c.ebay_query && c.ebay_query.trim()) && !(c.tcg_meta && c.tcg_meta.searchMode === "plain") &&
    !(c.tcg_meta && c.tcg_meta.plainTried && now - new Date(c.tcg_meta.plainTried) < CFG.plainRetryDays * DAY)) : [];
  if (plainCand.length) {
    const stored = new Map();
    for (let i = 0; i < plainCand.length; i += 40) {
      const part = plainCand.slice(i, i + 40).map((c) => c.id).join(",");
      for (const r of await sbAll(`ebay_sales?select=${saleCols}&card_id=in.(${part})&order=id`)) {
        if (!stored.has(r.card_id)) stored.set(r.card_id, []);
        stored.get(r.card_id).push(r);
      }
    }
    const tests = [];
    for (const c of plainCand) {
      const rs = (stored.get(c.id) || []).filter((r) => !r.excluded);
      const before = plainCount(c, rs.map(saleFromDb));
      if (before < CFG.plainMinSales) tests.push({ c, before });
    }
    const plainEst = (n) => COST.searchRun + n * 2 * (COST.searchUrl + 80 * COST.searchRow);
    let take = Math.min(tests.length, CFG.plainMaxCards);
    while (!OWN && take > 0 && plainEst(take) > available - estSoFar() - 0.05) take--;
    if (OWN && own.blocked) take = 0; // eigener Abruf gesperrt: Test auf einen späteren Lauf verschieben
    if (tests.length) log(`Ausweichsuche: ${tests.length} Karte(n) mit weniger als ${CFG.plainMinSales} passenden Verkäufen, dieser Lauf testet ${take}.`);
    const run = tests.slice(0, take);
    if (run.length) {
      const byQ = new Map();
      for (const t of run) for (const q of plainQueries(t.c)) {
        const k = qKey(q);
        if (!byQ.has(k)) byQ.set(k, { q, tests: [] });
        byQ.get(k).tests.push(t);
      }
      let got = null;
      try {
        const { items, usd, apifyUrls, undone } = await runSearch([...byQ.values()].map((x) => x.q), CFG.backfillRows, "Ausweichsuche", available - estSoFar());
        if (apifyUrls) { stats.searchRuns++; stats.urls += apifyUrls; }
        if (usd !== null && apifyUrls) { stats.apifyUsd += usd; stats.apifyUsdKnown = true; }
        if (undone.length) throw new Error("eigener Abruf gesperrt, Test folgt später");
        got = new Map();
        for (const it of items) {
          if (it._analytics || !it.itemId) continue;
          if (it._source !== "own") stats.searchRows++;
          const k = rowQuery(it);
          if (!k) continue;
          if (!got.has(k)) got.set(k, []);
          got.get(k).push(it);
        }
        stats.ok++;
      } catch (e) {
        console.error(`Ausweichsuche fehlgeschlagen: ${e.message}`);
        stats.failed++;
      }
      if (got) {
        const rowsOf = new Map();
        for (const [k, x] of byQ) for (const t of x.tests) {
          if (!rowsOf.has(t.c.id)) rowsOf.set(t.c.id, []);
          rowsOf.get(t.c.id).push(...(got.get(k) || []));
        }
        const save = [];
        for (const t of run) {
          const c = t.c;
          const have = new Set((stored.get(c.id) || []).map((r) => saleKey(saleFromDb(r))));
          const fresh = new Map();
          for (const row of rowsOf.get(c.id) || []) {
            const sale = parseSale(row);
            if (!sale.soldAt) continue;
            const k = saleKey(sale);
            if (have.has(k) || fresh.has(k)) continue;
            fresh.set(k, { sale, row });
          }
          const live = (stored.get(c.id) || []).filter((r) => !r.excluded).map(saleFromDb);
          const after = plainCount(c, [...live, ...[...fresh.values()].map((x) => x.sale)]);
          const better = after > t.before;
          if (better) for (const { sale, row } of fresh.values()) save.push(toDbRow(c.id, sale, row));
          const meta = { ...(c.tcg_meta || {}), plainTried: today, plainTest: { before: t.before, after } };
          if (better) meta.searchMode = "plain";
          await sb(`cards?id=eq.${c.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ tcg_meta: meta }) });
          c.tcg_meta = meta;
          log(`Ausweichsuche ${c.name} (${c.set_name || ""}): ${t.before} → ${after} passende Verkäufe${better ? ", sucht künftig einfach" : ", bleibt bei der bisherigen Suche"}.`);
        }
        if (save.length) await upsert("ebay_sales", save, "card_id,item_id,sold_at,price_eur");
      }
    }
  }

  /* 5m. Von Hand ergänzte Verkäufe: In der App per eBay-Link vorgemerkt (tcg_meta.manualSales = [{ id, stage, at }]).
     Die Detailseite liefert Preis (bei Preisvorschlägen den gezahlten Betrag), Verkaufsdatum, Herkunft und Bild.
     Gespeichert wird mit dem gewählten Zustand; ist der Verkauf schon gespeichert (z. B. als unpassend aussortiert),
     wird diese Zeile übernommen statt eine zweite anzulegen. Kosten nur in Nächten mit vorgemerkten Links:
     ein Apify-Lauf (COST.detailRun) plus COST.detailPage je Link. Das Ergebnis steht danach in tcg_meta.manualResults. */
  const manualCards = cards.filter((c) => c.tcg_meta && Array.isArray(c.tcg_meta.manualSales) && c.tcg_meta.manualSales.length);
  if (manualCards.length && CFG.apifyToken) {
    const ids = [...new Set(manualCards.flatMap((c) => c.tcg_meta.manualSales.map((m) => String(m.id))))];
    const est = COST.detailRun + ids.length * COST.detailPage;
    if (est > available - estSoFar()) {
      log(`Von Hand ergänzte Verkäufe: ${ids.length} Links vorgemerkt, aber kein Budget frei; nächster Lauf.`);
    } else {
      let got = null;
      try {
        const { items, usd } = await runActor({
          startUrls: ids.map((id) => ({ url: `https://www.ebay.de/itm/${id}` })),
          marketplace: "ebay.de", detailedItems: true, maxItems: ids.length, proxy,
        }, "Von Hand ergänzte Verkäufe", est * 1.5);
        stats.detailRuns++; stats.detailPages += ids.length;
        if (usd !== null) { stats.apifyUsd += usd; stats.apifyUsdKnown = true; }
        got = new Map();
        for (const it of items) if (it.itemId) got.set(String(it.itemId), it);
        stats.ok++;
      } catch (e) {
        console.error(`Von Hand ergänzte Verkäufe fehlgeschlagen (bleiben vorgemerkt): ${e.message}`);
        stats.failed++;
      }
      if (got) {
        const hasOverride = saleCols.includes("stage_override");
        let okN = 0, failN = 0;
        for (const c of manualCards) {
          const entries = c.tcg_meta.manualSales;
          const old = await sbAll(`ebay_sales?select=card_id,item_id,sold_at,price_eur&card_id=eq.${c.id}&item_id=in.(${[...new Set(entries.map((m) => String(m.id)))].join(",")})`);
          const rows = [], results = [];
          for (const m of entries) {
            const { row, msg } = manualSaleRow(c, m, got.get(String(m.id)), now);
            const at = now.toISOString();
            if (!row) { results.push({ id: String(m.id), stage: m.stage || null, ok: false, msg, at }); failN++; continue; }
            // schon gespeichert (gleicher Artikel, gleicher Tag): diese Zeile übernehmen, ihr Schlüssel bleibt
            const same = old.find((o) => o.item_id === row.item_id && String(o.sold_at).slice(0, 10) === String(row.sold_at).slice(0, 10));
            if (same) { row.sold_at = same.sold_at; row.price_eur = same.price_eur; }
            row.excluded = false;
            if (hasOverride) row.stage_override = row.parsed.graded ? null : (m.stage || null);
            rows.push(row);
            const price = row.parsed.manualPrice ?? row.parsed.offerPrice ?? row.price_eur;
            results.push({ id: row.item_id, stage: m.stage || null, ok: true, at, title: row.title, price: Number(price), soldAt: row.sold_at, existed: Boolean(same), typed: row.parsed.manualPrice != null, fromPage: Boolean(row.parsed.hasDetail) });
            okN++;
          }
          if (rows.length) await upsert("ebay_sales", rows, "card_id,item_id,sold_at,price_eur");
          // frisch lesen: In der App kann während des Laufs ein weiterer Link dazugekommen sein, der bleibt vorgemerkt
          const cur = ((await sb(`cards?select=tcg_meta&id=eq.${c.id}`)) || [])[0];
          const curMeta = (cur && cur.tcg_meta) || c.tcg_meta;
          const done = new Set(entries.map((m) => String(m.id)));
          const meta = { ...curMeta, manualSales: (curMeta.manualSales || []).filter((m) => !done.has(String(m.id))),
            manualResults: [...results, ...(curMeta.manualResults || [])].slice(0, 20) };
          await sb(`cards?id=eq.${c.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ tcg_meta: meta }) });
          c.tcg_meta = meta;
        }
        log(`Von Hand ergänzte Verkäufe: ${okN} übernommen, ${failN} nicht übernommen.`);
      }
    }
  }

  /* 5b. Detailseiten nachholen (nur wenn EBAY_IMAGE_BUDGET_USD > 0) für gespeicherte Verkäufe, bei denen sie etwas klären:
     1. Verkäufe mit angenommenem Preisvorschlag, die in den Wert eingehen (nur die Detailseite nennt den gezahlten Betrag);
     2. Verkäufe ohne Detailseite, die nur an einem unbekannten Merkmal scheitern (meist der Zustand) –
        sie können danach in den Wert eingehen;
     3. Preisvorschläge in der Zustandstabelle;
     4. Verkäufe ohne Bild, die in den Wert oder die Zustandstabelle eingehen;
     5. übrige Verkäufe ohne Bild unter "Nicht berücksichtigt".
     Je Stufe die wertvollsten Karten zuerst. Verkäufe anderer Karten, bewertete Karten und Sammelangebote werden
     übersprungen. Nicht mehr abrufbare Angebote werden nach zwei Versuchen aufgegeben. */
  const imgBudget = Math.min(CFG.imageBudget, available - estSoFar() - 0.02);
  if (!CFG.onlyCard && CFG.imageBudget > 0 && CFG.apifyToken && imgBudget > COST.detailRun + COST.detailPage) {
    const since = new Date(now - CFG.imageMaxDays * DAY).toISOString();
    const recent = await sbAll(`ebay_sales?select=${saleCols}&excluded=eq.false&parsed->>imageTried=is.null&sold_at=gte.${since}&order=sold_at.desc`);
    // Preisvorschlag ohne bekannten Betrag (auch bei Zeilen, deren Detailseite vor dieser Auswertung gelesen wurde)
    const needOffer = (r) => { const p = r.parsed || {}; return Boolean(p.priceUncertain) && !p.offerChecked && p.format !== "auction"; };
    const open = recent.filter((r) => { const p = r.parsed || {}; return !p.image || !p.hasDetail || needOffer(r); });
    const rowsByCard = new Map();
    for (const r of open) { if (!rowsByCard.has(r.card_id)) rowsByCard.set(r.card_id, []); rowsByCard.get(r.card_id).push(r); }
    const UNKNOWN = new Set(["unknown_condition", "unknown_language", "unknown_edition", "unknown_finish", "reverse_unproven", "conflict"]);
    const COUNTING = new Set(["condition"]);
    const OTHER = new Set(["language", "edition", "finish"]);
    const offersUsed = [], facts = [], offersCond = [], imgUsed = [], imgOther = [];
    for (const c of ranked) {
      const rs = rowsByCard.get(c.id);
      if (!rs) continue;
      const sales = rs.map((r) => { const x = saleFromDb(r); x._row = r; return x; });
      const res = matchCard(cardFromRow(c), sales, { now });
      const noImage = (r) => !(r.parsed && r.parsed.image);
      for (const x of res.used) {
        if (needOffer(x._row)) offersUsed.push(x._row);
        else if (noImage(x._row)) imgUsed.push(x._row);
      }
      for (const { sale, reason } of res.rejected) {
        const r = sale._row;
        if (UNKNOWN.has(reason) && !(r.parsed && r.parsed.hasDetail)) facts.push(r);
        else if (COUNTING.has(reason) && needOffer(r)) offersCond.push(r);
        else if (COUNTING.has(reason) && noImage(r)) imgUsed.push(r);
        else if ((OTHER.has(reason) || UNKNOWN.has(reason)) && noImage(r)) imgOther.push(r);
      }
    }
    // Reihenfolge: Preisvorschläge in Werten, offene Merkmale, Preisvorschläge in der Zustandstabelle, Bilder
    const ordered = [...offersUsed, ...facts, ...offersCond, ...imgUsed, ...imgOther];
    const wanted = [...new Set(ordered.map((r) => r.item_id))];
    const pages = Math.max(0, Math.min(CFG.imageMaxPages, Math.floor((imgBudget - COST.detailRun) / COST.detailPage), wanted.length));
    log(`Detailseiten nachholen: ${new Set([...offersUsed, ...offersCond].map((r) => r.item_id)).size} Preisvorschläge ohne Betrag, ` +
      `${new Set(facts.map((r) => r.item_id)).size} Angebote mit offenem Merkmal (meist Zustand), ` +
      `${new Set([...imgUsed, ...imgOther].map((r) => r.item_id)).size} ohne Bild; dieser Lauf holt ${pages}.`);
    if (pages) {
      const ids = wanted.slice(0, pages);
      const got = new Map();
      let ran = false;
      try {
        const { items, usd } = await runActor({
          startUrls: ids.map((id) => ({ url: `https://www.ebay.de/itm/${id}` })),
          marketplace: "ebay.de", detailedItems: true, maxItems: ids.length, proxy,
        }, "Detailseiten nachholen", COST.detailRun + ids.length * COST.detailPage * 1.5);
        ran = true;
        stats.detailRuns++; stats.detailPages += ids.length;
        if (usd !== null) { stats.apifyUsd += usd; stats.apifyUsdKnown = true; }
        for (const it of items) if (it.itemId) got.set(String(it.itemId), it);
        stats.ok++;
      } catch (e) {
        console.error(`Detailseiten nachholen fehlgeschlagen: ${e.message}`);
        stats.failed++;
      }
      // Ein abgebrochener Lauf (Fehler) markiert nichts. Ein vollständiger Lauf zählt als Versuch, auch wenn er
      // keine Seite liefert: Sonst würden verschwundene Angebote jede Nacht erneut bezahlt.
      if (ran) {
        const idSet = new Set(ids);
        // Nicht gelieferte Angebote erst nach dem zweiten erfolglosen Versuch aufgeben (kurze Störungen)
        const giveUp = (p) => { const n = (p.imageTries || 0) + 1; return n >= 2 ? { ...p, imageTries: n, imageTried: true } : { ...p, imageTries: n }; };
        const fix = new Map();
        let withImg = 0, newStage = 0, newOffer = 0;
        for (const r of ordered) {
          if (!idSet.has(r.item_id)) continue;
          const k = `${r.card_id}|${r.item_id}|${r.sold_at}|${r.price_eur}`;
          if (fix.has(k)) continue;
          const d = got.get(String(r.item_id));
          const p = r.parsed || {};
          // Gespeichert werden nur die Spalten, die der Job selbst pflegt (alle Zeilen eines Aufrufs brauchen dieselben
          // Spalten; ein von Hand gesetzter Zustand in stage_override bleibt dadurch unberührt)
          const { stage_override, ...base } = r;
          let row;
          if (d && p.hasDetail) {
            // Merkmale stammen schon von einer Detailseite: nur Bild und Preisvorschlag ergänzen
            const fresh = parseSale(rowFromDb(r), d);
            const img = p.image || fresh.image;
            const np = img ? { ...p, image: img } : giveUp(p);
            if (!p.images && fresh.images) np.images = fresh.images; // alle Fotos für die Galerie
            if (needOffer(r)) Object.assign(np, { offerChecked: fresh.offerChecked, offerPrice: fresh.offerPrice, askingPrice: fresh.askingPrice, priceUncertain: fresh.priceUncertain });
            row = { ...base, parsed: np };
          } else if (d) {
            // erste Detailseite für diesen Verkauf: Merkmale und Bild neu lesen
            const sale = parseSale(rowFromDb(r), d);
            row = toDbRow(r.card_id, sale, rowFromDb(r));
            if (!row.parsed.image) row.parsed = giveUp({ ...row.parsed, imageTries: p.imageTries });
          } else {
            row = { ...base, parsed: giveUp(p) }; // Angebot nicht geliefert: beim zweiten Mal aufgeben
          }
          if (row.parsed.image) withImg++;
          if (row.parsed.stage && !p.stage) newStage++;
          if (row.parsed.offerPrice != null && p.offerPrice == null) newOffer++;
          fix.set(k, row);
        }
        if (fix.size) await upsert("ebay_sales", [...fix.values()], "card_id,item_id,sold_at,price_eur");
        const gaveUp = [...fix.values()].filter((r) => r.parsed.imageTried).length;
        log(`Detailseiten nachholen: ${fix.size} Verkäufe bearbeitet, ${newStage} mit neu erkanntem Zustand, ${newOffer} mit gezahltem Preisvorschlag, ${withImg} mit Bild, ${gaveUp} aufgegeben.`);
      }
    }
  }

  /* 6. Für ALLE Karten neu rechnen (auch das Herausrutschen alter Verkäufe aus dem Zeitfenster) */
  const allSales = await sbAll(`ebay_sales?select=${saleCols}&excluded=eq.false&order=id`);
  const byCard = new Map();
  for (const r of allSales) { if (!byCard.has(r.card_id)) byCard.set(r.card_id, []); byCard.get(r.card_id).push(saleFromDb(r)); }
  const snaps = [];
  let withValue = 0, counted = 0;
  for (const c of cards) {
    const res = matchCard(cardFromRow(c), byCard.get(c.id) || [], { now });
    const snap = snapshotPayload(res);
    if (!snap) {
      if (hadEbay.has(c.id)) snaps.push({ card_id: c.id, captured_on: today, source: "ebay_sold", price_eur: 0, details: { none: true, n: 0, counts: false } });
      continue;
    }
    withValue++;
    if (snap.details.counts) counted++;
    snaps.push({ card_id: c.id, captured_on: today, source: "ebay_sold", price_eur: snap.price, details: snap.details });
  }
  // Während des Laufs in der App gelöschte Karten auslassen (sonst bricht das Speichern am Fremdschlüssel ab)
  const stillThere = new Set((await sbAll("cards?select=id")).map((r) => r.id));
  const gone = snaps.filter((x) => !stillThere.has(x.card_id)).length;
  if (gone) log(`${gone} Karte(n) wurden während des Laufs gelöscht und werden übersprungen.`);
  const keep = snaps.filter((x) => stillThere.has(x.card_id));
  if (keep.length) await upsert("price_snapshots", keep, "card_id,captured_on,source");
  log(`Werte berechnet: ${withValue} Karten mit eBay-Wert, davon ${counted} mit mindestens 3 Verkäufen (zählen im Gesamtwert).`);

  /* 7. Protokoll */
  const est = (stats.searchRuns ? stats.searchRuns * COST.searchRun + stats.urls * COST.searchUrl + stats.searchRows * COST.searchRow : 0) +
    stats.detailRuns * COST.detailRun + stats.detailPages * COST.detailPage;
  if (OWN) log(`Eigener Abruf: ${own.searches} Suchen, ${own.rows} Zeilen${own.blocked ? `; danach gesperrt (${own.blocked})` : ""}.`);
  if (stats.searchRuns || stats.detailRuns || stats.failed || own.searches) {
    await sb("ebay_runs", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        cards: stats.cards, rows: stats.searchRows + own.rows, detail_pages: stats.detailPages,
        est_cost_usd: Math.round(est * 1000) / 1000,
        apify_cost_usd: stats.apifyUsdKnown ? Math.round(stats.apifyUsd * 1000) / 1000 : null,
        note: [stats.failed ? `${stats.failed} Lauf/Läufe fehlgeschlagen` : "", own.searches ? `eigener Abruf: ${own.searches} Suchen` : "", own.blocked ? `eigener Abruf gesperrt: ${own.blocked}` : ""].filter(Boolean).join("; ") || null,
      }),
    });
  }
  log(`Geschätzte Kosten dieses Durchlaufs: ${est.toFixed(2)} $${stats.apifyUsdKnown ? `, laut Apify ${stats.apifyUsd.toFixed(3)} $` : ""}.`);
  const done = new Set(processed.map((c) => c.id));
  const hardFail = Boolean(stats.failed && !stats.ok);
  await writeStatus({
    at: new Date().toISOString(),
    ok: !hardFail,
    partial: (stats.failed > 0 && !hardFail) || Boolean(own.blocked),
    message: [stats.failed ? `${stats.failed} Apify-Lauf/Läufe fehlgeschlagen` : "", own.blocked ? `eBay hat den eigenen Abruf gesperrt, ${incomplete.size} Karte(n) folgen beim nächsten Lauf` : ""].filter(Boolean).join("; ") || null,
    loaded: backfill.length,
    updated: update.length,
    waiting: Math.max(0, dueTotal - backfill.length - update.length),
    neverLoaded: cards.filter((c) => !c.ebay_checked_at && !done.has(c.id)).length,
    monthSpent: round2(spent + est),
    monthBudget: CFG.monthBudget,
    month: monthStart.slice(0, 7),
    tokenMissing: !CFG.apifyToken,
    withValue, counted,
    ...(hardFail ? {} : { lastSuccessAt: new Date().toISOString() }),
  });
  if (hardFail) process.exit(1);
}

main().catch(async (e) => {
  console.error(e);
  await writeStatus({ at: new Date().toISOString(), ok: false, partial: false, message: String((e && e.message) || e).slice(0, 300) });
  process.exit(1);
});
