// Store restock request review (built 2026-12-07 for 523 Corpus Christi's request).
// For each requested item: HDQ DC Supply, 470 Ecom on-hand, the requesting store's on-hand + in-transit,
// sales velocity and weeks of supply, and which stores could transfer units to it.
//
// Sources: item master = loadItemInfo() (live SAP); on-hand + in-transit = in-transit-from-sap.js
// (HDQ = on-hand - committed - open HDQ transfer requests); sales = EBT.dbo.salesfact.
//
// Rules used (Wesley's transfer rules, see the reply to Will 2026-11-18):
//  - Velocity = the higher of the last-4-week and last-8-week average weekly sales (complete Sun-Sat
//    weeks), so an item that sold out a few weeks ago is not understated.
//  - Receiving store is topped up to 8 weeks of supply: need = ceil(8 x velocity) - (on-hand + in-transit).
//  - Sending store keeps up to 8 weeks of supply of its own velocity: spare = on-hand - ceil(8 x velocity).
//    A sender with no sales in 8 weeks can send all of it. 470 and HDQ are listed separately, not as senders.
//  - Suggested senders: same state first (closer store), then the most spare units, fewest stores.
// Placeholder: RP min/max 999/999 blocks are not checked here.
//
// Usage: node "scripts/Store product requests/store-request-review.js" --store 523 --items 99285,98880-98884,...

const ExcelJS = require('exceljs');
const { getPool } = require('../../db');
const { hanaQuery, closeHana } = require('../../hana');
const { loadItemInfo } = require('../../item-info');
const { getInTransit, getOnHand } = require('../in-transit-from-sap');

const OUT_DIR = 'C:\\Users\\wesley\\OneDrive - Earthbound Trading Company\\Desktop\\Claude files';
const DAY = 86400000;
const toUtc = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const addDays = (s, n) => new Date(toUtc(s) + n * DAY).toISOString().slice(0, 10);

const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const STORE = arg('--store');
// "98880-98884" = a size run; each group = one requested style
const groups = arg('--items').split(',').map(g => {
  const [a, b] = g.split('-').map(Number);
  return Array.from({ length: (b || a) - a + 1 }, (_, i) => String(a + i));
});
const items = groups.flat();

(async () => {
  const today = new Date().toISOString().slice(0, 10);
  const dow = new Date(toUtc(today)).getUTCDay();
  const wkEnd = addDays(today, -(dow + 1));           // last Saturday
  const w4 = addDays(wkEnd, -27), w8 = addDays(wkEnd, -55);

  const info = (await loadItemInfo()).items;
  const pool = await getPool();
  const dir = (await pool.request().query(
    `SELECT RTRIM([Code #]) code, [ID #] id, RTRIM([STORE NAME]) name, RTRIM(STATE) st, WStoreType t FROM EBT.dbo.[Store Directory]`)).recordset;
  const idToCode = {}, store = {};
  dir.forEach(s => { idToCode[s.id] = s.code; store[s.code] = s; });
  const open = c => store[c] && (store[c].t || '').trim() && !['470', '000', '0'].includes(c);
  const sName = c => `${c} ${store[c] ? store[c].name : ''}`.trim();

  const sales = {}; // "store|item" -> { s4, s8 }
  (await pool.request().query(
    `SELECT STORE_NO s, CAST(ITEM_NO AS bigint) i,
            SUM(CASE WHEN [DATE] >= '${w4}' THEN SOLD_QTY ELSE 0 END) s4, SUM(SOLD_QTY) s8
     FROM EBT.dbo.salesfact WHERE [DATE] >= '${w8}' AND [DATE] < '${addDays(wkEnd, 1)}'
       AND ITEM_NO IN (${items.join(',')}) GROUP BY STORE_NO, ITEM_NO`)).recordset.forEach(r => {
    const c = idToCode[r.s]; if (c) sales[`${c}|${r.i}`] = { s4: r.s4, s8: r.s8 };
  });

  const oh = await getOnHand({ items });
  const it = {};
  (await getInTransit({ items })).rows.forEach(r => { it[`${r.StoreCode}|${r.ItemCode}`] = r.InTransitQty; });
  // First DC/transfer receipt at the requesting store (blank = the store never got the item)
  const firstRec = {};
  (await hanaQuery(`SELECT "ItemCode" AS "I", MIN(TO_VARCHAR("DocDate", 'YYYY-MM-DD')) AS "D" FROM EARTHBOUND.OINM
     WHERE "Warehouse" = '${STORE}' AND "InQty" > 0 AND "ItemCode" IN (${items.map(i => `'${i}'`).join(',')}) GROUP BY "ItemCode"`))
    .forEach(r => { firstRec[r.I] = r.D; });
  const carrying = {};
  for (const [k, q] of oh) { const [c, i] = k.split('|'); if (q > 0 && open(c)) carrying[i] = (carrying[i] || 0) + 1; }
  await closeHana(); await pool.close();

  const vel = k => { const s = sales[k] || { s4: 0, s8: 0 }; return { ...s, v: Math.max(s.s4 / 4, s.s8 / 8) }; };
  const stores = [...new Set(dir.map(s => s.code))].filter(open);

  const rows = [], cands = [];
  for (const g of groups) for (const i of g) {
    const m = info.get(i) || {};
    const k = `${STORE}|${i}`, sv = vel(k);
    const onh = oh.get(k) || 0, intr = it[k] || 0;
    const need8 = Math.max(0, Math.ceil(8 * sv.v) - onh - intr);
    // senders
    const senders = stores.filter(c => c !== STORE).map(c => {
      const kk = `${c}|${i}`, o = oh.get(kk) || 0, x = vel(kk);
      return { c, o, ...x, spare: Math.max(0, o - Math.ceil(8 * x.v)) };
    }).filter(x => x.spare > 0)
      .sort((a, b) => (store[b.c].st === store[STORE].st) - (store[a.c].st === store[STORE].st) || b.spare - a.spare);
    let left = need8;
    senders.forEach(x => { x.take = Math.min(left, x.spare); left -= x.take; });
    senders.slice(0, 8).forEach(x => cands.push({ i, desc: m.Description, ...x }));
    const sent = senders.filter(x => x.take > 0);
    rows.push({
      style: g.length > 1 ? `${g[0]}-${g[g.length - 1]}` : g[0], i, desc: m.Description, size: m.Size,
      retail: +m['Retail Price'] || null, sale: m['Sale Price'] === '' ? null : +m['Sale Price'],
      md: m['EBT Markdwn'], istatus: m.IStatus, hdq: oh.get(`HDQ|${i}`) || 0, e470: oh.get(`470|${i}`) || 0,
      onh, intr, first: firstRec[i] || 'Never received', carrying: carrying[i] || 0, s4: sv.s4, s8: sv.s8, v: sv.v, wos: sv.v ? (onh + intr) / sv.v : null, need8,
      fromStores: sent.reduce((a, x) => a + x.take, 0),
      plan: sent.map(x => `${sName(x.c)} (${store[x.c].st}): ${x.take}`).join('; '),
      senders, sale_: m['Sale Price'] === '' ? +m['Retail Price'] || 0 : +m['Sale Price'],
    });
  }

  // --- Best set of up to N sending stores (--max-senders N) ---
  // Exhaustive search over the stores that can cover any need: the set that covers the most units
  // wins; ties go to more same-state stores, then fewer stores. Pool = every same-state store plus
  // the 40 stores covering the most units on their own (keeps the search small).
  const MAXS = +(arg('--max-senders') || 0);
  let best = null; const bestByK = [];
  if (MAXS) {
    const needRows = rows.filter(r => r.need8 > 0);
    const spare = {}; // store -> array of spare per needRow
    needRows.forEach((r, j) => r.senders.forEach(x => { (spare[x.c] = spare[x.c] || new Array(needRows.length).fill(0))[j] = x.spare; }));
    const solo = c => spare[c].reduce((a, s, j) => a + Math.min(s, needRows[j].need8), 0);
    const same = c => store[c].st === store[STORE].st;
    const all = Object.keys(spare).sort((a, b) => solo(b) - solo(a));
    // --same-state: only stores in the requesting store's state (closer stores)
    const pool = process.argv.includes('--same-state') ? all.filter(same) : [...new Set([...all.filter(same), ...all.slice(0, 40)])];
    const score = set => needRows.reduce((a, r, j) => a + Math.min(r.need8, set.reduce((s, c) => s + spare[c][j], 0)), 0);
    const better = (a, b) => !b || a.units > b.units || (a.units === b.units && (a.tx > b.tx || (a.tx === b.tx && a.set.length < b.set.length)));
    const rec = (start, set) => {
      if (set.length) {
        const cand = { set: [...set], units: score(set), tx: set.filter(same).length };
        if (better(cand, best)) best = cand;
        if (better(cand, bestByK[set.length])) bestByK[set.length] = cand;
      }
      if (set.length === MAXS) return;
      for (let p = start; p < pool.length; p++) { set.push(pool[p]); rec(p + 1, set); set.pop(); }
    };
    rec(0, []);
    // Assign each item within the chosen stores: same state first, then most spare
    best.lines = [];
    needRows.forEach((r, j) => {
      let left = r.need8;
      best.set.filter(c => spare[c][j] > 0)
        .sort((a, b) => same(b) - same(a) || spare[b][j] - spare[a][j])
        .forEach(c => { const q = Math.min(left, spare[c][j]); left -= q; if (q) best.lines.push({ c, r, q }); });
      r.shortN = left;
    });
    best.needTotal = needRows.reduce((a, r) => a + r.need8, 0);
  }

  // --- Workbook ---
  const wb = new ExcelJS.Workbook();
  const hdr = ws => { ws.getRow(1).font = { bold: true }; ws.getRow(1).alignment = { wrapText: true, vertical: 'top' }; ws.views = [{ state: 'frozen', ySplit: 1 }]; ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } }; };
  const ws = wb.addWorksheet('Item review');
  ws.columns = [
    ['Style', 'style', 12], ['Item', 'i', 8], ['Description', 'desc', 36], ['Size', 'size', 6],
    ['Retail', 'retail', 8, '$#,##0.00'], ['Sale price', 'sale', 8, '$#,##0.00'], ['Markdown?', 'md', 9], ['IStatus', 'istatus', 8],
    ['HDQ DC Supply', 'hdq', 9], ['470 Ecom on-hand', 'e470', 9],
    [`${STORE} on-hand`, 'onh', 8], [`${STORE} in-transit`, 'intr', 8],
    [`${STORE} first received`, 'first', 11], ['Stores with stock', 'carrying', 8],
    [`${STORE} sales last 4 wks`, 's4', 9], [`${STORE} sales last 8 wks`, 's8', 9],
    ['Avg weekly sales', 'v', 9, '0.0'], ['Weeks of supply', 'wos', 9, '0.0'],
    ['Need to reach 8 wks', 'need8', 9], ['Available from stores', 'fromStores', 10], ['Suggested senders (spare units)', 'plan', 60],
  ].map(([header, key, width, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
  rows.forEach(r => ws.addRow(r));
  hdr(ws);
  ws.eachRow((row, n) => { if (n > 1 && row.getCell('md').value === 'Y') row.getCell('md').font = { color: { argb: 'FFC00000' }, bold: true }; });

  const cs = wb.addWorksheet('Transfer candidates');
  cs.columns = [
    ['Item', 'i', 8], ['Description', 'desc', 36], ['Store', 'name', 26], ['State', 'st', 6], ['On-hand', 'o', 8],
    ['Sales last 4 wks', 's4', 9], ['Sales last 8 wks', 's8', 9], ['Avg weekly sales', 'v', 9, '0.0'],
    ['Spare above 8 wks', 'spare', 9], ['Suggested qty', 'take', 9],
  ].map(([header, key, width, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
  cands.forEach(x => cs.addRow({ ...x, name: sName(x.c), st: store[x.c].st }));
  hdr(cs);

  if (best) {
    const bs = wb.addWorksheet(`Up to ${MAXS} senders`);
    bs.columns = [
      ['Sending store', 'name', 26], ['State', 'st', 6], ['Style', 'style', 12], ['Item', 'i', 8], ['Description', 'desc', 36],
      ['Size', 'size', 6], ['Qty to send', 'q', 9], ['Ext. value (sale price)', 'ext', 11, '$#,##0.00'],
    ].map(([header, key, width, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
    best.set.forEach(c => {
      const ls = best.lines.filter(l => l.c === c);
      ls.forEach(l => bs.addRow({ name: sName(c), st: store[c].st, style: l.r.style, i: l.r.i, desc: l.r.desc, size: l.r.size, q: l.q, ext: l.q * l.r.sale_ }));
      const t = bs.addRow({ name: `${sName(c)} total`, q: ls.reduce((a, l) => a + l.q, 0), ext: ls.reduce((a, l) => a + l.q * l.r.sale_, 0) });
      t.font = { bold: true };
    });
    const g = bs.addRow({ name: `All ${best.set.length} stores`, q: best.units, ext: best.lines.reduce((a, l) => a + l.q * l.r.sale_, 0) });
    g.font = { bold: true };
    bs.addRow({});
    bs.addRow({ name: `Covers ${best.units} of ${best.needTotal} units needed. Best coverage by number of stores: ` +
      bestByK.map((b, k) => b && `${k} = ${b.units}`).filter(Boolean).join(', ') });
    rows.filter(r => r.shortN > 0).forEach(r => bs.addRow({ name: 'Not covered', style: r.style, i: r.i, desc: r.desc, size: r.size, q: r.shortN }));
    hdr(bs);
  }

  const ns = wb.addWorksheet('Notes');
  ns.getColumn(1).width = 120;
  [
    `Request from ${sName(STORE)}, reviewed ${today}. Sales = last 4 and 8 complete weeks (${w8} to ${wkEnd}).`,
    'Item numbers found on earthboundtrading.com by the names the store sent.',
    'Avg weekly sales = the higher of the 4-week and 8-week averages (an item that sold out a few weeks ago is not understated).',
    'HDQ DC Supply = on-hand - committed - open HDQ transfer requests (negative = more committed than on-hand, nothing available). In-transit = DC deliveries and store transfers not yet received.',
    `Need to reach 8 wks = 8 weeks of ${STORE}'s sales - (on-hand + in-transit), the transfer rule for the receiving store.`,
    'Sending store keeps up to 8 weeks of its own sales; spare = on-hand above that. Same-state stores first, then most spare units.',
    '"Never received" = the item was never shipped to the store (limited distribution), so it has no sales history there.',
    'A size with no sales at the store in 8 weeks shows no need, even if sold out - check by hand.',
    'Not checked: RP min/max 999/999 blocks, and units set aside at 470 for online orders.',
  ].forEach(t => ns.addRow([t]));

  const mmddyy = `${today.slice(5, 7)}-${today.slice(8, 10)}-${today.slice(2, 4)}`;
  const file = `${OUT_DIR}\\${mmddyy} ${sName(STORE)} Restock Request Review.xlsx`;
  await wb.xlsx.writeFile(file);
  console.log(JSON.stringify(rows.map(r => ({ i: r.i, d: r.desc, sz: r.size, sale: r.sale, md: r.md, hdq: r.hdq, e470: r.e470, oh: r.onh, it: r.intr, s4: r.s4, s8: r.s8, wos: r.wos && +r.wos.toFixed(1), need8: r.need8, from: r.fromStores, plan: r.plan }))));
  if (best) {
    console.log('BEST', best.set.map(c => `${sName(c)} ${store[c].st}: ${best.lines.filter(l => l.c === c).reduce((a, l) => a + l.q, 0)}u $${best.lines.filter(l => l.c === c).reduce((a, l) => a + l.q * l.r.sale_, 0).toFixed(2)}`).join(' | '), `covers ${best.units}/${best.needTotal}`);
    console.log('BYK', bestByK.map((b, k) => b && `${k}: ${b.units} ${b.set.map(sName).join(', ')}`).filter(Boolean).join(' || '));
    console.log('SHORT', rows.filter(r => r.shortN > 0).map(r => `${r.i} ${r.desc}: ${r.shortN}`).join('; '));
    console.log('LINES', best.lines.map(l => `${l.c}|${l.r.i}|${l.q}`).join(' '));
  }
  console.log('Saved', file);
})().catch(e => { console.error(e); process.exit(1); });
