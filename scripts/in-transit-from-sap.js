// THE source for in-transit AND on-hand + in-transit per store/item - every project, question or
// inquiry, not only the weborder (Wesley, 2026-11-28). Live from SAP (HANA) + Retail Pro on-hand.
// On-hand sources: see getOnHand() below (stores = INVN_SBS_QTY_V, 470 = OITW, HDQ = OITW
// on-hand - committed - open HDQ transfer requests). In-transit rules:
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
//   4. A delivery the store already received in Retail Pro, but whose SAP receipt never posted,
//      is NOT counted (it's already in RP on-hand). Detected per delivery: RP on-hand - SAP
//      on-hand = the line's in-transit qty on >= 80% of its lines. Reported as ReceivedInRPNotSAP
//      and in a warning. This also covers same-day RP receipts waiting for the evening batch.
//   5. Store->store transfers (Wesley, 2026-11-28): every open transfer request still 'In transit'
//      (same view, Flow 'Store -> Store') counts as in-transit for the RECEIVING store until it
//      receives it. The sending store needs nothing: its RP on-hand already dropped when it sent
//      (checked 11/28 - RP is lower than SAP by the transfer qty on ~all open lines; SAP moves the
//      stock only at receipt). Rule 4 applies to transfers too.
//   6. HDQ -> 470 (and any HDQ -> store) transfers (Wesley, 2026-11-28): an open transfer request
//      from HDQ counts as in-transit for the receiving store (TransferNotReceived). SAP keeps the
//      stock in HDQ, NOT committed, until one inventory transfer moves it HDQ -> 470 in a single
//      posting (1-4 days later, no ITR stage) - so getOnHand() takes open HDQ transfer-request qty
//      off HDQ on-hand, like committed sales-order stock. Transfers FROM 470 are not counted
//      (not defined yet) - a warning shows if any are open.
//
// Not counted: 470 Ecommerce customer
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
//   node scripts/in-transit-from-sap.js --fill-grid <grid.xlsx> [--out out.xlsx]
//
//   --item / --store       filter (comma-separated); no filter = whole chain. Store HDQ allowed
//                          with --onhand
//   --onhand               add OnHand and OnHandPlusInTransit (on-hand + in-transit answers)
//   --fill-grid file.xlsx  fill a store x item grid (items col A, store codes row 1, HDQ optional)
//                          with on-hand + in-transit; input untouched, output defaults to
//                          Desktop\Claude files\<MM-DD-YY>-<name>.xlsx
//   --replenishment-items  only items in EBTAI.ItemReplenishment
//   --no-rp-check          skip the Retail Pro vs SAP received check (rule 4)
//   --no-store-transfers   leave store->store transfers out (rule 5) - e.g. to compare with the
//                          manual Stores_Qtys_and_MinMax file, which never had them
//   --detail               also list the SAP documents behind each number (sales orders /
//                          deliveries, dates)
//   --out file.csv         save the store/item rows (no file is written without it)
//   --compare              diff against StoreItemInventory.InTransitQty (manual file); writes
//                          <date>-In_Transit_SAP_vs_Manual.csv to Desktop\Claude files
//
// Module:
//   const { getInTransit } = require('./scripts/in-transit-from-sap');
//   const { rows, docs } = await getInTransit({ items: ['98113'], stores: ['390'], detail: true });
//   rows: { StoreCode, ItemCode, OrderedNotShipped, ShippedNotReceived, TransferNotReceived, InTransitQty, ReceivedInRPNotSAP }
//   docs (detail only): { Type, StoreCode, ItemCode, DocNum, DocDate, DueOrGR, Qty }
//   const oh = await getOnHand({ items, stores });   // Map "store|item" -> on-hand
//   const res = await fillGrid('in.xlsx', 'out.xlsx'); // totals, negatives, warnings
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

async function getInTransit({ items = [], stores = [], replenishmentItems = false, detail = false, rpCheck = true, storeTransfers = true } = {}) {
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
  // DC deliveries, plus transfers (rules 5 and 6) unless turned off. Transfers FROM 470 are left out.
  const flowCond = storeTransfers
    ? `("Flow" = 'HDQ -> Store' OR ("Flow" = 'Store -> Store' AND "From" <> '470'))`
    : `"Flow" = 'HDQ -> Store'`;
  const shWhere = `
    FROM REPORTUSER."SAP_XFER_BOTH_CHANNELS"
    WHERE ${flowCond} AND "Status" = 'In transit' ${shItem} ${shStore}`;

  // HANA upper-cases unquoted aliases, so aliases are quoted.
  const shLineSql = where => `SELECT "Flow" AS "Flow", "From" AS "FromStore", "To" AS "StoreCode", "Item" AS "ItemCode",
      "Shipment Doc #" AS "DocNum", "Shipment Date" AS "DocDate", "GR #" AS "GR", SUM("Qty Shipped" - "Qty Received") AS "Qty" ${where}
    GROUP BY "Flow", "From", "To", "Item", "Shipment Doc #", "Shipment Date", "GR #"`;
  // Delivery numbers and transfer-request numbers are separate series - key documents by both.
  const isXfer = l => l.Flow === 'Store -> Store';
  const docKey = l => `${isXfer(l) ? 'T' : 'D'}${l.DocNum}`;
  const [ordered, shipLines] = await Promise.all([
    hanaQuery(`SELECT o."CardCode" AS "CardCode", r."ItemCode" AS "ItemCode", SUM(r."OpenQty") AS "Qty" ${soWhere}
               GROUP BY o."CardCode", r."ItemCode"`),
    hanaQuery(shLineSql(shWhere)),
  ]);
  const warnings = [];
  if (storeTransfers) {
    const odd = await hanaQuery(`SELECT "From" AS "F", COUNT(*) AS "N", SUM("Qty Shipped" - "Qty Received") AS "Q"
        FROM REPORTUSER."SAP_XFER_BOTH_CHANNELS" WHERE "Flow" = 'Store -> Store' AND "Status" = 'In transit'
        AND "From" = '470' ${shItem} ${shStore} GROUP BY "From"`);
    for (const o of odd) warnings.push(`${Math.round(Number(o.Q))} units on open transfers from ${o.F} are NOT counted as in-transit (rule not set for ${o.F} yet)`);
  }

  // Received in Retail Pro, never posted in SAP (Wesley, 2026-11-28): SAP keeps such a delivery
  // 'In transit' forever, while the store already has the goods in RP on-hand - counting it would
  // double it. Test each delivery on ALL its lines (not only the filtered ones): if RP on-hand
  // (INVN_SBS_QTY_V) - SAP on-hand (OITW) equals the line's in-transit qty on >= 80% of lines,
  // the delivery is treated as received and not counted. Found 11/28: 462 273283, 544 272509,
  // 544 273128 at 99-100%; every other in-transit delivery was at <= 16%.
  const rpReceived = new Map(); // docKey -> { lines, matched }
  if (rpCheck && shipLines.length) {
    // Every in-transit line for the stores involved (all their deliveries, not only the filtered
    // ones), so an item on several deliveries is judged on its full in-transit picture.
    const ckStores = [...new Set(shipLines.map(l => String(l.StoreCode).trim()))];
    const all = await hanaQuery(shLineSql(`FROM REPORTUSER."SAP_XFER_BOTH_CHANNELS"
        WHERE ${flowCond} AND "Status" = 'In transit' AND "To" IN (${list(ckStores)})`));
    const ckItems = [...new Set(all.map(l => String(l.ItemCode).trim()))];
    const rp = new Map(), sap = new Map();
    for (let i = 0; i < ckItems.length; i += 1500) {
      const il = list(ckItems.slice(i, i + 1500));
      (await pool.request().query(`SELECT d.[Code #] AS sc, v.ITEM_NO AS it, SUM(v.QTY) AS q
          FROM [EBT].[dbo].[INVN_SBS_QTY_V] v JOIN [EBT].[dbo].[Store Directory] d ON d.[ID #] = v.STORE_NO
          WHERE v.ITEM_NO IN (${il}) AND d.[Code #] IN (${list(ckStores)}) GROUP BY d.[Code #], v.ITEM_NO`)).recordset
        .forEach(r => rp.set(`${String(r.sc).trim()}|${String(r.it).trim()}`, Math.round(Number(r.q) || 0)));
      (await hanaQuery(`SELECT "WhsCode" AS "S", "ItemCode" AS "I", "OnHand" AS "OH" FROM EARTHBOUND.OITW
          WHERE "ItemCode" IN (${il}) AND "WhsCode" IN (${list(ckStores)})`))
        .forEach(r => sap.set(`${r.S}|${r.I}`, Math.round(Number(r.OH))));
    }
    // A line matches when the RP - SAP gap equals the qty of some combination of that store/item's
    // in-transit lines that includes it (the store may have received 1 of 3 deliveries, or 2 of 3).
    const byKey = new Map();
    for (const l of all) {
      const k = `${String(l.StoreCode).trim()}|${String(l.ItemCode).trim()}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(l);
    }
    const matchedLines = new Set();
    for (const [k, ls] of byKey) {
      const gap = (rp.get(k) || 0) - (sap.get(k) || 0);
      if (gap <= 0) continue;
      const qs = ls.map(l => Math.round(Number(l.Qty)));
      const n = Math.min(ls.length, 10);
      for (let m = 1; m < (1 << n); m++) {
        let s = 0;
        for (let i = 0; i < n; i++) if (m >> i & 1) s += qs[i];
        if (s === gap) for (let i = 0; i < n; i++) if (m >> i & 1) matchedLines.add(ls[i]);
      }
    }
    const per = new Map();
    for (const l of all) {
      const q = Math.round(Number(l.Qty));
      const p = per.get(docKey(l)) || { lines: 0, matched: 0, store: String(l.StoreCode).trim(), date: day(l.DocDate), units: 0,
        what: isXfer(l) ? `transfer ${l.DocNum} from ${String(l.FromStore).trim()}` : `delivery ${l.DocNum}` };
      p.lines++; p.units += q;
      if (q > 0 && matchedLines.has(l)) p.matched++;
      per.set(docKey(l), p);
    }
    const asked = new Set(shipLines.map(docKey));
    for (const [dn, p] of per) if (asked.has(dn) && p.matched / p.lines >= 0.8) rpReceived.set(dn, p);
    if (rpReceived.size) warnings.push('Not counted - received in Retail Pro but never posted in SAP: ' +
      [...rpReceived].map(([, p]) => `${p.store} ${p.what} (${p.date}, ${p.units} units, ${p.matched}/${p.lines} lines)`).join('; '));
  }
  const shipped = [];
  const rpExcluded = [];
  for (const l of shipLines) (rpReceived.has(docKey(l)) ? rpExcluded : shipped).push(l);

  const map = new Map();
  const get = (s, i) => {
    const k = `${s}|${i}`;
    if (!map.has(k)) map.set(k, { StoreCode: s, ItemCode: i, OrderedNotShipped: 0, ShippedNotReceived: 0, TransferNotReceived: 0, ReceivedInRPNotSAP: 0 });
    return map.get(k);
  };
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
    get(s, String(r.ItemCode).trim())[isXfer(r) ? 'TransferNotReceived' : 'ShippedNotReceived'] += Math.round(Number(r.Qty));
  }
  for (const r of rpExcluded) get(String(r.StoreCode).trim(), String(r.ItemCode).trim()).ReceivedInRPNotSAP += Math.round(Number(r.Qty));
  if (unknownCustomers.size) warnings.push(`Skipped open orders for customers not mapped to a store: ${[...unknownCustomers].join(', ')}`);
  if (unknownStores.size) warnings.push(`Deliveries to codes not in Store Directory (kept): ${[...unknownStores].join(', ')}`);

  const rows = [...map.values()]
    .map(r => ({ ...r, InTransitQty: r.OrderedNotShipped + r.ShippedNotReceived + r.TransferNotReceived }))
    .filter(r => r.InTransitQty !== 0 || r.ReceivedInRPNotSAP !== 0)
    .sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode));

  let docs;
  if (detail) {
    const soDocs = await hanaQuery(`SELECT o."CardCode" AS "CardCode", r."ItemCode" AS "ItemCode", o."DocNum" AS "DocNum",
                   o."DocDate" AS "DocDate", o."DocDueDate" AS "Due", o."Comments" AS "Wave", SUM(r."OpenQty") AS "Qty" ${soWhere}
                 GROUP BY o."CardCode", r."ItemCode", o."DocNum", o."DocDate", o."DocDueDate", o."Comments"`);
    const shDocs = shipLines.map(r => ({ ...r, rp: rpReceived.has(docKey(r)) }));
    docs = [
      ...soDocs.filter(r => toStore(r.CardCode)).map(r => ({ Type: 'Sales order (not shipped)', StoreCode: toStore(r.CardCode),
        ItemCode: String(r.ItemCode).trim(), DocNum: r.DocNum, DocDate: day(r.DocDate), DueOrGR: `due ${day(r.Due)}${r.Wave ? ' ' + r.Wave : ''}`,
        Qty: Math.round(Number(r.Qty)) })),
      ...shDocs.map(r => ({ Type: (isXfer(r) ? `Store transfer from ${String(r.FromStore).trim()}` : 'Delivery') + (r.rp ? ' (received in RP, not in SAP - NOT counted)' : ' (not received)'), StoreCode: String(r.StoreCode).trim(), ItemCode: String(r.ItemCode).trim(),
        DocNum: r.DocNum, DocDate: day(r.DocDate), DueOrGR: r.GR ? `GR ${r.GR}` : (isXfer(r) ? 'transfer request' : ''), Qty: Math.round(Number(r.Qty)) })),
    ].filter(d => d.Qty !== 0)
      .sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode) || a.DocDate.localeCompare(b.DocDate));
  }

  return { rows, docs, warnings };
}

// On-hand per store/item, same sources as every on-hand + in-transit answer (Wesley, 2026-11-28):
//   stores  -> EBT.dbo.INVN_SBS_QTY_V (Retail Pro), summed per store/item, rounded
//   470     -> HANA OITW warehouse '470' (470's real stock isn't in INVN_SBS_QTY_V)
//   HDQ     -> OITW 'HDQ' OnHand - IsCommited - open HDQ transfer-request qty (both are already
//              counted as in-transit at the receiving stores - full on-hand would double them)
// Negative values are kept as they are. Returns Map "store|item" -> qty (only nonzero entries).
async function getOnHand({ items = [], stores = [] } = {}) {
  items = cleanCodes(items, 'item');
  stores = (stores || []).map(s => String(s).trim().toUpperCase()).filter(Boolean);
  for (const s of stores) if (s !== 'HDQ' && !/^\d+$/.test(s)) throw new Error(`Bad store "${s}"`);
  const want = s => !stores.length || stores.includes(s);
  const pool = await getPool();
  const oh = new Map();
  const chunks = items.length ? Array.from({ length: Math.ceil(items.length / 1500) }, (_, i) => items.slice(i * 1500, i * 1500 + 1500)) : [null];
  const storeNums = stores.filter(s => /^\d+$/.test(s) && s !== '470');
  for (const ch of chunks) {
    if (!stores.length || storeNums.length) {
      (await pool.request().query(`SELECT d.[Code #] AS sc, v.ITEM_NO AS it, SUM(v.QTY) AS q
          FROM [EBT].[dbo].[INVN_SBS_QTY_V] v JOIN [EBT].[dbo].[Store Directory] d ON d.[ID #] = v.STORE_NO
          WHERE d.[Code #] NOT IN ('000', '470') ${ch ? `AND v.ITEM_NO IN (${list(ch)})` : ''}
            ${storeNums.length ? `AND d.[Code #] IN (${list(storeNums)})` : ''}
          GROUP BY d.[Code #], v.ITEM_NO HAVING SUM(v.QTY) <> 0`)).recordset
        .forEach(r => { const q = Math.round(Number(r.q) || 0); if (q) oh.set(`${String(r.sc).trim()}|${String(r.it).trim()}`, q); });
    }
    const whs = ['470', 'HDQ'].filter(want);
    if (whs.length) {
      (await hanaQuery(`SELECT "WhsCode" AS "W", "ItemCode" AS "I", "OnHand" AS "OH", "IsCommited" AS "C" FROM EARTHBOUND.OITW
          WHERE "WhsCode" IN (${list(whs)}) ${ch ? `AND "ItemCode" IN (${list(ch)})` : 'AND ("OnHand" <> 0 OR "IsCommited" <> 0)'}`))
        .forEach(r => {
          const q = Math.round(r.W === 'HDQ' ? Number(r.OH) - Number(r.C) : Number(r.OH));
          if (q) oh.set(`${r.W}|${r.I}`, q);
        });
    }
    if (want('HDQ')) {
      (await hanaQuery(`SELECT "Item" AS "I", SUM("Qty Shipped" - "Qty Received") AS "Q" FROM REPORTUSER."SAP_XFER_BOTH_CHANNELS"
          WHERE "Flow" = 'Store -> Store' AND "From" = 'HDQ' AND "Status" = 'In transit' ${ch ? `AND "Item" IN (${list(ch)})` : ''}
          GROUP BY "Item"`))
        .forEach(r => {
          const k = `HDQ|${String(r.I).trim()}`, q = (oh.get(k) || 0) - Math.round(Number(r.Q));
          if (q) oh.set(k, q); else oh.delete(k);
        });
    }
  }
  return oh;
}

// Fill a store x item grid (items down column A from row 2, store codes - and optionally HDQ -
// across row 1 from column B) with on-hand + in-transit. Never touches the input file; writes
// outFile (default Desktop\Claude files\<MM-DD-YY>-<input name>.xlsx, with -2, -3... if taken).
async function fillGrid(inFile, outFile) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(inFile);
  const ws = wb.worksheets[0];
  const cols = [];
  ws.getRow(1).eachCell((c, col) => { if (col > 1) cols.push([col, String(c.value).trim().toUpperCase()]); });
  const items = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const v = ws.getCell(r, 1).value;
    if (v !== null && v !== undefined && String(v).trim() !== '') items.push([r, String(v).trim()]);
  }
  const itemCodes = [...new Set(items.map(i => i[1]))];
  const oh = await getOnHand({ items: itemCodes });
  const { rows, warnings } = await getInTransit({ items: itemCodes });
  const it = new Map(rows.map(r => [`${r.StoreCode}|${r.ItemCode}`, r]));
  const colSet = new Set(cols.map(c => c[1]));
  const t = { onHand: 0, ordered: 0, shipped: 0, transfers: 0, hdq: 0 };
  const neg = [];
  for (const [r, item] of items) {
    for (const [c, sc] of cols) {
      const k = `${sc}|${item}`, a = oh.get(k) || 0, x = it.get(k);
      const o = x ? x.OrderedNotShipped : 0, s = x ? x.ShippedNotReceived : 0, tr = x ? x.TransferNotReceived : 0;
      ws.getCell(r, c).value = a + o + s + tr;
      if (sc === 'HDQ') { t.hdq += a; continue; }
      t.onHand += a; t.ordered += o; t.shipped += s; t.transfers += tr;
      if (a + o + s + tr < 0) neg.push(`${sc}/${item}=${a + o + s + tr}`);
    }
  }
  const missed = rows.filter(r => !colSet.has(r.StoreCode));
  if (!outFile) {
    const base = `${datePrefix()}-${path.basename(inFile, path.extname(inFile))}`;
    outFile = path.join(CLAUDE_FILES, `${base}.xlsx`);
    for (let n = 2; fs.existsSync(outFile); n++) outFile = path.join(CLAUDE_FILES, `${base}-${n}.xlsx`);
  }
  if (path.resolve(outFile).toLowerCase() === path.resolve(inFile).toLowerCase()) throw new Error('Output would overwrite the input file');
  await wb.xlsx.writeFile(outFile);
  return { outFile, items: items.length, columns: cols.length, hasHDQ: colSet.has('HDQ'), ...t,
    storeTotal: t.onHand + t.ordered + t.shipped + t.transfers, negatives: neg,
    inTransitNotInGrid: missed.reduce((a, r) => a + r.InTransitQty, 0), warnings };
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

  const grid = val('--fill-grid');
  if (grid) {
    const r = await fillGrid(path.resolve(grid), val('--out') ? path.resolve(val('--out')) : null);
    console.log(`Filled ${r.items} items x ${r.columns} columns with on-hand + in-transit -> ${r.outFile}`);
    console.log(`  Stores: on-hand ${r.onHand} + ordered, not shipped ${r.ordered} + shipped, not received ${r.shipped} + store transfers ${r.transfers} = ${r.storeTotal}`);
    if (r.hasHDQ) console.log(`  HDQ (on-hand - committed - open HDQ transfers): ${r.hdq}`);
    if (r.inTransitNotInGrid) console.log(`  In-transit to stores not in the grid (left out): ${r.inTransitNotInGrid}`);
    if (r.negatives.length) console.log(`  ${r.negatives.length} negative cells (kept): ${r.negatives.slice(0, 30).join(', ')}${r.negatives.length > 30 ? ' ...' : ''}`);
    for (const w of r.warnings) console.warn('WARNING: ' + w);
    return;
  }

  const storeArg = split(val('--store')).map(s => s.trim().toUpperCase());
  const { rows, docs, warnings } = await getInTransit({
    items: split(val('--item')), stores: storeArg.filter(s => s !== 'HDQ'),
    replenishmentItems: args.includes('--replenishment-items'), detail: args.includes('--detail'), rpCheck: !args.includes('--no-rp-check'), storeTransfers: !args.includes('--no-store-transfers'),
  });
  if (storeArg.length && storeArg.every(s => s === 'HDQ')) rows.length = 0;

  if (args.includes('--onhand')) {
    const oh = await getOnHand({ items: split(val('--item')), stores: storeArg });
    const byKey = new Map(rows.map(r => [`${r.StoreCode}|${r.ItemCode}`, r]));
    for (const [k, q] of oh) {
      if (!byKey.has(k)) {
        const [StoreCode, ItemCode] = k.split('|');
        const r = { StoreCode, ItemCode, OrderedNotShipped: 0, ShippedNotReceived: 0, TransferNotReceived: 0, ReceivedInRPNotSAP: 0, InTransitQty: 0 };
        byKey.set(k, r); rows.push(r);
      }
    }
    for (const r of rows) { r.OnHand = oh.get(`${r.StoreCode}|${r.ItemCode}`) || 0; r.OnHandPlusInTransit = r.OnHand + r.InTransitQty; }
    rows.sort((a, b) => a.StoreCode.localeCompare(b.StoreCode) || Number(a.ItemCode) - Number(b.ItemCode));
  }

  const sum = k => rows.reduce((a, r) => a + (r[k] || 0), 0);
  console.log(`${args.includes('--onhand') ? 'On-hand + in-transit' : 'In-transit'} from SAP as of ${new Date().toLocaleString()}`);
  if (args.includes('--onhand')) console.log(`  On-hand:               ${sum('OnHand')}${storeArg.includes('HDQ') || !storeArg.length ? ' (HDQ = on-hand - committed - open HDQ transfers)' : ''}`);
  console.log(`  Ordered, not shipped:  ${sum('OrderedNotShipped')}`);
  console.log(`  Shipped, not received: ${sum('ShippedNotReceived')}`);
  console.log(`  Store transfers, not received: ${sum('TransferNotReceived')}`);
  if (rows.some(r => r.ReceivedInRPNotSAP)) console.log(`  (not counted - received in RP, not in SAP: ${sum('ReceivedInRPNotSAP')})`);
  console.log(`  Total in-transit:      ${sum('InTransitQty')} units, ${rows.length} store/item rows, ${new Set(rows.map(r => r.StoreCode)).size} stores`);
  if (args.includes('--onhand')) console.log(`  On-hand + in-transit:  ${sum('OnHandPlusInTransit')}`);
  for (const w of warnings) console.warn('WARNING: ' + w);
  if (rows.length && rows.length <= 200) console.table(rows);
  else if (rows.length) console.log(`(${rows.length} rows - not printed; use --item/--store to narrow, or --out to save)`);
  if (docs) {
    if (docs.length <= 300) console.table(docs);
    else console.log(`(${docs.length} document lines - narrow with --item/--store to list them)`);
  }

  const out = val('--out');
  if (out) {
    writeCsv(path.resolve(out), ['StoreCode', 'ItemCode', ...(args.includes('--onhand') ? ['OnHand'] : []), 'OrderedNotShipped',
      'ShippedNotReceived', 'TransferNotReceived', 'InTransitQty', ...(args.includes('--onhand') ? ['OnHandPlusInTransit'] : []), 'ReceivedInRPNotSAP'], rows);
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

module.exports = { getInTransit, getOnHand, fillGrid };

if (require.main === module) {
  cli()
    .catch(e => { console.error(e.message || e); process.exitCode = 1; })
    .finally(async () => { await closeHana(); process.exit(); });
}
