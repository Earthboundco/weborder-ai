// THE source for in-transit qty per store/item - any in-transit question, not only the weborder
// (Wesley, 2026-11-28). Live from SAP (HANA). Wesley's rules:
//
//   1. Ordered, not shipped: open qty on OPEN lines of OPEN, non-cancelled store sales orders
//      (ORDR/RDR1, ship-from HDQ, customer C00 + store code) that have NO delivery yet. The stock
//      is still at the DC but committed there (already out of DC Supply = on-hand - committed).
//   2. Shipped, not received: every DC->store delivery line still in transit, whatever its sales
//      order's status - REPORTUSER."SAP_XFER_BOTH_CHANNELS", Flow 'HDQ -> Store', Status
//      'In transit' (validated 2026-11-28 against the 11/21 manual file, see data-sources.md).
//      Qty = Qty Shipped - Qty Received.
//   3. Open lines left on a sales order that already has a delivery are NOT counted - mostly
//      short-picks that may never ship.
//
// Not counted: store->store transfers (not part of the manual in-transit), 470 Ecommerce customer
// orders (C00470 - web orders shipped from warehouse 470, not stock going to a store).
// Caveat: store receipts post to SAP in an evening batch (~9pm, date only), so a store that
// received in Retail Pro earlier today still shows the delivery as in transit.
//
// Read-only; never writes to the database. The weekly run still takes InTransitQty from the manual
// Stores_Qtys_and_MinMax file (Wesley, 2026-11-28).
//
// CLI:
//   node scripts/in-transit-from-sap.js [--item 98113,98114] [--store 390,462]
//        [--replenishment-items] [--detail] [--out file.csv] [--compare]
//   --item / --store       filter (comma-separated); no filter = whole chain
//   --replenishment-items  only items in EBTAI.ItemReplenishment
//   --detail               also list the SAP documents behind each number (sales orders /
//                          deliveries, dates)
//   --out file.csv         save the store/item rows (no file is written without it)
//   --compare              diff against StoreItemInventory.InTransitQty (manual file); writes
//                          <date>-In_Transit_SAP_vs_Manual.csv to Desktop\Claude files
//
// Module:
//   const { getInTransit } = require('./scripts/in-transit-from-sap');
//   const { rows, docs } = await getInTransit({ items: ['98113'], stores: ['390'], detail: true });
//   rows: { StoreCode, ItemCode, OrderedNotShipped, ShippedNotReceived, InTransitQty }
//   docs (detail only): { Type, StoreCode, ItemCode, DocNum, DocDate, DueOrGR, Qty }
//   Caller closes the connections (closeHana() from hana.js).
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { getPool } = require('../db');
const { hanaQuery, closeHana } = require('../hana');

const CLAUDE_FILES = 'C:/Users/wesley/OneDrive - Earthbound Trading Company/Desktop/Claude files';

const list = vals => vals.map(v => `'${v}'`).join(',');
const day = v => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : '');

function cleanCodes(vals, what) {
  const out = (vals || []).map(v => String(v).trim()).filter(Boolean);
  for (const v of out) if (!/^\d+$/.test(v)) throw new Error(`Bad ${what} "${v}" - digits only`);
  return out;
}

async function getInTransit({ items = [], stores = [], replenishmentItems = false, detail = false } = {}) {
  items = cleanCodes(items, 'item');
  stores = cleanCodes(stores, 'store');
  const pool = await getPool();

  if (replenishmentItems) {
    const rep = (await pool.request().query('SELECT DISTINCT ItemCode FROM ItemReplenishment')).recordset
      .map(r => String(r.ItemCode).trim()).filter(s => /^\d+$/.test(s));
    if (!rep.length) throw new Error('ItemReplenishment is empty');
    items = items.length ? items.filter(i => rep.includes(i)) : rep;
  }

  const storeDir = new Set((await pool.request().query('SELECT [Code #] AS c FROM [EBT].[dbo].[Store Directory]')).recordset
    .map(r => String(r.c).trim()));

  const soItem = items.length ? `AND r."ItemCode" IN (${list(items)})` : '';
  const soStore = stores.length ? `AND o."CardCode" IN (${list(stores.map(s => 'C00' + s))})` : '';
  const shItem = items.length ? `AND "Item" IN (${list(items)})` : '';
  const shStore = stores.length ? `AND "To" IN (${list(stores)})` : '';
  const soWhere = `
    FROM EARTHBOUND.ORDR o
    JOIN EARTHBOUND.RDR1 r ON r."DocEntry" = o."DocEntry" AND r."LineStatus" = 'O'
    WHERE o."DocStatus" = 'O' AND o."CANCELED" = 'N'
      AND r."WhsCode" = 'HDQ' AND o."CardCode" <> 'C00470'
      AND NOT EXISTS (SELECT 1 FROM EARTHBOUND.DLN1 d WHERE d."BaseType" = 17 AND d."BaseEntry" = o."DocEntry")
      ${soItem} ${soStore}`;
  const shWhere = `
    FROM REPORTUSER."SAP_XFER_BOTH_CHANNELS"
    WHERE "Flow" = 'HDQ -> Store' AND "Status" = 'In transit' ${shItem} ${shStore}`;

  // HANA upper-cases unquoted aliases, so aliases are quoted.
  const [ordered, shipped] = await Promise.all([
    hanaQuery(`SELECT o."CardCode" AS "CardCode", r."ItemCode" AS "ItemCode", SUM(r."OpenQty") AS "Qty" ${soWhere}
               GROUP BY o."CardCode", r."ItemCode"`),
    hanaQuery(`SELECT "To" AS "StoreCode", "Item" AS "ItemCode", SUM("Qty Shipped" - "Qty Received") AS "Qty" ${shWhere}
               GROUP BY "To", "Item"`),
  ]);

  const map = new Map();
  const get = (s, i) => {
    const k = `${s}|${i}`;
    if (!map.has(k)) map.set(k, { StoreCode: s, ItemCode: i, OrderedNotShipped: 0, ShippedNotReceived: 0 });
    return map.get(k);
  };
  const warnings = [];
  const toStore = cc => { const m = /^C00(\d{3})$/.exec(String(cc).trim()); return m && storeDir.has(m[1]) ? m[1] : null; };
  const unknownCustomers = new Set();
  for (const r of ordered) {
    const s = toStore(r.CardCode);
    if (!s) { unknownCustomers.add(r.CardCode); continue; }
    get(s, String(r.ItemCode).trim()).OrderedNotShipped += Math.round(Number(r.Qty));
  }
  const unknownStores = new Set();
  for (const r of shipped) {
    const s = String(r.StoreCode).trim();
    if (!storeDir.has(s)) unknownStores.add(s);
    get(s, String(r.ItemCode).trim()).ShippedNotReceived += Math.round(Number(r.Qty));
  }
  if (unknownCustomers.size) warnings.push(`Skipped open orders for customers not mapped to a store: ${[...unknownCustomers].join(', ')}`);
  if (unknownStores.size) warnings.push(`Deliveries to codes not in Store Directory (kept): ${[...unknownStores].join(', ')}`);

  const rows = [...map.values()]
    .map(r => ({ ...r, InTransitQty: r.OrderedNotShipped + r.ShippedNotReceived }))
    .filter(r => r.InTransitQty !== 0)
    .sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode));

  let docs;
  if (detail) {
    const [soDocs, shDocs] = await Promise.all([
      hanaQuery(`SELECT o."CardCode" AS "CardCode", r."ItemCode" AS "ItemCode", o."DocNum" AS "DocNum",
                   o."DocDate" AS "DocDate", o."DocDueDate" AS "Due", o."Comments" AS "Wave", SUM(r."OpenQty") AS "Qty" ${soWhere}
                 GROUP BY o."CardCode", r."ItemCode", o."DocNum", o."DocDate", o."DocDueDate", o."Comments"`),
      hanaQuery(`SELECT "To" AS "StoreCode", "Item" AS "ItemCode", "Shipment Doc #" AS "DocNum", "Shipment Date" AS "DocDate",
                   "GR #" AS "GR", SUM("Qty Shipped" - "Qty Received") AS "Qty" ${shWhere}
                 GROUP BY "To", "Item", "Shipment Doc #", "Shipment Date", "GR #"`),
    ]);
    docs = [
      ...soDocs.filter(r => toStore(r.CardCode)).map(r => ({ Type: 'Sales order (not shipped)', StoreCode: toStore(r.CardCode),
        ItemCode: String(r.ItemCode).trim(), DocNum: r.DocNum, DocDate: day(r.DocDate), DueOrGR: `due ${day(r.Due)}${r.Wave ? ' ' + r.Wave : ''}`,
        Qty: Math.round(Number(r.Qty)) })),
      ...shDocs.map(r => ({ Type: 'Delivery (not received)', StoreCode: String(r.StoreCode).trim(), ItemCode: String(r.ItemCode).trim(),
        DocNum: r.DocNum, DocDate: day(r.DocDate), DueOrGR: r.GR ? `GR ${r.GR}` : '', Qty: Math.round(Number(r.Qty)) })),
    ].filter(d => d.Qty !== 0)
      .sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode) || a.DocDate.localeCompare(b.DocDate));
  }

  return { rows, docs, warnings };
}

function writeCsv(file, headers, rows) {
  const esc = v => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  fs.writeFileSync(file, [headers.join(','), ...rows.map(r => headers.map(h => esc(r[h])).join(','))].join('\r\n') + '\r\n', 'utf8');
}

function datePrefix() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}-${String(d.getFullYear()).slice(2)}`;
}

async function cli() {
  const args = process.argv.slice(2);
  const val = f => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };
  const split = v => (v ? v.split(',') : []);
  const { rows, docs, warnings } = await getInTransit({
    items: split(val('--item')), stores: split(val('--store')),
    replenishmentItems: args.includes('--replenishment-items'), detail: args.includes('--detail'),
  });

  const sum = k => rows.reduce((a, r) => a + r[k], 0);
  console.log(`In-transit from SAP as of ${new Date().toLocaleString()}`);
  console.log(`  Ordered, not shipped:  ${sum('OrderedNotShipped')}`);
  console.log(`  Shipped, not received: ${sum('ShippedNotReceived')}`);
  console.log(`  Total in-transit:      ${sum('InTransitQty')} units, ${rows.length} store/item rows, ${new Set(rows.map(r => r.StoreCode)).size} stores`);
  for (const w of warnings) console.warn('WARNING: ' + w);
  if (rows.length && rows.length <= 200) console.table(rows);
  else if (rows.length) console.log(`(${rows.length} rows - not printed; use --item/--store to narrow, or --out to save)`);
  if (docs) {
    if (docs.length <= 300) console.table(docs);
    else console.log(`(${docs.length} document lines - narrow with --item/--store to list them)`);
  }

  const out = val('--out');
  if (out) {
    writeCsv(path.resolve(out), ['StoreCode', 'ItemCode', 'OrderedNotShipped', 'ShippedNotReceived', 'InTransitQty'], rows);
    console.log(`Wrote ${path.resolve(out)}`);
  }

  if (args.includes('--compare')) {
    const pool = await getPool();
    const man = (await pool.request().query('SELECT StoreCode, ItemCode, InTransitQty FROM StoreItemInventory')).recordset;
    const manualItems = new Set(man.map(r => String(r.ItemCode).trim()));
    const M = new Map(man.map(r => [`${String(r.StoreCode).trim()}|${String(r.ItemCode).trim()}`, Math.round(Number(r.InTransitQty) || 0)]));
    const S = new Map(rows.filter(r => manualItems.has(r.ItemCode)).map(r => [`${r.StoreCode}|${r.ItemCode}`, r]));
    const keys = new Set([...S.keys(), ...[...M].filter(([, q]) => q).map(([k]) => k)]);
    const diffs = [];
    let same = 0;
    for (const k of keys) {
      const s = S.get(k), sq = s ? s.InTransitQty : 0, mq = M.get(k) || 0;
      if (sq === mq) { same++; continue; }
      const [StoreCode, ItemCode] = k.split('|');
      diffs.push({ StoreCode, ItemCode, ManualInTransit: mq, SAPInTransit: sq, Difference: sq - mq,
        OrderedNotShipped: s ? s.OrderedNotShipped : 0, ShippedNotReceived: s ? s.ShippedNotReceived : 0 });
    }
    diffs.sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode));
    const cmpOut = path.join(CLAUDE_FILES, `${datePrefix()}-In_Transit_SAP_vs_Manual.csv`);
    writeCsv(cmpOut, ['StoreCode', 'ItemCode', 'ManualInTransit', 'SAPInTransit', 'Difference', 'OrderedNotShipped', 'ShippedNotReceived'], diffs);
    console.log(`Compare vs StoreItemInventory (manual, ${manualItems.size} items): ${same} of ${keys.size} store/item rows equal, ${diffs.length} differ -> ${cmpOut}`);
  }
}

module.exports = { getInTransit };

if (require.main === module) {
  cli()
    .catch(e => { console.error(e.message || e); process.exitCode = 1; })
    .finally(async () => { await closeHana(); process.exit(); });
}
