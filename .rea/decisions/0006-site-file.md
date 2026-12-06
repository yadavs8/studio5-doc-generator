# 0006 — Site file: one site's documents and money, from here

Status: accepted (2026-12-06). Owner chose "one front door, two engines" over merging the PO tracker into this app.
Builds on 0005. The tracker's side: its decision 0013 / migration_019.

A **📁 Site file** tab shows one tracker site in order — PI → client's work order → tax invoices → payments — with totals
(work orders, invoiced, received, still to receive, retention, not yet invoiced) from the tracker's money views, each
invoice's balance, what each payment paid, and signed one-hour links to every stored file.

From the same screen: **Work order received** (number, date, value with GST, scope, the PIs it answers, the file) and
**Payment received** (date, amount, mode, type, UTR, invoices it pays, advice file). Files go to the tracker's
`studio5-documents` bucket; the records are written only through the tracker's `docgen_record_work_order` /
`docgen_record_payment` (service role), so its accounting rules apply unchanged. A refused write removes its uploaded file.

Needs the internet (no offline queue: a payment must be matched against current balances). Code: `lib/siteFile.js`.
