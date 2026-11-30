// Nur lesend: Wertkonzentration der Sammlung (wie in der App, "Mit vorläufigen": belastbare + vorläufige Werte)
const URL_ = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SECRET_KEY;
const get = async (path) => {
  const out = [];
  for (let off = 0; ; off += 1000) {
    const r = await fetch(`${URL_}/rest/v1/${path}${path.includes("?") ? "&" : "?"}limit=1000&offset=${off}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    const j = await r.json(); out.push(...j); if (j.length < 1000) return out;
  }
};
const cards = (await get("cards?select=id,name,set_name,card_number,language,condition,quantity,hidden_at,grader,grade")).filter((c) => !c.hidden_at);
const latest = new Map((await get("card_latest_prices?select=card_id,source,price_eur,details&source=eq.ebay_sold")).map((r) => [r.card_id, r]));
const rows = [];
for (const c of cards) {
  const r = latest.get(c.id);
  if (!r || (r.details && r.details.none)) continue;
  const unit = Number(r.price_eur);
  if (!(unit > 0)) continue;
  rows.push({ name: `${c.name} (${c.set_name || ""} ${c.card_number || ""}, ${c.language}, ${c.grader ? c.grader + " " + c.grade : c.condition})`, qty: c.quantity, unit, total: unit * c.quantity, counted: Boolean(r.details && r.details.counts) });
}
rows.sort((a, b) => b.total - a.total);
const sum = rows.reduce((s, r) => s + r.total, 0);
const copies = rows.reduce((s, r) => s + r.qty, 0);
console.log(`Einträge mit Wert: ${rows.length} (${rows.filter((r) => r.counted).length} belastbar, ${rows.filter((r) => !r.counted).length} vorläufig), Karten (Stück): ${copies}, Einträge ohne Wert: ${cards.length - rows.length}`);
console.log(`Gesamtwert mit vorläufigen: ${sum.toFixed(2)} €`);
for (const p of [50, 70, 80, 90, 95]) {
  let acc = 0, i = 0, st = 0;
  while (i < rows.length && acc < (sum * p) / 100) { acc += rows[i].total; st += rows[i].qty; i++; }
  console.log(`ANTWORT ${p} %: ${i} Einträge (${(100 * i / rows.length).toFixed(1)} % der Einträge, ${st} Stück), Wert ${acc.toFixed(2)} €, kleinster Eintrag darin ${rows[i - 1].total.toFixed(2)} €`);
}
console.log("Top 15:");
rows.slice(0, 15).forEach((r, i) => console.log(`TOP ${i + 1}. ${r.name}: ${r.qty}× ${r.unit.toFixed(2)} = ${r.total.toFixed(2)} €${r.counted ? "" : " (vorläufig)"}`));
