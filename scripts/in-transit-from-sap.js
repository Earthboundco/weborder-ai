// In-transit qty per store/item, built live from SAP (HANA). Wesley's rule set, 2026-11-28:
//
//   1. Ordered, not shipped: open qty on OPEN lines of OPEN, non-cancelled store sales orders
//      (ORDR/RDR1, ship-from HDQ) that have NO delivery yet. The stock is still at the DC but is
//      committed there (so it's already out of DC Supply = on-hand - committed) and is on its way.
//   2. Shipped, not received: every DC->store delivery line still in transit, whatever its sales
//      order's status - REPORTUSER."SAP_XFER_BOTH_CHANNELS", Flow 'HDQ -> Store', Status
//      'In transit' (validated 2026-11-28 against the 11/21 manual file, see data-sources.md).
//      Qty = Qty Shipped - Qty Received.
//   3. Open lines left on a sales order that already has a delivery are NOT counted - they are
//      mostly short-picks that may never ship.
//
// Not counted: store->store transfers (not part of the manual in-transit), 470 Ecommerce customer
// orders (C00470, shipped from warehouse 470 to web customers - not stock going to a store).
// Caveat: store receipts post to SAP in an evening batch (~9pm), so a store that received in
// Retail Pro earlier today still shows the delivery as in transit.
//
// Read-only. Does NOT touch StoreItemInventory - the weekly run still uses the manual file
// (Wesley, 2026-11-28).
//
// Usage: node scripts/in-transit-from-sap.js [--replenishment-items] [--compare] [--out file.csv]
//   --replenishment-items  only items in EBTAI.ItemReplenishment (this week's item list)
//   --compare              compare to StoreItemInventory.InTransitQty (the manual file) and
//                          write a <date>-In_Transit_SAP_vs_Manual.csv of the differences
// Default output: Claude_results/<MM-DD-YY>-In_Transit_from_SAP.csv
//   StoreCode, ItemCode, OrderedNotShipped, ShippedNotReceived, InTransitQty
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { getPool } = require('../db');
const { hanaQuery, closeHana } = require('../hana');

const args = process.argv.slice(2);
const flag = f => args.includes(f);
const outIdx = args.indexOf('--out');

function datePrefix() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}-${String(d.getFullYear()).slice(2)}`;
}

function writeCsv(file, headers, rows) {
  const esc = v => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  fs.writeFileSync(file, [headers.join(','), ...rows.map(r => headers.map(h => esc(r[h])).join(','))].join('\r\n') + '\r\n', 'utf8');
}

async function main() {
  const pool = await getPool();

  let itemFilter = '';
  if (flag('--replenishment-items')) {
    const items = (await pool.request().query('SELECT DISTINCT ItemCode FROM ItemReplenishment')).recordset
      .map(r => String(r.ItemCode).trim()).filter(s => /^\d+$/.test(s));
    if (!items.length) throw new Error('ItemReplenishment is empty');
    itemFilter = items.map(i => `'${i}'`).join(',');
    console.log(`Restricting to ${items.length} items in ItemReplenishment.`);
  }

  const stores = new Set((await pool.request().query('SELECT [Code #] AS c FROM [EBT].[dbo].[Store Directory]')).recordset
    .map(r => String(r.c).trim()));

  // 1. Ordered, not shipped. HANA upper-cases unquoted aliases, so aliases are quoted.
  const ordered = await hanaQuery(`
    SELECT o."CardCode" AS "CardCode", r."ItemCode" AS "ItemCode", SUM(r."OpenQty") AS "Qty"
    FROM EARTHBOUND.ORDR o
    JOIN EARTHBOUND.RDR1 r ON r."DocEntry" = o."DocEntry" AND r."LineStatus" = 'O'
    WHERE o."DocStatus" = 'O' AND o."CANCELED" = 'N'
      AND r."WhsCode" = 'HDQ' AND o."CardCode" <> 'C00470'
      AND NOT EXISTS (SELECT 1 FROM EARTHBOUND.DLN1 d WHERE d."BaseType" = 17 AND d."BaseEntry" = o."DocEntry")
      ${itemFilter ? `AND r."ItemCode" IN (${itemFilter})` : ''}
    GROUP BY o."CardCode", r."ItemCode"`);

  // 2. Shipped, not received.
  const shipped = await hanaQuery(`
    SELECT "To" AS "StoreCode", "Item" AS "ItemCode", SUM("Qty Shipped" - "Qty Received") AS "Qty"
    FROM REPORTUSER."SAP_XFER_BOTH_CHANNELS"
    WHERE "Flow" = 'HDQ -> Store' AND "Status" = 'In transit'
      ${itemFilter ? `AND "Item" IN (${itemFilter})` : ''}
    GROUP BY "To", "Item"`);

  const map = new Map();
  const get = (s, i) => {
    const k = `${s}|${i}`;
    if (!map.has(k)) map.set(k, { StoreCode: s, ItemCode: i, OrderedNotShipped: 0, ShippedNotReceived: 0 });
    return map.get(k);
  };
  const unknownCustomers = new Set();
  for (const r of ordered) {
    const m = /^C00(\d{3})$/.exec(String(r.CardCode).trim());
    if (!m || !stores.has(m[1])) { unknownCustomers.add(r.CardCode); continue; }
    get(m[1], String(r.ItemCode).trim()).OrderedNotShipped += Math.round(Number(r.Qty));
  }
  const unknownStores = new Set();
  for (const r of shipped) {
    const s = String(r.StoreCode).trim();
    if (!stores.has(s)) unknownStores.add(s);
    get(s, String(r.ItemCode).trim()).ShippedNotReceived += Math.round(Number(r.Qty));
  }

  const rows = [...map.values()]
    .map(r => ({ ...r, InTransitQty: r.OrderedNotShipped + r.ShippedNotReceived }))
    .filter(r => r.InTransitQty !== 0)
    .sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode));

  const resultsDir = path.join(__dirname, '..', 'Claude_results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const out = outIdx !== -1 ? path.resolve(args[outIdx + 1]) : path.join(resultsDir, `${datePrefix()}-In_Transit_from_SAP.csv`);
  writeCsv(out, ['StoreCode', 'ItemCode', 'OrderedNotShipped', 'ShippedNotReceived', 'InTransitQty'], rows);

  const sum = k => rows.reduce((a, r) => a + r[k], 0);
  console.log(`Ordered, not shipped:  ${sum('OrderedNotShipped')} units`);
  console.log(`Shipped, not received: ${sum('ShippedNotReceived')} units`);
  console.log(`Total in-transit:      ${sum('InTransitQty')} units, ${rows.length} store/item rows, ${new Set(rows.map(r => r.StoreCode)).size} stores`);
  if (unknownCustomers.size) console.warn(`WARNING: skipped open orders for customers not mapped to a store: ${[...unknownCustomers].join(', ')}`);
  if (unknownStores.size) console.warn(`WARNING: deliveries to codes not in Store Directory (kept): ${[...unknownStores].join(', ')}`);
  console.log(`Wrote ${out}`);

  if (flag('--compare')) {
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
    const cmpOut = path.join(resultsDir, `${datePrefix()}-In_Transit_SAP_vs_Manual.csv`);
    writeCsv(cmpOut, ['StoreCode', 'ItemCode', 'ManualInTransit', 'SAPInTransit', 'Difference', 'OrderedNotShipped', 'ShippedNotReceived'], diffs);
    console.log(`Compare vs StoreItemInventory (manual, ${manualItems.size} items): ${same} of ${keys.size} store/item rows equal, ${diffs.length} differ -> ${cmpOut}`);
  }
}

main()
  .catch(e => { console.error(e); process.exitCode = 1; })
  .finally(async () => { await closeHana(); process.exit(); });
