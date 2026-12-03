// Weekly "Inventory in Warehouse Report" (Wesley, 2026-12-03): one tab "DC_Qty" listing every item with
// DC Supply > 0 in SAP, split into three groups. Live from SAP HANA, read-only.
//
//   DC Supply = HDQ OnHand - IsCommited (EARTHBOUND.OITW, WhsCode 'HDQ'); Cost = item-master Cost (SAP_Item_Information.ItemCost; Wesley 2026-12-03, not HDQ avg).
//   Item fields from REPORTUSER.SAP_Item_Information (Department = first 2 letters of the DCS, Price = sale price).
//   Department "Not Retail" is left out; any department other than the six retail ones is reported.
//   Groups: Weborder=Y & Web View=Active -> "Replenishment items"; N & Active -> "Loose incense sticks";
//           N & Inactive -> "On hold for future allocation". Items in no group are reported and left out.
//   Sort in each group: Department, DCS, Item.
//   On-hold check (column P): an on-hold item is "ok" if it was never delivered from HDQ to a retail store
//   (ODLN/DLN1, WhsCode HDQ, customer C00<store>, not C00470 Ecommerce, not canceled) or if its first-ever
//   such delivery was created this week (Sun-Sat of the run date). Otherwise "To be checked" (red, white font).
//   Note: SAP delivery history starts 2022-03 (SAP go-live); deliveries before that are not seen.
//
// Format comes from template.xlsx (Wesley's 12-03-26 file): rows 1-7 (title, counts, labels, check cells,
// conditional formatting, first header), column widths, zoom, freeze pane, autofilter are kept as is.
//
// Usage: node "scripts/Inventory in Warehouse Report/build-inventory-in-warehouse-report.js" [--date YYYY-MM-DD] [--out <file.xlsx>]
// Default output: Desktop\Claude files\<MM-DD-YY> Inventory in Warehouse Report.xlsx
const os = require('os');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { hanaQuery, closeHana } = require('../../hana');

const TEMPLATE = path.join(__dirname, 'template.xlsx');
const OUT_DIR = path.join(os.homedir(), 'OneDrive - Earthbound Trading Company', 'Desktop', 'Claude files');
const RETAIL_DEPTS = ['Accessory', 'Aroma and Spa', 'Clothing', 'HomeDecor', 'Impulse', 'Jewelry'];
const GROUPS = [
  { key: 'Y|Active', title: 'Replenishment items:', fill: 'FF00B050', font: 'FFFFFFFF' },
  { key: 'N|Active', title: 'Loose incense sticks:', fill: 'FF366092', font: 'FFFFFFFF' },
  { key: 'N|Inactive', title: 'On hold for future allocation:', fill: 'FFFF9999', font: 'FF000000' },
];
const HEADERS = ['Department', 'DCS', 'Item', 'Description', 'Case qty', 'DC Supply', 'Cost', 'Price', 'Launch Code',
  'IStatus', 'EBT Store', 'EBT Markdown', 'Weborder', 'Web View', 'Status'];
const FIRST_COL = 2; // column B
const MONEY = '"$"#,##0.00_);[Red]("$"#,##0.00)';
const CENTER = new Set(['Case qty', 'DC Supply', 'Cost', 'Price', 'EBT Store', 'EBT Markdown', 'Weborder', 'Web View', 'Status']);

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const blank = v => (v === null || v === undefined || String(v).trim() === '' ? '(blank)' : String(v).trim());
const num = v => (v === null || v === undefined || v === '' ? null : Math.round(Number(v) * 10000) / 10000);
const itemVal = c => (/^\d+$/.test(c) ? Number(c) : c);

function parseArgs(argv) {
  const a = { date: new Date(), out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--date') { const [y, m, d] = argv[++i].split('-').map(Number); a.date = new Date(y, m - 1, d); }
    else if (argv[i] === '--out') a.out = argv[++i];
    else { console.error(`Unknown argument: ${argv[i]}`); process.exit(1); }
  }
  return a;
}

async function loadItems() {
  return hanaQuery(`
    SELECT w."ItemCode" AS "Item", w."OnHand" - w."IsCommited" AS "DCSupply", i."ItemCost" AS "Cost",
           i."DEPTCODE" AS "Dept", i."DCS_CODE" AS "DCS", i."ITEMDESCRIPTION" AS "Description",
           i."RP_CASEQTY" AS "CaseQty", i."CurrentPrice" AS "Price", i."LAUNCH_CODE" AS "LaunchCode",
           i."ISTATUS" AS "IStatus", i."EBT_STR" AS "EBTStore", i."EBTMARKDOWNFLAG" AS "EBTMarkdown",
           i."WEBORDER" AS "Weborder", i."WEBVIEW" AS "WebView"
    FROM EARTHBOUND.OITW w
    LEFT JOIN REPORTUSER."SAP_Item_Information" i ON i."ITEMNUMBER" = w."ItemCode"
    WHERE w."WhsCode" = 'HDQ' AND w."OnHand" - w."IsCommited" > 0`);
}

// First-ever HDQ -> retail store delivery (creation date) per item; items never delivered are absent.
async function firstStoreDelivery(items) {
  const res = new Map();
  for (let i = 0; i < items.length; i += 500) {
    const chunk = items.slice(i, i + 500);
    const rows = await hanaQuery(`
      SELECT l."ItemCode" AS "Item", MIN(o."CreateDate") AS "First", COUNT(DISTINCT o."DocEntry") AS "Docs"
      FROM EARTHBOUND.ODLN o JOIN EARTHBOUND.DLN1 l ON l."DocEntry" = o."DocEntry"
      WHERE l."WhsCode" = 'HDQ' AND o."CardCode" LIKE 'C00%' AND o."CardCode" <> 'C00470' AND o."CANCELED" = 'N'
        AND l."ItemCode" IN (${chunk.map(() => '?').join(',')})
      GROUP BY l."ItemCode"`, chunk);
    for (const r of rows) res.set(String(r.Item).trim(), { first: String(r.First).slice(0, 10), docs: Number(r.Docs) });
  }
  return res;
}

function styleRow(row, src) {
  row.height = src.height;
  for (let c = 1; c <= 17; c++) row.getCell(c).style = JSON.parse(JSON.stringify(src.getCell(c).style || {}));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const d = args.date;
  const mmddyy = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${String(d.getFullYear()).slice(2)}`;
  const out = args.out || path.join(OUT_DIR, `${mmddyy.replace(/\//g, '-')} Inventory in Warehouse Report.xlsx`);
  const weekStart = new Date(d); weekStart.setDate(d.getDate() - d.getDay());
  const weekEnd = new Date(weekStart); weekEnd.setDate(weekStart.getDate() + 6);
  const ws0 = ymd(weekStart), we0 = ymd(weekEnd);

  const raw = await loadItems();
  const report = { otherDepts: [], noGroup: [], notInItemMaster: [] };
  const groups = new Map(GROUPS.map(g => [g.key, []]));
  for (const r of raw) {
    const item = String(r.Item).trim();
    if (r.Dept === null || r.Dept === undefined) { report.notInItemMaster.push(item); continue; }
    const dept = String(r.Dept).trim();
    if (dept === 'Not Retail') continue;
    const rec = {
      deptName: dept, dept: String(r.DCS || '').trim().slice(0, 2), dcs: String(r.DCS || '').trim(), item,
      desc: String(r.Description || '').trim(), caseQty: num(r.CaseQty), dcSupply: num(r.DCSupply), cost: num(r.Cost),
      price: num(r.Price), launch: blank(r.LaunchCode), istatus: blank(r.IStatus), ebtStore: blank(r.EBTStore),
      ebtMd: blank(r.EBTMarkdown), weborder: blank(r.Weborder), webView: blank(r.WebView), status: 'ok',
    };
    if (!RETAIL_DEPTS.includes(dept)) report.otherDepts.push(rec);
    const g = groups.get(`${rec.weborder}|${rec.webView}`);
    if (g) g.push(rec); else report.noGroup.push(rec);
  }
  const cmp = (a, b) => a.dept.localeCompare(b.dept) || a.dcs.localeCompare(b.dcs)
    || (Number(a.item) - Number(b.item)) || a.item.localeCompare(b.item);
  for (const list of groups.values()) list.sort(cmp);

  // On-hold check
  const onHold = groups.get('N|Inactive');
  const deliv = await firstStoreDelivery(onHold.map(r => r.item));
  const toCheck = [];
  for (const r of onHold) {
    const f = deliv.get(r.item);
    if (!f) r.why = 'never delivered to a store';
    else if (f.first >= ws0 && f.first <= we0) r.why = `first store delivery created ${f.first} (this week)`;
    else { r.status = 'To be checked'; r.why = `first store delivery ${f.first}, ${f.docs} delivery doc(s)`; toCheck.push(r); }
  }

  // Workbook from the template
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(TEMPLATE);
  const ws = wb.getWorksheet('DC_Qty');
  const tplTitle = ws.getRow(6), tplHeader = ws.getRow(7), tplData = ws.getRow(8);
  const saved = { title: { height: tplTitle.height, cells: [] }, header: { height: tplHeader.height, cells: [] },
    data: { height: tplData.height, cells: [] } };
  for (const [k, row] of [['title', tplTitle], ['header', tplHeader], ['data', tplData]]) {
    for (let c = 1; c <= 17; c++) saved[k].cells[c] = JSON.parse(JSON.stringify(row.getCell(c).style || {}));
  }
  const src = k => ({ height: saved[k].height, getCell: c => ({ style: saved[k].cells[c] }) });
  const blankStyle = { height: undefined, getCell: () => ({ style: {} }) };
  for (let r = ws.rowCount; r >= 6; r--) {
    const row = ws.getRow(r);
    for (let c = 1; c <= 17; c++) { row.getCell(c).value = null; row.getCell(c).style = {}; }
    row.height = undefined;
  }

  ws.getCell('B1').value = `DC stock summary as of ${mmddyy}`;
  let r = 6;
  GROUPS.forEach((g, gi) => {
    if (gi > 0) { styleRow(ws.getRow(r), blankStyle); r++; }
    const t = ws.getRow(r); styleRow(t, src('title')); t.getCell(FIRST_COL).value = g.title; r++;
    const h = ws.getRow(r); styleRow(h, src('header'));
    HEADERS.forEach((name, i) => {
      const cell = h.getCell(FIRST_COL + i);
      cell.value = name;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: g.fill }, bgColor: { indexed: 64 } };
      cell.font = { bold: true, size: 11, color: { argb: g.font }, name: 'Calibri', family: 2, scheme: 'minor' };
      // headers of the centered columns are centered too (Wesley, 2026-12-03); the others stay left
      cell.alignment = { horizontal: CENTER.has(name) ? 'center' : 'left', vertical: 'middle', wrapText: true };
    });
    r++;
    for (const rec of groups.get(g.key)) {
      const row = ws.getRow(r); styleRow(row, src('data'));
      const vals = [rec.dept, rec.dcs, itemVal(rec.item), rec.desc, rec.caseQty, rec.dcSupply, rec.cost, rec.price,
        rec.launch, rec.istatus, rec.ebtStore, rec.ebtMd, rec.weborder, rec.webView, rec.status];
      vals.forEach((v, i) => { row.getCell(FIRST_COL + i).value = v; });
      row.getCell(8).numFmt = MONEY; row.getCell(9).numFmt = MONEY;
      if (rec.status === 'To be checked') {
        const p = row.getCell(16);
        p.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' }, bgColor: { indexed: 64 } };
        p.font = { size: 11, color: { argb: 'FFFFFFFF' }, name: 'Calibri', family: 2, scheme: 'minor' };
      }
      r++;
    }
  });
  // Formula cached results so the counts show before Excel recalculates
  const cnt = k => groups.get(k).length;
  ws.getCell('B2').value = { formula: ws.getCell('B2').value.formula, result: cnt('Y|Active') };
  ws.getCell('B3').value = { formula: ws.getCell('B3').value.formula, result: cnt('N|Active') };
  ws.getCell('B4').value = { formula: ws.getCell('B4').value.formula, result: cnt('N|Inactive') };
  const all = [...groups.values()].flat();
  ws.getCell('P2').value = { formula: ws.getCell('P2').value.formula, result: all.filter(x => x.ebtStore === 'N').length };
  ws.getCell('P3').value = { formula: ws.getCell('P3').value.formula,
    result: 24 - groups.get('N|Active').filter(x => x.dcs === 'AS IN SC').length };
  ws.getCell('P4').value = { formula: ws.getCell('P4').value.formula, result: toCheck.length };
  wb.calcProperties.fullCalcOnLoad = true;

  fs.mkdirSync(path.dirname(out), { recursive: true });
  await wb.xlsx.writeFile(out);

  // Report
  console.log(`Saved: ${out}`);
  console.log(`Week for the on-hold check: ${ws0} to ${we0}`);
  for (const g of GROUPS) console.log(`${g.title.padEnd(32)} ${cnt(g.key)} items`);
  console.log(`Loose incense sticks (AS IN SC) missing vs 24: ${24 - groups.get('N|Active').filter(x => x.dcs === 'AS IN SC').length}`);
  console.log(`EBT Store = N: ${all.filter(x => x.ebtStore === 'N').length}`);
  console.log(`\nDepartments other than the six retail ones: ${report.otherDepts.length}`);
  for (const x of report.otherDepts) console.log(`  ${x.item} ${x.deptName} ${x.dcs} ${x.desc}`);
  console.log(`Items in no group (left out): ${report.noGroup.length}`);
  for (const x of report.noGroup) console.log(`  ${x.item} ${x.dcs} ${x.desc} - Weborder ${x.weborder} / Web View ${x.webView}, DC Supply ${x.dcSupply}`);
  if (report.notInItemMaster.length) console.log(`HDQ items missing from SAP_Item_Information (left out): ${report.notInItemMaster.join(', ')}`);
  console.log(`\nOn hold - To be checked: ${toCheck.length}`);
  for (const x of onHold) console.log(`  ${x.status === 'ok' ? 'ok           ' : 'To be checked'} ${x.item} ${x.dcs} ${x.desc} - ${x.why}`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => closeHana());
