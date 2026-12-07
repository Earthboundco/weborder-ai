# Progress log

Append new entries at the bottom, dated. Don't rewrite earlier entries - if something changed,
say so in a new entry.

## 2026-08-27

- Explored the assets Wesley/Netto dropped in (`DCS_Pattern.xlsx`, `Pattern_Store_Group.xlsx`,
  `Weborder summary.xlsx`) to understand the manual process. Documented in `overview.md`.
- Got SQL Server access (`192.168.1.231`, database `EBTAI`). Found we also have read access to
  `EBT` (the real operational DB) and `EBTGOOGLE`. Set up `.env` + `db.js` for connection reuse.
- Discovered `EBTAI` already had real reference data loaded (not just the mock files):
  `DCS_Pattern`, `Pattern_Store_Group`, `Item_Code_allocation_table`, `DPS_Code_allocation_table`,
  plus two pre-built views `ItemInformation`/`ItemInformationComplete` that already compute the
  DPS Code (DCS + price bucket + size bucket) matching the spreadsheet's format exactly.
- Got the 12 exclusion rules (previously in an Access database) and built them out in SQL:
  `ExclusionRules` (metadata/toggle table), `vw_ExclusionEvaluation` (per-rule Y/N),
  `vw_ItemStoreAllowSend` (rolled-up AllowSend flag). Fixed the "store closed" rule per Netto's
  guidance (empty `WStoreType` = closed) after initially guessing wrong (used `TempClosed`/
  `E-ACTIVE` as a proxy).
- Built the weekly import step: `scripts/import-item-replenishment.js`, reads Wesley's SAP-
  filtered "Items" sheet (Item #, DC Supply) into `ItemReplenishment`. Ran it once against
  `Inventory in Warehouse.xlsx` - imported 788 items.
- Built the allocation draft: `vw_AllocationBase` (DCS Pattern -> Store Group -> base qty) and
  `vw_AllocationDraft` (nets on-hand, applies exclusions, rounds up to full cases per Netto's
  case-qty rule). Validated against the real 788-item set - numbers look plausible, case
  rounding confirmed correct on spot checks.
- Hit and fixed several data gotchas along the way (now documented in `data-sources.md`):
  `Store Directory.[ID #]` vs `[Code #]` are different numbering systems; joining
  `Inventory_V_AUX` directly is ~200x slower than the equivalent join against `INVENTORY`;
  store code `000` is the DC itself and needed excluding; store 470 (Ecommerce) has duplicate
  rows in the on-hand table that needed summing to avoid fan-out.
- Confirmed DC-qty capping/proration is NOT implemented yet - flagged as the biggest open gap
  (about half of items exceed DC supply once you sum desired qty across all stores).
- Created this `docs/` folder per Netto's request, so context survives across sessions.

## 2026-08-27 (cont.)

- Got the DC-qty cap rule from Netto: waterfall by store-group priority (A1, A2, A3, B, C, D,
  E) - fill in that order, stop entirely the moment a store can't be fully covered.
- First implementation (`vw_AllocationCapped`, a view with a correlated CROSS APPLY for the
  running total) worked correctly per-item but timed out as a full 788-item batch - SQL Server
  2008 R2 doesn't push per-item filters down through stacked views well. Replaced it with:
  `AllocationDraft` + `AllocationResults` tables and `usp_RunAllocation`, which materializes
  the draft first, then computes the waterfall against that flat table. Runs in ~1 minute for
  the full batch. Dropped `vw_AllocationCapped` in favor of this.
- Ran `usp_RunAllocation` against the real 788-item set: 390 items needed capping, 0 items
  exceed `DC_Qty` after capping, ~78% average DC-supply utilization among capped items (the
  remainder is smaller than one more store's case-rounded need, so it's left on the shelf -
  expected, given cases can't be broken).
- Two smaller opens surfaced while building this (see `open-questions.md`): tie-break order
  within a store group, and 5 stores missing from `Pattern_Store_Group` for some patterns.
- The core allocation pipeline (exclusions -> base qty -> on-hand net -> case rounding -> DC-qty
  waterfall) is now end-to-end complete, except in-transit is still a placeholder (0) pending
  the real ASN source from Netto.

## 2026-08-27 (cont. 2)

- Netto: store 470 (Ecommerce) is filled by a separate person who sends her own counts, and
  those counts take priority over every other store - rank 0, ahead of even A1. Updated
  `usp_RunAllocation`'s GroupRank logic accordingly and re-ran; confirmed store 470 = GroupRank
  0, every other store starts at 1+.
- Found while verifying: store 470 has **zero rows in `Pattern_Store_Group` for any pattern**,
  so its `BaseAllocationQty` is always 0 under the current calculation regardless of priority -
  the rank-0 change is correctly implemented but functionally inert until we know how "her
  counts" actually enters the pipeline (separate import overriding the calc for 470? or does
  `Pattern_Store_Group` just need 470 added?). Flagged as a new open question - did not guess.
- **Session paused here by Netto.** Next session should start by reading `open-questions.md` -
  in particular the store-470 question above is a hard blocker on that rule doing anything
  useful, so lead with that one. Other standing opens at this point: in-transit source (still
  a placeholder), on-hand source confirmation, the group tie-break assumption, and the 5
  stores missing from `Pattern_Store_Group`.

## 2026-09-01

- Netto answered the store-470 open question: it's option (a) - a wholly separate weekly input,
  not derived from `Pattern_Store_Group`. Dropped an example file, `assets/Completed Normal
  Buyer Review- 08-31-26 Dawn.xlsx` (`Review` sheet), showing the real process: Dawn (a
  different person) proposes item/qty asks, Wesley reviews and finalizes, lowering the qty
  only when DC supply is short. Confirmed the two columns that matter: `Item` (C) and
  `Ecommerce final allocation` (P). Full detail and a caveat (3 sample rows where P > DC
  Supply, unexplained) logged in `open-questions.md`.
- Not yet built: the import script/table for this input, or the `usp_RunAllocation` change to
  source 470 from it at rank 0. Next session/step: confirm approach with Netto, then build.
- Netto confirmed: exclusion rules still apply to 470 (safety net, even though Wesley's own
  list curation already filters most dead/blocked items before Dawn sees it); build now rather
  than waiting on the P > DC Supply anomaly.
- Built it: `sql/009_add_ecommerce_allocation_override.sql` (new table
  `EcommerceAllocationRequest`, redefines `vw_AllocationBase`/`vw_AllocationDraft` so store 470
  sources its base qty from this table instead of `Pattern_Store_Group`, skipping on-hand
  netting/case rounding but still subject to `AllowSend`), `scripts/import-ecommerce-
  allocation.js`. Applied to the live `EBTAI` schema, imported the real sample file (57 items),
  re-ran `usp_RunAllocation`. Results: 44/57 items got a nonzero final allocation for 470 (424
  units total), 0 blocked by exclusions. Of the 13 zeroed: 11 weren't in this week's
  `ItemReplenishment` (expected - different snapshot dates between the two source files); 2
  (97352, 97360) were the exact P > DC Supply anomaly flagged earlier, confirmed here as
  correct waterfall-cap behavior, not a bug (this week's real `DC_Qty` for both is 4, requested
  was 6). Store-470 open question is now fully closed - see `business-rules.md` and
  `open-questions.md` for the full writeup.
- Standing opens, unchanged: in-transit source (placeholder), on-hand source confirmation, the
  group tie-break assumption, and 4 of the 5 stores (435, 512, 535, 542) still missing from
  `Pattern_Store_Group` for some patterns.

## 2026-09-03

Session with Wesley to work through the standing open questions from `open-questions.md`.
Resolutions:

- **On-hand source**: `EBT.dbo.INV_SBS_QTY_V_EXT.QTY` is confirmed **not workable** right now.
  On-hand qty will be a manual weekly input from Wesley instead. File format/cadence TBD -
  waiting on a sample file from him (same pattern as `ItemReplenishment`).
- **In-transit source**: also becomes a manual weekly input from Wesley for now (previously
  hardcoded 0). He'll grant direct access to a real SAP-backed table later, at which point we
  swap the manual input for the real source. File format/cadence also TBD.
- **Store-group tie-break**: Wesley will provide an explicit store rank/priority list to replace
  the StoreCode-ascending placeholder. Approach confirmed, list not yet delivered.
- **Stores 435, 512, 535, 542**: confirmed closed/closing - should get no allocation. Wesley
  confirmed `Store Directory.WStoreType` is currently blank for all 4, so the existing Exc1
  ("store closed") exclusion rule already handles this correctly with no code or data change
  needed. Their missing `Pattern_Store_Group` rows no longer matter (they're excluded upstream
  of that lookup). This closes out both parts of the old "5 stores missing from
  Pattern_Store_Group" open item for these 4 (470/Ecommerce was already resolved separately).

**Not yet built**: the manual-input tables/import scripts for on-hand and in-transit (need
sample files from Wesley first - same approach used for the store-470 Ecommerce input), and the
`vw_AllocationDraft` change to source `OnHandQty`/`InTransitQty` from them. Also still waiting on
Wesley's store-rank file for the tie-break. See `open-questions.md` for the live list of what's
still pending from him.

Next session should follow up with Wesley on: (1) sample file / format for manual on-hand input,
(2) sample file / format for manual in-transit input, (3) the store rank list for tie-breaks.

## 2026-09-05

Started interactive simulation/testing of the pipeline with Wesley, one item code at a time,
rather than editing the real 788-item `ItemReplenishment` input down to one row (unnecessary -
just query the existing loaded set/`AllocationResults` filtered to one item).

- **Traced item 96443** ("Chime - Wood Top Mini Asst", Pattern 07, DC_Qty=60) end-to-end: DCS
  Pattern -> store groups -> base qty -> 31/144 stores excluded (30 by Exc4 Markdown, 1 by Exc3
  Online-store for store 470) -> on-hand netting/case rounding -> DC-qty waterfall cap. Final
  result at the time: 60/60 units shipped to 5 stores (400, 306, 469, 301, 418), matching the
  "no partial fill" rule exactly (running total hit exactly 60 after store 418).
- **Found and fixed a real bug** surfaced by this trace: store 516 had on-hand qty of -1 (later
  observed as -2 minutes later from the same live view - see below), and `vw_AllocationDraft`
  was netting `BaseAllocationQty - OnHandQty - InTransitQty` without flooring on-hand at 0 first,
  so a negative on-hand value made `NetNeed` *larger* than intended instead of being treated as
  "no usable stock." Fixed per Wesley's rule (floor `OnHandQty + InTransitQty` at 0 before
  netting) in `sql/010_floor_onhand_plus_intransit.sql`. Confirmed via `AllocationDraft` that
  316 of the 788-item set's item/store rows had negative on-hand at the time - a real, broad
  data-quality issue, not a one-off.
- **Closed both remaining "Known placeholder" open questions** (on-hand source, in-transit
  source): Wesley provided `assets/Stores_Qtys_and_MinMax.xlsx`, a weekly export
  (`Store_Code`/`Item_number`/`On-Hand_qty`/`In-Transit_qty`/`Min_qty`/`Max_qty`, ~114k rows,
  788 items x 145 store codes including `HDQ`/closed stores, keyed on the business Store Code
  per Wesley's confirmation). Built `StoreItemInventory` table + `scripts/import-store-
  inventory.js` (bulk insert - row-by-row like the other two import scripts would be far too
  slow at this scale) + `sql/011_add_store_item_inventory_table.sql` (redefines
  `vw_AllocationDraft` again to source `OnHandQty`/`InTransitQty` from this table instead of
  `INV_SBS_QTY_V_EXT`/hardcoded 0, keeping the floor-at-0 fix). Imported and re-ran
  `usp_RunAllocation` against the real file - `AllocationResults` now reflects the new source
  (confirmed item 96443's on-hand values changed accordingly, e.g. store 469 now nets to 0
  need instead of shipping 12, since its real on-hand of 18 already covers the base qty of 16).
- Noted while testing: `INV_SBS_QTY_V_EXT` (now retired) returned different on-hand values for
  the same store/item just minutes apart with no import in between - live volatility, further
  confirming Wesley's call that it wasn't a workable source.
- **Standing opens now down to just:** the store-group tie-break rank list (still waiting on
  Wesley's list; StoreCode-ascending remains the placeholder), and "the app itself" (no UI
  decided yet).

## 2026-09-05 (cont.)

- **`Item_Code_allocation_table` and `DPS_Code_allocation_table` become weekly inputs**, per
  Wesley - previously a one-time load from his original mock file at project start, now
  refreshed weekly like `ItemReplenishment`/`StoreItemInventory`/`EcommerceAllocationRequest`.
  Wesley will send two separate files each week (`assets/Item_Code_allocation_table.xlsx`,
  `assets/DPS_Code_allocation_table.xlsx`), "wide" layout (one row per Item Code or DPS Code,
  one column per store group A1/A2/A3/B/C/D/E) - same shape as the sheets in the original
  `Weborder summary.xlsx` mockup, just header row 1 instead of row 3 and no title row.
- Built `scripts/import-allocation-table.js <item|dps> <file>` - one shared script that
  unpivots either file into the long `(key, StoreGroup, AllocationQty)` shape both DB tables
  actually use, then truncates/reloads. Confirmed both files clean (no duplicate keys, no
  blank cells) before running.
- Ran it against the real files: `Item_Code_allocation_table` -> 574 items x 7 groups = 4,018
  rows (same item count as before - no real change); `DPS_Code_allocation_table` -> 2,924 DPS
  codes x 7 groups = 20,468 rows (up from 2,089 DPS codes/14,623 rows before - more coverage,
  not less). Re-ran `usp_RunAllocation` afterward so `AllocationResults` reflects the new data.
  No schema/view changes needed - `vw_AllocationBase` already read from these two tables by
  name, only their contents changed.

## 2026-09-05 (cont. 3)

- **Added a 13th exclusion rule, "Blocking RP 999"**, per Wesley: Retail Pro (internal POS)
  blocks an item from a store by setting that store's Min AND Max level to 999 for that item -
  those values are exactly `StoreItemInventory.MinQty`/`MaxQty` (imported from
  `Stores_Qtys_and_MinMax.xlsx`, previously unused). Added as `Exc13` following the existing
  12-rule pattern exactly: metadata row in `ExclusionRules`, a column in
  `vw_ExclusionEvaluation` (new `LEFT JOIN StoreItemInventory`), rolled into
  `vw_ItemStoreAllowSend`'s `AllowSend` check. See `sql/012_add_blocking_rp999_exclusion_rule.sql`.
- Checked impact before and after applying: 11,999 of 113,472 item/store rows in the current
  788-item set have Min=Max=999; 3,268 of those had previously passed all 12 other rules (i.e.
  would otherwise have shipped) - confirmed all 11,999 are now correctly blocked after the
  change. Re-ran `usp_RunAllocation` so `AllocationResults` reflects it.

## 2026-09-05 (cont. 4)

- **Resolved the last standing open question: the DC-qty waterfall tie-break order.** Wesley
  provided `assets/Pattern_Store_Group.xlsx` with a new `Rank` column - not just a tie-break
  within Store Group as originally scoped, but an explicit full priority order (1-139, unique
  per pattern) that **replaces Store Group entirely** for waterfall ordering (Store Group is
  unchanged for the base allocation qty lookup). Confirmed the file itself is clean: all 11
  patterns have exactly 139 stores, ranks 1-139 with zero duplicates/gaps per pattern - matches
  144 active stores minus 470 (separate input) minus the 4 closed stores.
- Built `scripts/import-pattern-store-group.js` (truncate/reload, refreshes every 6-8 weeks per
  Wesley - not weekly like the other five inputs, but same pattern) and
  `sql/013_add_rank_to_pattern_store_group.sql`: adds the `Rank` column + a unique index on
  (`DCS pattern`, `Store code`) since it's now joined per-row in the waterfall calc, and
  rewrites `usp_RunAllocation`'s `GroupRank` logic to pull `Pattern_Store_Group.Rank` directly
  instead of the old Store-Group CASE expression (store 470 keeps its hardcoded always-first
  position). Loaded the real file (1,529 rows) and re-ran `usp_RunAllocation`.
- Verified on item 96443: same total shipped (60 units, since `DC_Qty`/case size happened to
  work out the same either way) but a genuinely *different* set of 5 stores served than under
  the old Store-Group ordering (e.g. store 442, A3, now ships ahead of some A2 stores because
  its explicit rank is lower) - confirms the reordering actually took effect, not a no-op.
- **All standing opens from `open-questions.md` are now closed except "the app itself"** (no UI
  decided yet).

## 2026-09-05 (cont. 5)

- **Cleaned up two asset file names/formats**, per Wesley:
  - `assets/Inventory in Warehouse.xlsx` renamed to `assets/ItemReplenishment.xlsx` (matches
    the table it feeds, same convention as the other recently-added files) - same sheet/columns,
    no format or script change needed (`scripts/import-item-replenishment.js` takes the file
    path as an argument).
  - `assets/Completed Normal Buyer Review- 08-31-26 Dawn.xlsx` (the original 82-column,
    972-row buyer-review workbook) replaced with `assets/EcommerceAllocationRequest.xlsx` - a
    simplified 3-column format (`Store`, `Item`, `Qty`, header row 1), keeping only the 57 rows
    that actually had a nonzero final allocation (the rest were never imported anyway). Updated
    `scripts/import-ecommerce-allocation.js` to parse the new shape, plus a sanity check that
    every row's `Store` is `470` (this table has no store column of its own). Re-ran the import
    against the new file - same 57 rows loaded as before, confirming the new parser reproduces
    the original data exactly.
  - Old buyer-review workbook removed from the repo (still recoverable from git history if ever
    needed); the reasoning behind which two columns of the original mattered is preserved in
    `open-questions.md` for context.

## 2026-09-05 (cont. 6)

- **Further asset cleanup**, per Wesley:
  - `assets/ItemReplenishment.xlsx` renamed to `assets/Items_for_Replenishment.xlsx`, and
    stripped a leading title/formula row (`"Total weborder items: " & COUNTA(...)`) and a
    blank column A - header (`Item #`/`DC Supply`) now sits at row 1, columns A/B. No script
    change needed - `scripts/import-item-replenishment.js` finds the header by cell value, not
    fixed position. Verified: re-ran the import against the new file, same 788 items loaded.
  - `assets/EcommerceAllocationRequest.xlsx` renamed to `assets/Ecommerce_Allocation_Request.xlsx`
    (pure rename, no content change).

## 2026-09-05/06 (cont. 7)

- **Added a 14th exclusion rule, "Temporary Blocking"**, per Wesley: used while an item is being
  tested at selected locations only - the item stays in DC stock, but every store *not* part of
  the test gets a `Status='Block'` row in a new `Temporary_Blocking` table (Store, Item, Status
  - business Store Code + plain item code, per Wesley). Once a test concludes, the blocking rows
  for that item are removed and it opens up to all stores normally. Added as `Exc14` following
  the existing 13-rule pattern exactly (metadata row, `vw_ExclusionEvaluation` column, rolled
  into `vw_ItemStoreAllowSend`). See `sql/014_add_temporary_blocking_exclusion_rule.sql` and
  `scripts/import-temporary-blocking.js` (truncate/reload, refreshes weekly or every other week).
- Checked the real file (493 rows, all `Status='Block'`, 7 items across 119 stores, no
  duplicates): all 493 combos are now correctly blocked, but **0 of those had previously passed**
  all 13 other rules - every one was already blocked by Exc13 (RP999) or Exc12. So this rule
  currently has zero net effect on shipped results for the current item set, but is correctly
  wired in for when it does matter (e.g. an item mid-test where RP hasn't also set 999). Re-ran
  `usp_RunAllocation`.

## 2026-09-06 (cont.)

- **Added "Initial Shortage Adjustment"** and renamed the existing waterfall cap to **"Final
  Shortage Adjustment"**, per Wesley. When an item's shortage (demand - `DC_Qty`) is <=30 pcs,
  behavior is unchanged (straight to the Final Shortage Adjustment). When shortage exceeds 30,
  a new step now softens it first: walk groups E->D->C->B->A3->A2->A1 (470 never a target,
  though its qty still counts as demand), cutting each group's `BaseAllocationQty` by 5%
  (floored, compounding off the current value) and re-netting/case-rounding as normal after
  each cut - the case-quantity rule is never broken, only the pre-netting base number shrinks.
  Recomputes shortage after every single group step and stops the instant it's <=30 - doesn't
  necessarily walk the full sequence. Loops back to E if a full pass isn't enough, with a
  200-cycle safety cap.
- Implemented as a cursor-based loop in `usp_RunAllocation` (`sql/015_add_initial_shortage_
  adjustment.sql`) - this genuinely needs iteration (each step's outcome depends on the
  cumulative effect of prior steps), which can't be expressed as a single set-based query.
  Added ~30s to the full run (now ~1:30 total over 788 items).
- Hand-verified against item 96800 (DC_Qty=22, demand 53, shortage 31) before building, then
  confirmed the actual run matched exactly: group E was a genuine no-op (on-hand already
  covered its tiny base qty), group D's cut dropped demand to 42 (shortage 20), stopping after
  just 2 of the 7 possible steps. The Final Shortage Adjustment then correctly capped the
  result to exactly 22. Also confirmed: 0 of 788 items still had shortage >30 after the step ran
  (universal convergence, safety cap never triggered); an item that started <=30 (96144) had its
  BaseAllocationQty completely unchanged, confirming untouched items are genuinely left alone.
- Docs updated: business-rules.md (new dedicated section + renamed references throughout),
  progress-log.md.

## 2026-09-06 (cont. 2)

- **Full weekly data refresh**, per Wesley: new versions of `Items_for_Replenishment` (960
  records), `Item_Code_allocation_table` (806 records), `Stores_Qtys_and_MinMax` (139,200
  records), and `Ecommerce_Allocation_Request` (30 records). Validated each file (no
  duplicates, no bad values, row counts matching what Wesley stated) before importing; all four
  imports matched exactly. Re-ran `usp_RunAllocation` (38.2s): 960 items, 138,240 result rows,
  9,227 rows blocked by exclusions, 87,466 units shipped, 288 items needed shortage adjustment.
- Investigated the one item (`3786`) that still showed shortage > 30 after the Initial Shortage
  Adjustment ran, rather than assume it was a bug: its entire demand (54 units) was store 470's
  own Ecommerce request, `DC_Qty` this week only 18 - since 470 is deliberately excluded from
  the Initial Shortage Adjustment and no other group had any demand to trim, this item
  legitimately skips that step and falls straight to the Final Shortage Adjustment, which (under
  the *then-current* all-or-nothing rule) shipped 0. This investigation is what surfaced the
  "no partial fill" misunderstanding - see below.

## 2026-09-06 (cont. 3)

- **Corrected a misunderstanding in the Final Shortage Adjustment**, per Wesley: "no partial
  fill" does not mean a store gets its full need or nothing - a store can receive a partial
  fill, as long as the amount shipped is a whole multiple of the case qty. Redefined the
  waterfall to walk stores in the same priority order as before, but now ship
  `FLOOR(MIN(need, remaining supply) / QTY_PER_CASE) * QTY_PER_CASE` per store and keep walking
  to the next store with whatever supply remains, rather than zeroing every store once one
  can't be fully covered. Confirmed with Wesley this applies to every store (not just 470) and
  that the waterfall should keep walking after a partial fill.
  - Added `LeftoverQty` and `DCQtyNotCaseMultiple` columns to `AllocationResults` - the latter
    flags items where `DC_Qty` isn't a whole multiple of `QTY_PER_CASE`, meaning some DC
    inventory can structurally never be shipped to anyone.
  - Implemented in `sql/016_add_case_aligned_partial_fill.sql`: a single forward-only cursor
    over a working table of all eligible item/store rows (ordered by ItemCode, GroupRank,
    StoreCode), resetting a running "remaining supply" counter whenever ItemCode changes - one
    pass over ~138k rows, not a cursor per item. Added negligible time to the run (~40s total,
    same order as before).
  - **Validated against real data**: item `3786` (store 470 requests 54, `DC_Qty`=18, case
    qty=18) now ships 18 instead of 0 - matches Wesley's worked example A exactly, using a real
    production item. Item `80680` confirmed the "keep walking" behavior (470 gets a partial 6 of
    its 12 need; every other store correctly gets 0 since nothing remains). Item `98219`
    (`DC_Qty`=214, case qty=6, structurally 4 pcs always left over) correctly flagged
    `DCQtyNotCaseMultiple='Y'` with `LeftoverQty`=4. Across the full 960-item run: 21 items
    flagged, 54 rows got a genuine partial fill, total units shipped rose from 87,466 to 87,597.
  - Docs updated: business-rules.md (corrected the original wrong description, added a
    dedicated section with worked examples), data-sources.md, progress-log.md.

## 2026-09-06 (cont. 4)

- **Defined the weekly deliverable format**, per Wesley - the first concrete answer to the
  long-standing "app itself" open question (how Wesley actually runs the process day to day is
  still CLI scripts, unchanged). Two CSV exports:
  - `Final_Allocation_Results.csv` (`scripts/export-final-allocation-results.js`):
    `StoreCode`/`ItemCode`/`Qty`, nonzero shipments only.
  - `DC_ItemsCheck_NotCaseMultiple.csv` (`scripts/export-dc-items-not-case-multiple.js`):
    `ItemCode`/`DCLeftOverQty`/`DCQtyNotCaseMultiple`, only items flagged `Y`. Verified against
    item 98219 (Wesley's own worked example): `DCLeftOverQty`=4, `DCQtyNotCaseMultiple`='Y' -
    matches exactly.
  - Ran both against the current 960-item data: 17,674 nonzero shipment rows, 21 items flagged
    for the case-multiple check. Both output files added to `.gitignore` (generated, not source
    data). Also kept the earlier broader diagnostic export
    (`scripts/export-allocation-results.js`) as a separate debugging tool, not one of the two
    official deliverables.
  - Docs updated: business-rules.md, data-sources.md (new "Weekly output" sections),
    open-questions.md (partially resolves "the app itself"), progress-log.md.

## 2026-09-06 (cont. 5)

- **Replaced `DC_ItemsCheck_NotCaseMultiple.csv` with `DCQty_Less_than_CaseQty.csv`**, per
  Wesley - a stricter, more useful definition. The old flag (`DCQtyNotCaseMultiple`) fired
  whenever `DC_Qty` itself wasn't a case multiple, even if the actual leftover after allocation
  ended up large (a genuine surplus, not a problem). The new flag
  (`DCQtyLessThanCaseQty` = `'Y'`) only fires when `0 < LeftoverQty < QTY_PER_CASE` - a real,
  small, stuck fragment. Confirmed with Wesley that `LeftoverQty = 0` (perfect utilization)
  should NOT be flagged, even though it technically satisfies "less than case qty" literally.
  - Deleted `scripts/export-dc-items-not-case-multiple.js`; added
    `scripts/export-dc-qty-less-than-case-qty.js`.
  - Ran against current data: **7 items** flagged (down from 21 under the old definition).
    Verified item 98219 (Wesley's own example) still correctly shows `DCLeftOverQty`=4,
    `DCQtyLessThanCaseQty`='Y'.
  - `.gitignore` updated (old output filename removed, new one added).
  - Docs updated: business-rules.md, data-sources.md, open-questions.md, progress-log.md.

## 2026-09-09

- **Documented the update cadence and ownership for every `assets/` source file**, per Wesley -
  four tiers, from rarest to most frequent:
  - **Eventually/never**: `DCS_Pattern` (only on a new DCS Code or Pattern).
  - **Every ~8 weeks**: `Pattern_Store_Group` (once per launch/season period - Spring Break,
    Summer 1, Back-to-School, Holidays, etc).
  - **Weekly, any day Mon-Fri**: `Item_Code_allocation_table`, `DPS_Code_allocation_table`,
    `Temporary_Blocking`.
  - **Weekly, in order, Friday 4pm+/Saturday/Sunday**: `Items_for_Replenishment` (built right
    after the DC's Friday 4pm SAP shipment-receiving cutoff) -> `Ecommerce_Allocation_Request`
    (Dawn's ask, returned Fri night/Sat/Sun) -> `Stores_Qtys_and_MinMax` (built last, only once
    the other files are ready - the final input before `usp_RunAllocation`).
  - New section in `data-sources.md` ("Update cadence & ownership") is now the authoritative
    reference for this; a couple of existing table rows there were cross-referenced to it.

## 2026-09-10

- **Full weekly data refresh**, per Wesley - all 8 `assets/` source files updated at once,
  including `DCS_Pattern` and `Pattern_Store_Group` (normally "eventually/never" and "every ~8
  weeks" tier - unusual to see both change alongside the weekly files, flagged to Wesley,
  confirmed intentional). Validated every file first (row counts, no duplicates, no bad values,
  `Pattern_Store_Group` still 139 unique ranks 1-139 per pattern with no gaps) before importing.
  `DCS_Pattern` never had an import script before (only ever loaded once at project start) -
  built `scripts/import-dcs-pattern.js` to handle it, same truncate/reload pattern as the rest.
- All 8 imports matched exactly: `DCS_Pattern` 47, `Pattern_Store_Group` 1,529,
  `Item_Code_allocation_table` 806 items (5,642 unpivoted), `DPS_Code_allocation_table` 2,924
  codes (20,468 unpivoted), `Temporary_Blocking` 493, `ItemReplenishment` 963 items,
  `EcommerceAllocationRequest` 141 items (up sharply from 30 the prior week - flagged, not
  investigated further), `StoreItemInventory` 139,635 rows.
- Re-ran `usp_RunAllocation` (38.9s): 963 items, 138,672 result rows, 13,863 rows blocked by
  exclusions, 111,375 units shipped. Generated both weekly deliverables:
  `Final_Allocation_Results.csv` (22,848 nonzero shipment rows) and
  `DCQty_Less_than_CaseQty.csv` (11 items flagged).

## 2026-09-10/12 - First full-week comparison against Wesley's manual process

- Wesley ran his own manual weborder process in parallel for the same week and provided both
  outputs (`Claude_WO_09-10-26.csv`, `Wes_WO_09-10-26.csv`) for comparison - the first real
  validation of the automated pipeline against the real process it's meant to replace.
- Built a rigorous key-by-key (StoreCode+ItemCode) comparison rather than eyeballing: 22,848 vs
  22,832 rows, 70 discrepancies out of ~22,850 (~0.3%), total units within ~0.4%. Delivered as
  `WO_Discrepancies_09-10-26.csv` (StoreCode/ItemCode/ClaudeQty/WesQty/Difference/
  DiscrepancyType).
- **Found and fixed a real data issue**: store 319 was assigned Store Group C in
  `Pattern_Store_Group` for Pattern 01, but tracing 8 of the 70 discrepancies back to their
  base-allocation-qty lookup showed they all matched exactly if store 319 were Group D instead -
  confirmed against 3 different items with exact numeric matches before concluding it was a
  data issue, not a coincidence. Wesley updated `Pattern_Store_Group.xlsx` (along with
  `DCS_Pattern.xlsx` and `Item_Code_allocation_table.xlsx` - see next entry); re-running
  resolved all 8 of those rows exactly.
- **Traced the remaining discrepancies item by item** (97631, 38326, 97529 at two different
  stores, 91101, 97536, 98408, 68651, 96897, 97654, 98577, 98225, plus all 5 store-470 rows)
  and found a single consistent mechanism behind nearly all of them: at a DC-supply boundary in
  the Final Shortage Adjustment, Wesley's manual number is the raw/unrounded leftover quantity,
  while the pipeline correctly floors to the nearest full case (0 if less than one case). Store
  470 initially looked like a pipeline bug (case-flooring applied where the base-calc stage
  skips case-rounding) but **Wesley confirmed 2026-09-12 this is correct as-built** - the
  Final Shortage Adjustment floors every store uniformly, 470 included, no exceptions. See the
  new note in `business-rules.md`.
- **Conclusion, confirmed by Wesley**: keep flooring to a case, uniformly, at every boundary -
  do not change the pipeline to match the raw-leftover behavior. This is now documented as a
  settled decision, not an open question.
- Re-ran the comparison after the store 319 fix: 70 -> 16 discrepancies
  (`WO_Discrepancies_09-12-26.csv`), all 8 store-319 rows resolved. All 16 remaining are
  explained by the boundary-flooring mechanism above (confirmed correct, not a bug) - none are
  unexplained.

## 2026-09-19 - Weekly refresh (586 items) + on-hand rounding bug found and fixed

- Full weekly data refresh: all 8 `assets/` files updated, item count dropped sharply to 586
  (from 963) - validated internally consistent (`Stores_Qtys_and_MinMax` = 586 x 145 exactly,
  no dupes/bad values) and flagged the drop to Wesley rather than assume. Deleted the unused
  `assets/Weborder summary.xlsx` mockup (never referenced by any import script - harmless).
  Re-ran `usp_RunAllocation` (30.8s): 586 items, 84,384 rows, 6,609 blocked, 58,554 shipped.
- Wesley provided `WesWeborder.csv` (his manual process output) for comparison against
  `Final_Allocation_Results.csv` - 26 discrepancies out of 16,218 (~0.16%), a much tighter
  match than the first week's comparison.
- Tracing store 463/item 59014 (a "Qty mismatch" row) surfaced a real import-pipeline bug, not
  a snapshot-timing difference: **found and fixed the OnHandQty truncation issue** documented
  in `business-rules.md` - 1,332 of that week's 84,970 `StoreItemInventory` rows had
  floating-point-artifact on-hand values (`int` + ~0.001 epsilon) that were being truncated
  toward zero on import instead of rounded, silently losing sign/magnitude information (e.g.
  `-0.999` became `0` instead of `-1`). Fixed `scripts/import-store-inventory.js` to
  `Math.round()` all four numeric fields before insert.
- Re-imported, re-ran `usp_RunAllocation`, regenerated both deliverables, and re-ran the
  comparison: discrepancies dropped from 26 to 12. Wesley annotated the 12 remaining directly
  in the discrepancy CSV - all confirmed as the established case-flooring-at-a-boundary pattern
  (e.g. "Wes allocating less than case qty", "470 got more than case qty... making the next
  store get less than case qty") - nothing new, consistent with the 2026-09-12 finding.

## 2026-09-19 (cont.) - Claude_results/ folder + standardized delivery naming

- Per Wesley: created `Claude_results/` for all delivered files going forward (weekly
  deliverables, discrepancy reports, anything requested). Gitignored in full - same treatment
  the individual files already had. Also created `Wesley_tools/` (gitignored, personal-use
  only - Netto also works from this repo).
- New naming convention, date prefix first: `Final_Allocation_Results` ->
  `<MM-DD-YY>-Final_Allocation_Results`, `DCQty_Less_than_CaseQty` ->
  `<MM-DD-YY>-DC_Qty_Less_than_Case_Qty`, `WO_Discrepancies_<date>` ->
  `<MM-DD-YY>-Discrepancies_Check`.
- Updated both export scripts to default to `Claude_results/<today>-<Name>.csv` automatically
  (no more manual renaming each week). Formalized the discrepancy-comparison logic - previously
  a one-off scratchpad script re-created each session since 2026-09-10 - into a real checked-in
  script, `scripts/compare-with-manual.js`, with the same default-naming behavior. Verified it
  reproduces the same 12-row result as the session's manual comparison before relying on it.

## 2026-09-21

- Confirmed the `claude` login can read `EBT.dbo.salesfact` (Wesley: contains all sales
  history, going back to at least 2004 - `STORE_NO`/`ITEM_NO`/`DATE`/`WEEK`/`MONTH`/`YEAR`/
  `SOLD_QTY`/`EXT_PRICE`/`EXT_COST`/`EXT_LCO`/`LCO_PROBLEMS`). Note `STORE_NO` is the internal
  store number, not the business Store Code used elsewhere in this project - same two-numbering-
  systems gotcha as `[Store Directory]`. Documented in `data-sources.md`. Not yet used by any
  part of the pipeline - flagged as a potential future source for demand-based allocation logic.
- Wesley: for inventory (item master) data, use `EBT.dbo.INVENTORY_V` going forward. Inspected
  it - item-attribute view (`ITEM_NO`, `VEND_CODE`, `DCS_CODE`, descriptions, `QTY_PER_CASE`,
  prices/costs, key dates, etc), no store-level on-hand/in-transit columns, so this doesn't
  affect the on-hand/in-transit source decision (still the manual `StoreItemInventory` weekly
  input). Documented in `data-sources.md`. Not yet wired into `ItemInformation`/
  `ItemInformationComplete` (still read from `Inventory_V_AUX`/`INVENTORY`) - flagged as a
  follow-up, didn't want to change the live views without confirming that's actually wanted.
- Wesley confirmed `EBT.dbo.[Store Directory]` as the store-directory source - matches what was
  already documented/used (`[Store Directory]`, see the "Key tables in EBT" table above), no
  change needed, just noted the confirmation in `data-sources.md`.

## 2026-09-26

- Weekly data refresh (all 8 `assets/` files): 615 items (up from 586), validated clean before
  importing. Re-ran `usp_RunAllocation` (32.9s): 615 items, 88,560 rows, 6,863 blocked, 127,995
  units shipped. Both deliverables auto-named/saved via last session's automation - first real
  use of it, worked correctly (`Claude_results/09-26-26-Final_Allocation_Results.csv`,
  `09-26-26-DC_Qty_Less_than_Case_Qty.csv`).
- Two rounds of comparison against Wesley's manual output this week, using
  `scripts/compare-with-manual.js` for the first time in production (previously only tested):
  first pass 63 discrepancies, second pass (against an updated `Wes_WO_09-26-26.csv`) down to
  4. Traced all 4 remaining individually rather than assume - every one is the same
  boundary/case-flooring pattern already confirmed 2026-09-12 (Wesley's qty exactly equals the
  raw remaining DC supply at the cutoff point, which is less than one case); none were new or
  unexplained.

## 2026-10-11

- Weekly refresh (all 8 `assets/` files): 533 items (down from 615). Store 547 newly added to
  Pattern_Store_Group (139 stores/pattern). Imported and ran `usp_RunAllocation` (~30s).
- First comparison against Wesley's manual file (`10-11-26-Manual-Allocation_long.csv`): 337
  discrepancies. Traced the largest (items 81351/81352, 119 rows, we shipped 0): their EBT-derived
  DPS codes were combined sizes (`.../S/M`, `.../L/XL`) that don't exist in
  DPS_Code_allocation_table -> base qty 0. Wesley used the /S (or /M) and /L rows.
- **Decision (Wesley):** stop using the `ItemInformationComplete` view. New 9th weekly input
  `assets/Item_Information_Complete_for_Replenishment.xlsx` -> table
  `Item_Information_Complete_for_Replenishment` (sql/017, `scripts/import-item-information.js`);
  vw_AllocationBase and vw_ExclusionEvaluation repointed. Only the 2 DPS codes differed from the old
  view; all other attributes matched. Reran: 337 -> 218 discrepancies; 81351/81352 now match exactly.
  Remaining 218 are mostly items 97717/97756/97793/97788/97720/97785 (same total units, different
  stores - to be traced) plus scattered single rows.
- Store 547 (Grand Junction, 1-IttyBitty) now blocked for the same items as store 479 (Brandon) per
  Wesley: `sql/018` adds 547 beside 479 in Exc4/Exc11/Exc12 (hardcoded by Store Code). Newly blocked
  81 items at 547 (Exc11/12); units shipped to 547 fell from 3,885 to 2,921. Reran: 533 items, 76,752
  rows, 5,723 blocked, 59,376 units. Discrepancies vs Wesley's manual file: 337 -> 218 -> **124**, and
  none involve stores 479/547. The 7 DeadSKU / `26 BTS Fashion` items (97717, 97720, 97756, 97785,
  97788, 97791, 97793; 118 rows) match a waterfall with NO Initial Shortage Adjustment - open question
  to Wesley whether that is a rule (and which attribute triggers it).
- Traced 94592 (store 305), 95816 (422), 97356 (522): all caused by fractional on-hand in the source
  (3.999, 3.999, -0.001) - we round to nearest unit, Wesley's process appears to floor. **Wesley's
  decision: keep nearest-unit rounding.** `scripts/compare-with-manual.js` now adds a `Note` column
  ("fractional on-hand qty" / "fractional in-transit qty") read from the raw `Stores_Qtys_and_MinMax.xlsx`.

## 2026-10-20
- Per Wesley: gave this project the same data access as `../Sales_Inventory_analysis`. SQL Server
  was already the same login, so only SAP HANA was new: added the `HANA_*` settings to `.env`,
  the `hdb` driver, `hana.js`, `item-info.js` (live SAP item master - available, not used by the
  pipeline yet), `scripts/hana-query.js` and `scripts/list-hana-objects.js`. Verified reads of
  `REPORTUSER` and `EARTHBOUND` (HANA) plus the sibling's main `EBT` tables. Details in
  `data-sources.md` > Connection.
- Added `scripts/po-notes.js` for Wesley's PO Notes log: given PO numbers, fills the 18-column
  entry sheet (one row per PO) from HANA - `ORDERS_DETAILED_SUM_W_CM` (items, PO vendor, I/D type),
  `SAP_BP_MASTER_DATA` (vendor name), `SAP_Item_Information` (Launch Code, Weborder/Web View ->
  Items' status). Writes `<Desktop>/<MM-DD-YY>-for-PO-Notes.xlsx`, format taken from Wesley's
  `Desktop/Sample.xlsx` (`--template` to override), rows 50 high. Product summary is passed per PO
  with `--product` (fallback: built from item descriptions). One-off test, POs 8325/8322/8340:
  every column matched Sample.xlsx except the free-text Product wording for 8322 and 8340.
- Per Wesley: the PO Notes template moved from `Desktop/Sample.xlsx` to
  `Wesley_tools/PO_Notes_Template.xlsx` (gitignored, Wesley's machine only); `scripts/po-notes.js`
  now defaults to it. Retested 8325/8322/8340: all values match the sample.
- Per Wesley: `scripts/po-notes.js` now fills "Shipment instruction and/or PO Note" with the PO's
  SAP Remarks = `EARTHBOUND.OPOR."Comments"` (verified on PO 8326 against Wesley's text). `DocNum`
  isn't unique across numbering series (6,936 POs / 6,920 numbers), so the PO's vendor
  (`PO_VENDCODESAP` = `OPOR."CardCode"`) picks the document; if several still match, their
  distinct Remarks are combined and a warning is printed.
- Per Wesley: PO Notes files now open at 80% zoom with the header row frozen. Also fixed a bug
  found while testing: with fewer POs than the template's 3 sample rows, the leftover sample rows
  stayed in the output (`spliceRows` didn't remove them); the template rows are now cleared
  explicitly. Files generated so far (3 and 8 POs) were not affected.

## 2026-10-22
- Per Wesley: `scripts/po-notes.js` now fills "HDQ received status" - `SAP rcvd` (nothing left
  open), `SAP part rcvd as MM/DD/YY` or `SAP not rcvd as MM/DD/YY` (run date). Based on
  `EARTHBOUND.POR1` `"Quantity"` vs `"OpenQty"`, not on summing goods receipts: PO 8374's GRPO
  7443 (3,440) was fully returned the same day (Goods Return 144, `ORPD`/`RPD1`) and re-entered as
  GRPO 7446, so the receipts sum to 6,480 while 3,040 were really received. Tested: 9023 rcvd,
  8374 part, 8930 not rcvd.

## 2026-10-23
- Added `scripts/ship-out-list.js` for Wesley's ShipOutList: reads `Desktop/Source.xlsx` (weekly
  PO list - Seq, PO#, Vendor Name, "Item #s" one per line) and writes one row per item, grouped by
  PO with an empty row between POs and a `PO# <PO> <vendor, 20 chars>` label in col AA on each PO's
  last row. Output `<Desktop>/<MM-DD-YY>-ShipOutList.xlsx`; format and conditional formatting from
  Wesley's example, kept as `Wesley_tools/ShipOutList_Template.xlsx` (gitignored).
  Sources: `SAP_Item_Information` (Price = Sale Price `CurrentPrice` and Stores Blocked counts 470,
  both per Wesley; Cost = `ItemCost`), `OITW` HDQ raw `OnHand` (DC OH Qty - not net of committed,
  matching the example), `POR1` (Order Qty = `Quantity`, Rcvd = `Quantity - OpenQty`, summed over
  split lines, e.g. PO 8294), `INVN_SBS_QTY_V` for store on-hand/blocked (all stores but the DC) with
  store 470's on-hand from `OITW` warehouse 470. Tested against Wesley's example (40 POs, 184
  items, 225 rows): every cell matched except 6 store on-hand values off by 1-2 units (live sales
  since the example was made) and 31 "Stores Blocked" = 1, all from store 470's Min 999 block.

## 2026-10-23
- `scripts/po-notes.js`: SAP stores line breaks in PO Remarks as a bare `\r` (113 POs), which
  Excel doesn't break on (PO 9037's store list ran together, e.g. "new513"); now converted to `\n`.

## 2026-10-25
- Reviewed Natalie's ETA/LTD workbook (`10-25-26_Natalie_ETA_LTD.xlsm`, sheet `Qtys`) with Wesley:
  traced how "Period ETA YRWK" and "Period LTD YRWK" are calculated, ahead of formula changes
  Wesley will specify. Found live SAP sources for its four per-item inputs, keyed on item number,
  all matching the file for 151/151 items: Vendor lead time = `EARTHBOUND.OCRD."U_V33_BP_LEADTIME"`
  of the item's vendor (`OITM."CardCode"`); Product source = `SAP_Item_Information."VendorSource"`
  (`D`/`I` = the file's `Dom`/`Int'l`; also `OITM."U_V33_Origin"` USA/INTL); IStatus =
  `SAP_Item_Information."ISTATUS"`; DCS = `SAP_Item_Information."DCS_CODE"`. Gap: only 132 of
  3,734 active vendors have a lead time filled in, so items from other vendors will come back blank.
- Reviewed Wesley's `CalculatingQtysNeeded.xlsx` (item 86285): a weekly company-stock projection
  from today's YearWeek - start qty minus (1% average x product-group week % x 100) sold, floored
  at 0, plus PO arrivals at week end. Product group and week % come from
  `../1pct-average-calc/assets/Product_Groups.xlsx` / `Product_Group_Week_Percentage.xlsx`
  (`_Sales` column; all 318 rows matched). Arrival weeks 202706/202709/202715 = open POs 8716,
  8895, 8717 (`OpenQty` 708/881/708); `POR1."ShipDate"` (line delivery date), `OPOR."DocDueDate"`
  and `OPOR."U_V33_OrigETA"` all give those weeks for this item. Across all 2,627 open PO lines,
  ShipDate = DocDueDate on 2,167 and = OrigETA on 1,851; 98 open lines have a ShipDate already past.
- Built `scripts/qty-needed.js` (per Wesley): reads `<Desktop>/Qty_Needed_Input.xlsx` (Item, 1%
  Average, Company Qty, Open Stores), pulls everything else live from SAP, and writes
  `<Desktop>/<MM-DD-YY>-Qty_Needed.xlsx` - sheet `Qty Needed` (one row per item: ETA/LTD, qty
  needed, flags, open POs) and `Projection` (week by week). Stops before calculating if a required
  lead time is missing. Tested with `--today 2026-10-25`: 86285 = 0 and 66614 = 1,702 with
  "Advance 3rd PO# 8905" (as worked by hand); 86285's 40 projection weeks match
  `CalculatingQtysNeeded.xlsx`; ETA/LTD YRWK, weeks and LTD flag match Natalie's workbook for all 151
  items (the 7 FallWinter "Do not order" items are now blank, per the new rule). Qty needed is
  rounded up to a whole unit (confirmed by Wesley the same day, no case-pack rounding).
- **Moved `scripts/qty-needed.js` and its ETA/LTD, projection and Qty Needed rules to
  `../1pct-average-calc` (moved there 2026-10-25, per Wesley).** Removed the script, the two `business-rules.md` sections (now a pointer), the
  `data-sources.md` entries and the resolved `open-questions.md` items from here. The 2026-10-25
  entries above are kept as history. Re-tested there: same results (86285 = 0, 66614 = 1,702,
  Natalie's 151 items).

## 2026-10-30
- Per Wesley, `scripts/po-notes.js`: (a) Product = "Non retail" when every item on the PO is in
  the Not Retail department (`SAP_Item_Information.DCS_CODE` starting `NR` - supplies, signage,
  fixtures; all 30+ supply/signage POs logged so far match), replacing the "... (supply order)"
  summaries; (b) Shipment Arrival Date = latest `OPDN."CreateDate"` of the PO's non-cancelled
  goods receipts (blank if none). Tested on the 10/30 POs plus 8374 / 8930 / 8923.
- `scripts/ship-out-list.js` also takes PO numbers instead of a Source file (Wesley gave a PO list
  only): Seq = order given; items + vendor from `ORDERS_DETAILED_SUM_W_CM` + `SAP_BP_MASTER_DATA`
  (as in `po-notes.js`). Rerunning the 10-23 POs this way listed every item on each PO, while
  Wesley's Source had listed a curated subset. 30 of the 40 POs matched exactly; the extras were
  (a) items not received yet when the Source was made (e.g. 8373, 8375, 8454) and (b) older
  reorder items riding on a new-launch PO (8028, 8258, 8280, 8290, 8299). No clean rule for (b) -
  open question for Wesley. Labels also differ when the BP master name is longer than the name
  Wesley typed (e.g. "US Games Systems, In" vs "US Games").
- Built `Desktop/10-30-26-ShipOutList.xlsx` for 30 POs (264 items). All items at least partly
  received, one SAP document per PO; only 8342 mixes launches (74532, 86979 are older reorders
  next to 12 Holiday Fashion items) - flagged to Wesley, left in.

## 2026-11-08
- New sub-project **`DPS group allocation project/`** (per Wesley): calculates the per-store-group
  allocation qty by DPS code from sales history (store ranking by period x DCS group, then daily
  units of the top 30% of store x item pairs, x 3). Its own README, `docs/` (business rules,
  progress log) and `scripts/build-dps-table.js`; results git-ignored. Not wired into the
  allocation pipeline - `DPS_Code_allocation_table` is still the weekly input.

## 2026-11-09
- `scripts/po-notes.js` now writes to `Desktop\Claude files\` by default instead of the Desktop
  (per Wesley: all his output files go there). The folder is created if missing; `--out` still overrides.

## 2026-11-10
- New **`scripts/MinMax file/`**: `build-minmax.js` builds Wesley's MinMax upload xlsx (per item the
  DC row 000/0 then the stores, CODE/ID as text) from `stores.csv`, the 160 CODE/ID pairs of his
  `MinMaxFile.xlsx` reference (no longer on his Desktop). It reports any E-ACTIVE Store Directory store
  missing from the list and any ID mismatch; inactive listed stores are kept (Wesley, 2026-11-02).
  First run: `Desktop\Claude files\MinMax_2026-11-10.xlsx` for item 46279 (DC 10/20, stores 1/1).
- Wesley couldn't use that .xlsx: MinMax files must be built from his
  `P:\PlanAllocation\MinMax_Files\Information\Master file for Claude.xls` (copy, fill `Draft`, drop
  unused rows, the "end" row and cols M:N, reset names `draftdata` / `Replinishment` to A1:K<last row>),
  since they're uploaded through his Access form. Rebuilt as `Desktop\Claude files\MinMax_2026-11-10.xls`
  via Excel COM. `build-minmax.js` still produces only the plain xlsx; `stores.csv` matches the master.
- Rewrote `scripts/MinMax file/build-minmax.js` for that process: it checks the Store Directory and SAP
  (`EARTHBOUND.OITM`) for the items, then `fill-master.ps1` (Excel COM) copies the master, loads the rows
  (copies the master's text CODE/ID block per item; inserts rows above "end" past 8000), trims it, resets
  the names and reopens the file to verify every row. Default output `Desktop\Claude files\MinMax_<date>.xls`,
  never overwritten. Tested: 1 item (identical to the hand-made file), 3 items, 54 items (8640 rows).

## 2026-11-11
- `scripts/po-notes.js`: Shipment Arrival Date now shows "Waiting" when the PO has no goods receipt
  yet (was blank), per Wesley.

## 2026-11-12
- DPS group allocation project: Summer 1 (JE WO NK/10-13/No) rerun from SAP - 10/8/8/7/6/5/5, no
  longer provisional. `build-dps-table.js` now ignores pre-opening sales rows when deciding whether a
  new store has sales (547 Grand Junction). Details in the project's `docs/progress-log.md`.
- DPS group allocation project: no-history rule settled (anchored on calculated buckets, price slope
  from Wesley's Holidays ladder). See the project's `docs/business-rules.md` Step 2c.
- DPS group allocation project: full Holidays table built (`build-all-dps.js`, 4,290 DPS codes); thin-data
  issue to settle with Wesley before use.
- DPS group allocation project: min-10-pairs + order caps tried on the full Holidays table; price cap side
  effect to settle with Wesley.

## 2026-11-13
- DPS group allocation project: order rules switched to raising; one outlier still dominates (now
  upward). Averaging option put to Wesley.
- DPS group allocation project: order rules now average conflicting cells (weighted by pairs); outlier
  issue fixed. Strict A2 > B / B > D rule is the main remaining gap vs Wesley's table - put to Wesley.
- DPS group allocation project: pair daily units now = best 7-day window (per Wesley); JE WO NK/10-13
  Holidays -> 16/14/12/11/9/8/6. Full-table builder not switched yet.
- DPS group allocation project: rule is now best 7-day window + top 50%; full Holidays table rebuilt
  (JE WO NK/10-13 12/10/9/8/7/6/5 after the order step).
- DPS group allocation project: benchmark method + tiered order rules made permanent; full Holidays table
  rebuilt (`11-13-26-DPS_Allocation_All_Holidays_benchmark.xlsx`).
- DPS group allocation project: price order forced (pricier bucket lowered, then C decreased where the
  tier rule needs it); full Holidays table now meets every order rule.

## 2026-11-15

- Wesley pasted his Power BI DAX for the DPS Code. Saved as `dps-code.js` (documented in
  `docs/business-rules.md`, "DPS Code formula"). Checked against live SAP for the 533 items:
  487 match; the 46 differences are all price drift (SAP current sale price vs the 10-11 file) -
  every unchanged-price item matches, including S/M -> M and L/XL -> L. New
  `scripts/compare-dps-code.js`. Item info is still read from the assets file; SAP-sourced item info
  not wired in yet (open: which price to use).
- **Item info now built from SAP (Wesley, 2026-11-15):** tested on a 997-item list - SAP +
  `dps-code.js` reproduced his Excel file in all 13 columns. New
  `scripts/import-item-information-from-sap.js [--dry-run]` loads `Item_Information_Complete_for_Replenishment`
  for the items in `ItemReplenishment` (run after the Items_for_Replenishment import); the Excel file
  is no longer a weekly input (old script kept as manual fallback). Loaded once live: 533 items, no
  warnings. vs the 10-11 Excel data: status changed on 89 items, price on 47 (DPS on 46), markdown flag
  on 42 - SAP drift since 10-11, so rerunning the 10-11 allocation now would give slightly different
  results. Weekly inputs are now 8 files.
- Deleted `assets/Item_Information_Complete_for_Replenishment.xlsx` (no longer an input; still in git history). `compare-dps-code.js` now takes the xlsx path as an argument; `import-item-information.js` documented as a manual fallback.

## 2026-11-15 (allocation run)

- Weekly refresh, 997 items (up from 533), 8 weekly inputs (item info built from SAP). Ran
  `usp_RunAllocation` (~34s): 143,568 rows, 9,047 blocked, 92,471 units, 23,943 ship lines. Store 470
  request file was all zeros (clears the table - `import-ecommerce-allocation.js` fixed to do that
  instead of aborting and leaving last week's 25 requests behind).
- Compared with Wesley's manual grid (`11-15-26_WO_Final_V1_allocation_to_compare.xlsx`, unpivoted to
  `_long.csv`): **44 discrepancies** of ~23.9k lines. 7 = known DC-boundary pattern (Wes ships the raw
  leftover < case: 20841, 97566, 98546, 98410, 16472, 97653, 99069). The other 37 = one cause: Wes
  serves stores **513** (D, rank 114) and **479** (C, rank 58) ahead of stores we rank higher
  (14 items for 513, 3 for 479). In `Pattern_Store_Group`, 479/513/547 are the only stores with the
  SAME rank in all 11 patterns (58/114/139) - possible placeholders. Moving 513 to ~rank 50 in a
  simulation cuts the discrepancies 44 -> 13. Open question to Wesley: how should 513/479/547 rank?
- Wesley then supplied `NewAllocation.xlsx` (re-done manual allocation; 140 stores x 997 items, 23,950 lines, 92,515 units). Compared with our 11-15 run: **7 discrepancies**, all the known DC-boundary pattern (Wes ships the raw leftover < case: 20841, 97566, 98546, 98410, 16472, 97653, 99069). The 37 rows tied to stores 513/479 now match. Saved as `Claude_results/11-15-26-Discrepancies_Check_NewAllocation.csv`; no pipeline change was needed.
- Markdown leftover push (Wesley, 2026-11-15): after the run 13 markdown items (EBT Mark down = Y) had 1,755 DC units left (all stores' base needs already met, no initial-adjustment cuts). New `scripts/push-markdown-leftover.js` pushes the leftover to stores in Pattern_Store_Group rank order (GroupRank as used by the run): repeated passes, each store up to its base qty per pass, whole cases, AllowSend=Y only (all 14 exclusion rules kept), 470 excluded. Output is the additional qty (`Claude_results/11-15-26-Markdown_Leftover_Push.csv`, 498 rows, 1,753 units); 97653's 2 units (< 1 case) stay in the DC. Read-only - AllocationResults unchanged.
- Base allocation review (Wesley, 2026-11-15): new read-only `scripts/base-allocation-review.js` compares each allowed item/store combo's base (vw_AllocationBase) with the last 28 days of salesfact sales; flags combos where Sold4Wks > base (weeks of cover < 4), suggests base = 4-week sales rounded up to cases. First run: 754 of 133,667 combos flagged (103 out of stock), 198 items, 123 stores, +2,718 units suggested; 579 from DPS_Code bases, 175 from Item_Code overrides. Stores 362 (66 items), 333 (42), 469 (33) stand out - possible store-group issue. Output `Claude_results/11-15-26-Base_Allocation_Review.csv`.
- **Agreed workflow (Wesley, 2026-11-15), not built yet:** the weborder run always stays as today; afterwards ask whether to run again with a sales-based top-up: SuggestedBase = plain last-3-weeks sales per item/store combo (only where > current base); DC leftover after the normal run is pushed best rank -> worst, each store up to its SuggestedBase, whole cases only, partial top-ups (in whole cases) allowed, same blockings, 470 excluded; one combined final file (normal + top-up). `scripts/base-allocation-review.js` (now plain-sales SuggestedBase, still 4-week window) is the starting point.
- **Window changed to 3 weeks (Wesley, 2026-11-15):** `scripts/base-allocation-review.js` now uses the last 21 days of sales and plain (unrounded) SuggestedBase = 3-week sales (columns `Sold3Wks`, weekly velocity = sold/3). Test run: 323 of 133,667 combos flagged (61 out of stock), 122 items, 99 stores, +642 units - fewer than the 4-week version (754 / +2,718 rounded / +1,644 plain). The earlier `Claude_results/11-15-26-Base_Allocation_Review.csv` is still the old 4-week/rounded output; regenerate before use.
- **Workflow clarified (Wesley, 2026-11-15):** Step 1 = the normal weborder run under current rules only. The markdown leftover push (`scripts/push-markdown-leftover.js`) is NOT part of Step 1 (it never was wired into `usp_RunAllocation` - separate read-only script). After Step 1, ask Wesley two optional follow-ups: (a) push the leftover markdown items? (b) apply the 3-week-sales SuggestedBase top-up (spec above)? `Claude_results/11-15-26-Base_Allocation_Review.csv` regenerated with the 3-week window (323 combos flagged, 61 out of stock, 122 items, 99 stores, +642 units; plain unrounded SuggestedBase).
- **Markdown push rules revised (Wesley, 2026-11-15):** `scripts/push-markdown-leftover.js` now pushes only to groups A1/A2/A3/B/C (D and E skipped) in gradual rounds of +5/+4/+3/+2/+1 units per store (A1..C), every store in a group gets the same amount, rank decides who is skipped when the leftover runs out, whole cases only, stop when < 1 case. Per-store amounts are ordered A1 > A2 > A3 > B > C on every item (checked); group totals are not (A1 has 1 eligible store per item, B ~38). Re-run on 11-15 data: 674 rows, 1,753 units, 12 items; nothing to blocked stores or D/E. (Old base-driven version superseded.)
- Markdown push ordering clarified (Wesley, 2026-11-15): "each group more overall" = the AVERAGE amount per store in the group goes A1 > A2 > A3 > B > C (not group totals) - the implemented rule satisfies it. Example workbook for 91279/91280: `Claude_results/11-15-26-Markdown_Push_Example_91279_91280.xlsx` (Summary, Rounds, store sheets).
- **Markdown push - final rules (Wesley, 2026-11-15):** `scripts/push-markdown-leftover.js` rewritten to work like Step 1 with a rising base: target = group base + round x step (A1 +3, A2 +3, A3 +3, B +2, C +1 units, max 200 rounds); each store gets target - (on-hand + in-transit + Step 1 shipped + already pushed), rounded up to whole cases, partial in whole cases when the leftover is short; groups A1-C only, best rank first, same blockings, 470 excluded. 11-15 data: 629 rows, 1,753 units, 12 items, all placed (1-8 rounds); none to ineligible stores. Higher groups get more per store on average (A1 >= A2 >= A3 > B > C; A1/A2/A3 tie on items finished in round 1 because their step is the same). `Markdown_Push_Example_91279_91280.xlsx` was built for the OLD fixed-step rules and is outdated.
- Rebuilt the 91279/91280 push example for the final rules: `Claude_results/11-15-26-Markdown_Push_Example_91279_91280_v2.xlsx` (Summary, Rounds, store sheets, worked example; matches the push CSV exactly). The older file without `_v2` is outdated (old fixed-step rules) - it was open in Excel so it could not be overwritten.
- Simplified explanation workbook for item 91279 only: `Claude_results/11-15-26-Markdown_Push_91279_Simple.xlsx` (plain-words sheet with the base reached by each group, base round by round, store detail). Matches the push CSV exactly.
- **Markdown push steps changed (Wesley, 2026-11-15):** target raised per round by A1 +2, A2 +2, A3 +2, B +2, C +1 units (was +3/+3/+3/+2/+1) in `scripts/push-markdown-leftover.js`. Re-run on 11-15 data: 703 rows, 1,753 units, all 12 items placed. 91279: 7 rounds, 72 stores; average push per store A1 14, A2 8, A3 6.6, B 6.1, C 0.8. Simple 91279 explanation workbook regenerated (`Claude_results/11-15-26-Markdown_Push_91279_Simple.xlsx`).
- **Sales-based top-up built and applied (Wesley, 2026-11-15):** `scripts/sales-topup.js`. SuggestedBase = plain last-3-weeks sales per item/store combo (only where > base); leftover after Step 1 and the markdown push is given best rank -> worst, each store topped up to its SuggestedBase net of on-hand + in-transit + earlier shipments, whole cases (partial in whole cases), blockings kept, 470 excluded. 11-15 result: 751 items had leftover; 275 combos flagged, 122 topped up (448 units, 67 items; 153 flagged combos already held enough stock; DC ran out on only 2 items). Combined file (Step 1 + markdown push + top-up): 24,100 lines, 94,672 units, $1,948,793.77 at current sale price. New `scripts/allocation-totals.js` gives total qty and value (Wesley wants both reported after every run).

## 2026-11-16 - CL On-order / Received $ at landed cost

- New `scripts/OnOrder and Rcvd/fill-onorder-rcvd.js`: fills the `<date>-CL_OnOrder_and_Rcvd.xlsx`
  workbook from the `onorderandrcvdmonth.csv` export. $ = qty x SAP LCost (`LCO`); row = item's SAP
  DCS Code, column = arrival month (`M10Y26` -> "Oct - 2026"). "On Order Inventory Units" go to the
  on-order block (C5:O11), "Received Inventory Units" to the received block (C15:O21), matching the
  workbook headings. Lists anything it can't place (DCS not on the sheet, month outside the columns,
  item missing from SAP / no LCost). 11-16 run: on-order $1,767,094.92, received $3,013,947.19.
- **Landed cost estimate rule added (Wesley, 2026-11-16):** for items with no SAP `LCO` (blank or 0, common for new
  items) the script now estimates landed cost from `ItemCost`, using the vendor of the item's latest non-cancelled
  PO (`OPOR`/`POR1`): domestic x 1.05, international x (1 + PER_DCS from
  `Open-to-buy/assets/EST_ DCS_Landed_Percentage.xlsx`). Unknown vendor type or a DCS missing from that file -> item
  left out and listed. Output splits each total into real SAP LCO vs estimated. Refilled 11-16 workbook: on-order
  $5,296,052.27 ($1,851,594.42 SAP LCO + $3,444,457.85 estimated), received $3,013,947.19 (all SAP LCO); no CL
  item left out. SAP LCO is live: CL WO DR Nov on-order at SAP LCO rose from $77,899 to $130,621 between the
  morning and afternoon runs as real landed costs were entered.

## 2026-11-18 - West Coast clothing: initial allocation weeks of supply

- New `scripts/West Coast clothing review/initial-allocation-wos.js` (for Will Ables' question on
  West Coast clothing availability). Per item/store combo for launch code "26 Fall Fashion",
  Clothing, at 12 western stores (420, 438, 442, 444, 445, 447, 450, 454, 495, 526, 531, 545):
  first DC receipt date + initial qty from `EARTHBOUND.OINM` (TransType 67, Ref2 ITR/HDQ, all
  postings on the first date summed), salesfact sales in weeks 1-4 from that date, avg weekly
  sales, weeks of supply = initial qty / avg weekly sales (flag < 4), extra DC units days 1-55.
  Output to Desktop\Claude files (`West_Coast_Clothing_26_Fall_Fashion_Initial_WOS_<date>.xlsx`).
- 11-18 result: 283 items, 3,396 combos received, 3,152 with 4 full weeks. Only 62 (2%) under 4
  weeks of supply, and all but one of those got more DC units within 8 weeks. Store-level initial
  weeks of supply 7.9 (444 Vancouver) to 15.2 (447 NorthTown); 1,330 combos (42%) sold nothing in
  4 weeks. Initial qty per item (= per size) is small: 1-2 units on ~51% of combos.
- New `scripts/West Coast clothing review/clearance-company-comparison.js`: clothing clearance
  penetration (units, $, share of sales, by launch year), inventory availability (items in stock,
  weeks of supply, full-price weeks of supply, clothing sales rank) and 26 Fall Fashion full-price
  sell-through for the same 12 stores vs the company average (139 open stores) and size-tier
  averages. Clearance = Sales_Inventory_analysis "discounted item" rule (>5% off retail AND EBT
  Markdwn = Y); sales = last 4 complete weeks; clearance-sales share uses current status. Output
  `West_Coast_Clothing_Clearance_and_Company_Comparison_<date>.xlsx` in Desktop\Claude files.
- 11-18 result: 12 stores vs company - clothing clearance $ 26% vs 24% (4-Avg tier 26%), clothing
  weeks of supply 17.0 vs 17.3, items in stock 812 vs 781, 26 Fall Fashion 4-week full-price
  sell-through 36% vs 37%. ~80% of clothing clearance units everywhere are 2026 launches.

## 2026-11-24 - CL On-order / Received workbook retired

- Wesley no longer uses the `<date>-CL_OnOrder_and_Rcvd.xlsx` workbooks, so `scripts/OnOrder and Rcvd/fill-onorder-rcvd.js`
  (the only code that filled them) was removed. The landed cost estimate rule it used lives on in Open-to-buy
  `refresh-pos.js` / `business-rules.md`. The workbooks in Desktop\Claude files\Sunny IBM email were left in place.

## 2026-11-28 - SAP in-transit source found

- Wesley gave a known-correct data point (item 98113, store 390: in-transit 24, on-hand 0) and asked
  for a source that shows it. On-hand 0: `INVN_SBS_QTY_V` and `OITW`. In-transit 24: HANA
  `REPORTUSER."SAP_XFER_BOTH_CHANNELS"` (delivery 274681, status 'In transit').
- Validated chain-wide against the 11/21 `Stores_Qtys_and_MinMax.xlsx`: DC->store rows unreceived at
  the start of 11/21 reproduce all 21,334 manual in-transit rows (21,319 exact qty). All differences
  are stores 428/472, whose 11/21 receipts posted to SAP in the 9pm batch. Details in
  `data-sources.md`; whether to replace the manual in-transit is open in `open-questions.md`.
  Pipeline unchanged.
- Decision (Wesley, same day): keep the manual in-transit for now; no pipeline change.
- Built `scripts/in-transit-from-sap.js` (Wesley's rules: open store sales orders with no delivery
  count their open qty; deliveries count until received, whatever the order's status; leftover
  open lines after a delivery don't count). Read-only CSV output with an optional compare against
  the manual file; pipeline still uses the manual file. See `data-sources.md`.
- Store receipt timing traced: SAP's receipt is the ITR -> store transfer (evening batch, date
  only). The Prism-side ASN/voucher status table `PRISM_ASN_STATUS` links by SAP GR # but stopped
  updating 9/15 - asked Netto (open-questions.md) whether it can be restored.
- `in-transit-from-sap.js` reworked into THE in-transit source for any question (Wesley): lookup
  by `--item`/`--store`, `--detail` lists the SO / delivery documents, no CSV unless `--out`,
  `getInTransit()` exported for other scripts.
- Compared my filled `Complete_the_qtys` grid with Wesley's Original (97.4% of cells equal). His file
  leaves out unshipped sales orders (+5,480 in mine), shows full HDQ on-hand (-5,918), and excludes 6
  deliveries. RP vs SAP on-hand showed 3 of them (462 273283, 544 272509, 544 273128) were received in
  Retail Pro but never posted in SAP -> added rule 4 to `in-transit-from-sap.js` (not counted;
  chain 93,649 -> 90,410). The other 3 (334 x2, 467) aren't received anywhere; open question to Wesley.
- Wesley: use `in-transit-from-sap.js` for ALL on-hand + in-transit projects/questions from now on.
  Added on-hand (`--onhand`, `getOnHand`: stores INVN_SBS_QTY_V, 470 OITW, HDQ on-hand - committed)
  and `--fill-grid` (the Complete_the_qtys grids); verified the grid fill reproduces the 11/28 file
  cell for cell (117,450 / 117,450).
- Added rule 5 to `in-transit-from-sap.js` (Wesley): open store->store transfers count as in-transit
  for the receiving store (`TransferNotReceived`); the sender's RP on-hand already drops at send
  (verified on all 53 open transfers). +4,471 units; HDQ->470 / from-470 transfers left out with a
  warning. `--no-store-transfers` to turn off.
- Added rule 6 (Wesley): open HDQ -> 470 (any HDQ -> store) transfer requests count as in-transit
  for the receiving store, and come off HDQ on-hand (SAP doesn't commit them; one inventory transfer
  later moves HDQ -> 470 directly). None open on 11/28; checked the filter on past request 8688.

## 2026-11-28 (allocation run)

- Weekly refresh (810 items), 8 files validated clean, imported, SAP item info rebuilt. Store 470 request is now populated (188 items, 3,310 requested; 3,246 allocated).
- **One-off override for THIS run only (Wesley, 2026-11-28):** store 400 set to Store group A2 in all 11 DCS patterns in the Pattern_Store_Group DATABASE table (after the PSG import, before the run); ranks unchanged; `assets/Pattern_Store_Group.xlsx` untouched. Reason: Wesley's manual process treats 362/400 as A2 (see 11-21 comparison). Not a standing rule - Wesley will say if another change is needed; the helper script was dropped, and the next PSG import reloads the file's groups.
- Result: 810 items, 116,640 rows, 7,159 blocked, 47,324 units, $872,949.54 at current sale price. Store 400 = group A2 on all 810 items (403 units).
- 11-28 comparison with Wesley's `WO_allocation_long.csv`: **21 discrepancies** of ~12.7k lines. 13 = the DC-leftover-under-a-case pattern (Wes ships the raw leftover). 8 = store 470: ecommerce requests that are not whole cases (49926 48/case 25, 3786 24/case 18, 33427 23/case 4, 83687 12/case 24, 99218 12/case 18, 99379 and 99382 10/case 4) - Wes ships the exact request, we floor to cases per the 09-12 rule (incl. 470); plus knock-on 417/99379. Open question to Wesley: should 470 ship its exact request? Store 400 = A2 test matched.
- 11-28 3-week sales top-up applied at Wesley's request: 364 combos (200 new lines / 164 increases), 1,240 units, $29,951.40, 144 items, 113 stores; 788 combos flagged, the rest already had enough stock; DC leftover ran out on 8 items (all case 1). Combined file 48,564 units / $902,900.94 vs Step 1 47,324 / $872,949.54. No markdown push this run.

## 2026-12-03
- `scripts/po-notes.js` formatting, per Wesley: Item #s (col F) is middle-aligned when Number of items
  (col G) is 1 or 2, else top-aligned; HDQ received status (col M) is Calibri 10, wrapped, and colored
  by status - "SAP rcvd" #CCFFCC fill / black font, "SAP not rcvd" #FCE4D6 / red, "SAP part rcvd" #F8CBAD / red.
- `scripts/po-notes.js`: "Waiting" in Shipment Arrival Date (col D) gets #A6A6A6 fill, white Calibri 11, wrapped
  (per Wesley; dates keep the template style).
- New weekly process (Wesley): **Inventory in Warehouse Report** -
  `scripts/Inventory in Warehouse Report/build-inventory-in-warehouse-report.js` (format from `template.xlsx`
  in the same folder = Wesley's 12-03-26 example). Live from SAP: items with DC Supply (HDQ OnHand -
  IsCommited) > 0, "Not Retail" left out, grouped Y/Active (replenishment), N/Active (loose incense),
  N/Inactive (on hold); other combos and other departments are reported and left out (Wesley). Cost =
  HDQ average cost (OITW.AvgPrice, Wesley's answer) - note Wesley's example had the item-master Cost
  (`ItemCost`, e.g. 9159 $4.20 vs HDQ avg $5.50). On-hold check: "ok" if never delivered HDQ -> retail
  store (ODLN/DLN1, C00xxx, not C00470, not canceled) or first such delivery created this Sun-Sat week,
  else "To be checked" (red). Q3 keeps the fixed 24. Output `Desktop\Claude files\<MM-DD-YY> Inventory in
  Warehouse Report.xlsx`. 12-03 run: 840 / 24 / 87 items, 32 to be checked (mostly the 11/23 launch items
  that were set N/Inactive on 11/27-12/02).

## 2026-12-03
- `scripts/MinMax file/build-minmax.js` gained `--dc-only` (Wesley: "I only need the min/max for the DC"):
  one DC row (000/0) per item, specs `item:dcMin/dcMax`; `fill-master.ps1 -DcOnly` does the rest as before.
  First run: `Desktop\Claude files\MinMax_2026-12-03.xls`, 20 items from his DCminmax.xlsx.
- Inventory in Warehouse Report corrections (Wesley): the headers Case qty, DC Supply, Cost, Price, EBT Store,
  EBT Markdown, Weborder, Web View and Status (column P) are now centered
  (`build-inventory-in-warehouse-report.js`), and the P2:P4 conditional-formatting rule's font is black
  #000000 (`template.xlsx`). Applied to `Desktop\Claude files\12-03-26 Inventory in Warehouse Report.xlsx` too.
- Inventory in Warehouse Report: Cost switched to the item-master Cost (`SAP_Item_Information.ItemCost`),
  per Wesley - no longer HDQ average cost. Rebuilt the 12-03-26 file; Cost now matches Wesley's example
  on every common item.
- Added the user-level skill `dc-inventory-report` (`~/.claude/skills/dc-inventory-report/SKILL.md`,
  Wesley's machine) for the weekly Inventory in Warehouse Report: runs the builder script and lists the
  rules and what to report.

## 2026-12-07 - Store restock request review (523 Corpus Christi)
- New `scripts/Store product requests/store-request-review.js --store <code> --items a,b-c,...`: per item HDQ DC Supply, 470 on-hand, store on-hand + in-transit (in-transit-from-sap.js), first receipt at the store, 4/8-week sales, weeks of supply, need to 8 weeks, and suggested store senders (sender keeps 8 weeks; same state first). Output `<MM-DD-YY> <store> Restock Request Review.xlsx` in Desktop\Claude files.
- 523 request (17 styles, 59 items, item numbers found on earthboundtrading.com): DC has almost nothing (only 99282 and 2 butterfly jacket sizes); 161 units could come from other stores, mostly Texas. 99285, 99284 and the butterfly jacket 99032-99036 were never sent to 523 (limited ~57-store distribution) - 470 holds 63 / 55 / 125.
- Same day: added `--max-senders N` (exhaustive best set of up to N sending stores, most units covered; `--same-state` limits to the store's state). For 523, 4 Texas stores cover 114 of 161 units (any state: 121 from CO/AR/WI). Built the 4 transfers (326 Deerbrook 48, 376 Stonebriar 25, 481 Waco 22, 321 Lubbock 19; $4,299.30) with Sales_Inventory_analysis build-transfer-instructions.js; xlsx + PDF + plan JSON in Desktop\Claude files\523 transfers.
