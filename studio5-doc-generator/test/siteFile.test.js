// The Site file (lib/siteFile.js, decision 0006): a site's PI → work order → invoices → payments, and the two writes.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createSiteFile } = require("../lib/siteFile.js");

const SITE = "51111111-0000-0000-0000-000000000001";
const PI = "a0000000-0000-0000-0000-000000000001";
const PO = "b0000000-0000-0000-0000-000000000001";
const INV = "c0000000-0000-0000-0000-000000000001";
const PAY = "d0000000-0000-0000-0000-000000000001";

function fake() {
  const db = {
    site: [{ site_id: SITE, site_name: "Lobby", site_address: "Gurgaon", status: "active", client: { display_name: "Test Hotels" } }],
    v_site_dashboard: [{ site_id: SITE, total_invoiced: 118000, total_collected: 50000, normal_outstanding: 68000, retention_outstanding: 0, advance_balance: 0, billing_progress_pct: 50 }],
    v_po_summary: [{ site_id: SITE, po_id: PO, po_number: "WO-1", po_date: "2026-11-05", po_value: 236000, invoiced: 118000, yet_to_invoice: 118000, status: "active", document_id: "doc-po" }],
    proforma_invoice: [
      { site_id: SITE, pi_id: PI, pi_number: "PI-1", pi_date: "2026-11-01", amount: 236000, status: "converted", po_id: PO, document_id: null },
      { site_id: SITE, pi_id: "a0000000-0000-0000-0000-000000000002", pi_number: "PI-2", pi_date: "2026-11-25", amount: 59000, status: "sent", po_id: null, document_id: null },
    ],
    tax_invoice: [{ site_id: SITE, invoice_id: INV, invoice_number: "INV-1", invoice_date: "2026-11-10", gross_invoice_value: 118000, status: "issued", po_id: PO, document_id: null }],
    v_invoice_settlement: [{ site_id: SITE, invoice_id: INV, total_settled: 50000, remaining_balance: 68000, computed_status: "partially_paid" }],
    payment: [{ site_id: SITE, payment_id: PAY, payment_date: "2026-11-20", amount_received: 50000, payment_mode: "bank_transfer", payment_type: "invoice_settlement", utr_or_reference: "UTR1", document_id: null }],
    payment_allocation: [{ payment_id: PAY, invoice_id: INV, amount_allocated: 50000 }],
    document: [
      { site_id: SITE, document_id: "doc-po", file_url: "po/x_WO-1.pdf", file_name: "WO-1.pdf", document_type: "po" },
      { site_id: SITE, document_id: "doc-other", file_url: "other/y.pdf", file_name: "letter.pdf", document_type: "correspondence" },
    ],
  };
  const calls = { rpc: [], uploaded: [], removed: [] };
  const state = { rpcError: null };
  function from(table) {
    const f = [];
    const api = {
      select() { return api; }, order() { return api; }, limit() { return api; },
      eq(c, v) { f.push((r) => r[c] === v); return api; },
      in(c, vs) { f.push((r) => vs.includes(r[c])); return api; },
      then(res, rej) { return Promise.resolve({ data: (db[table] || []).filter((r) => f.every((x) => x(r))), error: null }).then(res, rej); },
    };
    return api;
  }
  return {
    db, calls, state, from,
    async rpc(name, args) { calls.rpc.push({ name, args }); return state.rpcError ? { data: null, error: state.rpcError } : { data: "new-id", error: null }; },
    storage: { from: () => ({
      async upload(path) { calls.uploaded.push(path); return { data: { path }, error: null }; },
      async remove(paths) { calls.removed.push(...paths); return { data: null, error: null }; },
      async createSignedUrls(paths) { return { data: paths.map((p) => ({ path: p, signedUrl: "https://signed/" + p })), error: null }; },
    }) },
  };
}

test("site file: the whole story in order, with totals, balances, matches and file links", async () => {
  const sb = fake();
  const f = await createSiteFile(sb).fileFor(SITE);
  assert.equal(f.site.client, "Test Hotels");
  assert.deepEqual(f.timeline.map((t) => t.kind + ":" + t.number), ["pi:PI-1", "work_order:WO-1", "invoice:INV-1", "payment:UTR1", "pi:PI-2"]);
  assert.equal(f.totals.work_orders, 236000);
  assert.equal(f.totals.outstanding, 68000);
  const inv = f.timeline.find((t) => t.kind === "invoice");
  assert.equal(inv.balance, 68000);
  assert.equal(inv.work_order, "WO-1");
  const pay = f.timeline.find((t) => t.kind === "payment");
  assert.deepEqual(pay.matched, [{ invoice_id: INV, invoice_number: "INV-1", amount: 50000 }]);
  assert.equal(pay.unmatched, 0);
  assert.equal(f.timeline.find((t) => t.kind === "work_order").file.url, "https://signed/po/x_WO-1.pdf");
  assert.deepEqual(f.open_pis.map((p) => p.pi_number), ["PI-2"], "only PIs without a work order");
  assert.deepEqual(f.open_invoices, [{ invoice_id: INV, invoice_number: "INV-1", balance: 68000 }]);
  assert.deepEqual(f.other_files.map((x) => x.name), ["letter.pdf"], "files not tied to a record are listed too");
});

test("site file: bad or unknown site", async () => {
  const s = createSiteFile(fake());
  await assert.rejects(() => s.fileFor("nope"), { code: "INVALID_PAYLOAD" });
  await assert.rejects(() => s.fileFor("51111111-0000-0000-0000-000000000099"), { code: "NOT_FOUND" });
  await assert.rejects(() => createSiteFile(null).fileFor(SITE), { code: "NOT_CONFIGURED" });
});

test("work order: checked here, file stored, saved by the tracker's function with the PIs it answers", async () => {
  const sb = fake();
  const s = createSiteFile(sb);
  await assert.rejects(() => s.recordWorkOrder({ site_id: SITE, po_number: "WO-2", po_date: "2026-11-26", total_value_with_gst: "0" }), /value/);
  await assert.rejects(() => s.recordWorkOrder({ site_id: SITE, po_number: "", po_date: "2026-11-26", total_value_with_gst: "100" }), /number/);
  await assert.rejects(() => s.recordWorkOrder({ site_id: SITE, po_number: "WO-2", po_date: "2026-11-26", total_value_with_gst: "100" }, { originalname: "x.exe", buffer: Buffer.from("x") }), /PDF/);
  const r = await s.recordWorkOrder({ site_id: SITE, po_number: " WO-2 ", po_date: "2026-11-26", total_value_with_gst: "1,18,000", pi_ids: "a0000000-0000-0000-0000-000000000002,junk" },
    { originalname: "WO 2.pdf", buffer: Buffer.from("%PDF") });
  assert.equal(r.po_id, "new-id");
  const call = sb.calls.rpc.at(-1);
  assert.equal(call.name, "docgen_record_work_order");
  assert.equal(call.args.p.po_number, "WO-2");
  assert.equal(call.args.p.total_value_with_gst, 118000);
  assert.deepEqual(call.args.p.pi_ids, ["a0000000-0000-0000-0000-000000000002"]);
  assert.match(call.args.p.file_url, /^po\/[0-9a-f-]{36}_WO_2\.pdf$/);
});

test("work order: a tracker refusal is shown as it is and the stored file is removed", async () => {
  const sb = fake();
  sb.state.rpcError = { code: "23505", message: "Work order WO-1 is already recorded for this site." };
  await assert.rejects(() => createSiteFile(sb).recordWorkOrder({ site_id: SITE, po_number: "WO-1", po_date: "2026-11-26", total_value_with_gst: "5" }, { originalname: "a.pdf", buffer: Buffer.from("x") }),
    { code: "DUPLICATE_NUMBER", message: /already recorded/ });
  assert.equal(sb.calls.removed.length, 1);
  assert.equal(sb.calls.removed[0], sb.calls.uploaded[0]);
});

test("payment: matching checked here, saved through docgen_record_payment, defaults applied", async () => {
  const sb = fake();
  const s = createSiteFile(sb);
  await assert.rejects(() => s.recordPayment({ site_id: SITE, payment_date: "2026-11-27", amount: "100", allocations: JSON.stringify([{ invoice_id: INV, amount: 150 }]) }), /more to invoices/);
  await assert.rejects(() => s.recordPayment({ site_id: SITE, payment_date: "2026-11-27", amount: "0" }), /amount received/);
  await assert.rejects(() => s.recordPayment({ site_id: SITE, payment_date: "27/11/2026", amount: "10" }), /date/);
  const r = await s.recordPayment({ site_id: SITE, payment_date: "2026-11-27", amount: "68,000", reference: "UTR9", payment_mode: "weird", allocations: JSON.stringify([{ invoice_id: INV, amount: "68000" }]) });
  assert.equal(r.payment_id, "new-id");
  const p = sb.calls.rpc.at(-1).args.p;
  assert.equal(sb.calls.rpc.at(-1).name, "docgen_record_payment");
  assert.equal(p.amount, 68000);
  assert.equal(p.payment_mode, "bank_transfer");
  assert.equal(p.payment_type, "invoice_settlement");
  assert.deepEqual(p.allocations, [{ invoice_id: INV, amount: 68000 }]);
  assert.equal(p.file_url, null);
});
