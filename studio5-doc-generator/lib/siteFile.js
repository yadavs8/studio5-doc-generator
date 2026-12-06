// The "Site file": one site's whole story from the PO tracker (PI → work order → tax invoices → payments,
// with every stored file one tap away), and recording the client's work order and the payments received
// from here. The tracker keeps the accounts: its money views give the totals, and the two writes go through
// its own functions (migration_019, service-role key only). Decision 0006 (here) / the tracker's 0013.
const crypto = require("crypto");

const BUCKET = "studio5-documents";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_TYPES = {
  ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const MODES = ["bank_transfer", "cheque", "cash", "other"];
const TYPES = ["advance", "invoice_settlement", "retention_release", "other"];
const LINK_SECONDS = 60 * 60;

const err = (code, message) => Object.assign(new Error(message), { code });
const isUuid = (v) => typeof v === "string" && UUID.test(v);
const num = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : Number(String(v).replace(/[,₹\s]/g, "")));
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const cleanName = (name) => String(name || "file").replace(/[^\w.\- ]+/g, "").trim().replace(/\s+/g, "_").slice(-120) || "file";
// The tracker's answers on purpose (its rules, a bad value, a duplicate, not found): shown to the person as they are.
const REFUSAL = { "22023": "INVALID_PAYLOAD", "23514": "INVALID_PAYLOAD", "22P02": "INVALID_PAYLOAD", P0001: "INVALID_PAYLOAD", "23505": "DUPLICATE_NUMBER", P0002: "NOT_FOUND" };

function createSiteFile(supabase) {
  const need = () => { if (!supabase) throw err("NOT_CONFIGURED", "The PO tracker is not connected on this server."); };
  const rows = async (p) => { const { data, error } = await p; if (error) throw error; return data || []; };
  const refusal = (e) => (e && REFUSAL[String(e.code || "")] ? err(REFUSAL[e.code], String(e.message || "").slice(0, 300)) : e);

  /** Everything about one site, newest last, with signed links to the stored files (valid one hour). */
  async function fileFor(siteId) {
    need();
    if (!isUuid(siteId)) throw err("INVALID_PAYLOAD", "Pick a site.");
    const [site] = await rows(supabase.from("site")
      .select("site_id, site_name, site_address, status, client:client_id(display_name, legal_name, gstin)").eq("site_id", siteId).limit(1));
    if (!site) throw err("NOT_FOUND", "That site is not in the PO tracker.");

    const [dash, pos, pis, invoices, settle, payments, filed] = await Promise.all([
      rows(supabase.from("v_site_dashboard").select("*").eq("site_id", siteId).limit(1)),
      rows(supabase.from("v_po_summary").select("po_id, po_number, po_date, scope_description, status, document_id, po_value, invoiced, received_bank, yet_to_invoice, invoice_outstanding").eq("site_id", siteId).order("po_date", { ascending: true })),
      rows(supabase.from("proforma_invoice").select("pi_id, pi_number, pi_date, amount, subject, status, po_id, converted_invoice_id, document_id").eq("site_id", siteId).order("pi_date", { ascending: true })),
      rows(supabase.from("tax_invoice").select("invoice_id, invoice_number, invoice_date, taxable_value, gst_amount, gross_invoice_value, due_date, status, po_id, pi_id, document_id").eq("site_id", siteId).order("invoice_date", { ascending: true })),
      rows(supabase.from("v_invoice_settlement").select("invoice_id, total_settled, total_deducted, remaining_balance, computed_status").eq("site_id", siteId)),
      rows(supabase.from("payment").select("payment_id, payment_date, amount_received, payment_mode, payment_type, utr_or_reference, remarks, po_id, document_id").eq("site_id", siteId).order("payment_date", { ascending: true })),
      rows(supabase.from("document").select("document_id, file_url, file_name, document_type, doc_number, doc_date, uploaded_at").eq("site_id", siteId)),
    ]);
    const allocs = payments.length ? await rows(supabase.from("payment_allocation").select("payment_id, invoice_id, amount_allocated").in("payment_id", payments.map((p) => p.payment_id))) : [];

    // Files: those filed under the site, plus any a record points at that were filed without the site.
    const docs = new Map(filed.map((d) => [d.document_id, d]));
    const wanted = [...pos, ...pis, ...invoices, ...payments].map((r) => r.document_id).filter((id) => id && !docs.has(id));
    if (wanted.length) (await rows(supabase.from("document").select("document_id, file_url, file_name, document_type, doc_number, doc_date, uploaded_at").in("document_id", wanted))).forEach((d) => docs.set(d.document_id, d));
    const paths = [...docs.values()].map((d) => d.file_url).filter(Boolean);
    const urls = {};
    if (paths.length) {
      const { data } = await supabase.storage.from(BUCKET).createSignedUrls(paths, LINK_SECONDS);
      (data || []).forEach((s) => { if (s && s.signedUrl) urls[s.path] = s.signedUrl; });
    }
    const docOut = (id) => {
      const d = id && docs.get(id);
      return d ? { document_id: d.document_id, name: d.file_name || String(d.file_url).split("/").pop(), url: urls[d.file_url] || null } : null;
    };

    const settled = new Map(settle.map((s) => [s.invoice_id, s]));
    const poNo = new Map(pos.map((p) => [p.po_id, p.po_number]));
    const invNo = new Map(invoices.map((i) => [i.invoice_id, i.invoice_number]));
    const allocBy = {};
    allocs.forEach((a) => { (allocBy[a.payment_id] = allocBy[a.payment_id] || []).push({ invoice_id: a.invoice_id, invoice_number: invNo.get(a.invoice_id) || "", amount: r2(a.amount_allocated) }); });

    const timeline = [
      ...pis.map((p) => ({ kind: "pi", date: p.pi_date, id: p.pi_id, number: p.pi_number, amount: r2(p.amount), status: p.status, title: p.subject || "", work_order: poNo.get(p.po_id) || null, file: docOut(p.document_id) })),
      ...pos.map((p) => ({ kind: "work_order", date: p.po_date, id: p.po_id, number: p.po_number, amount: r2(p.po_value), status: p.status, title: p.scope_description || "", invoiced: r2(p.invoiced), yet_to_invoice: r2(p.yet_to_invoice), file: docOut(p.document_id) })),
      ...invoices.map((i) => {
        const s = settled.get(i.invoice_id) || {};
        return { kind: "invoice", date: i.invoice_date, id: i.invoice_id, number: i.invoice_number, amount: r2(i.gross_invoice_value), status: i.status, due_date: i.due_date,
          settled: r2(s.total_settled), balance: i.status === "cancelled" ? 0 : r2(s.remaining_balance), state: s.computed_status || i.status, work_order: poNo.get(i.po_id) || null, file: docOut(i.document_id) };
      }),
      ...payments.map((p) => ({ kind: "payment", date: p.payment_date, id: p.payment_id, number: p.utr_or_reference || "", amount: r2(p.amount_received), mode: p.payment_mode, type: p.payment_type,
        title: p.remarks || "", matched: allocBy[p.payment_id] || [], unmatched: r2(Number(p.amount_received) - (allocBy[p.payment_id] || []).reduce((t, a) => t + a.amount, 0)), file: docOut(p.document_id) })),
    ].sort((a, b) => String(a.date).localeCompare(String(b.date)) || ["pi", "work_order", "invoice", "payment"].indexOf(a.kind) - ["pi", "work_order", "invoice", "payment"].indexOf(b.kind));

    const d = dash[0] || {};
    const owner = new Set([...pos, ...pis, ...invoices, ...payments].map((r) => r.document_id).filter(Boolean));
    return {
      site: { site_id: site.site_id, site_name: site.site_name, site_address: site.site_address || "", client: site.client ? (site.client.display_name || site.client.legal_name) : "" },
      totals: {
        work_orders: r2(pos.reduce((t, p) => t + Number(p.po_value || 0), 0)),
        invoiced: r2(d.total_invoiced), received: r2(d.total_collected), outstanding: r2(d.normal_outstanding),
        retention: r2(d.retention_outstanding), advance: r2(d.advance_balance), billing_pct: d.billing_progress_pct == null ? null : Number(d.billing_progress_pct),
      },
      timeline,
      open_pis: pis.filter((p) => !p.po_id && !["cancelled", "rejected"].includes(p.status)).map((p) => ({ pi_id: p.pi_id, pi_number: p.pi_number, amount: r2(p.amount) })),
      open_invoices: timeline.filter((t) => t.kind === "invoice" && t.balance > 0.005).map((t) => ({ invoice_id: t.id, invoice_number: t.number, balance: t.balance })),
      work_orders: pos.map((p) => ({ po_id: p.po_id, po_number: p.po_number })),
      other_files: [...docs.values()].filter((x) => !owner.has(x.document_id)).map((x) => ({ ...docOut(x.document_id), type: x.document_type, number: x.doc_number || "", date: x.doc_date || "" })),
    };
  }

  /** Puts an uploaded file in the tracker's bucket under `folder/`; returns its path, or null for no file. */
  async function store(folder, file) {
    if (!file) return null;
    const ext = (String(file.originalname || "").match(/\.[a-z0-9]+$/i) || [""])[0].toLowerCase();
    if (!FILE_TYPES[ext]) throw err("INVALID_PAYLOAD", "Upload a PDF, a photo (JPG / PNG / WebP) or a Word file.");
    const path = `${folder}/${crypto.randomUUID()}_${cleanName(file.originalname)}`;
    const up = await supabase.storage.from(BUCKET).upload(path, file.buffer, { contentType: FILE_TYPES[ext], upsert: false });
    if (up.error) throw up.error;
    return path;
  }
  async function unstore(path) { if (path) await supabase.storage.from(BUCKET).remove([path]).catch(() => {}); }

  /** The client's work order: saved as a purchase order of the site, its file filed, the PIs it answers linked. */
  async function recordWorkOrder(body, file) {
    need();
    const p = {
      site_id: String(body.site_id || ""), po_number: String(body.po_number || "").trim().slice(0, 80), po_date: String(body.po_date || ""),
      total_value_with_gst: num(body.total_value_with_gst), taxable_value: num(body.taxable_value), gst_amount: num(body.gst_amount),
      scope_description: String(body.scope_description || "").trim().slice(0, 500),
      pi_ids: (Array.isArray(body.pi_ids) ? body.pi_ids : String(body.pi_ids || "").split(",")).map((x) => String(x).trim()).filter(isUuid),
    };
    if (!isUuid(p.site_id)) throw err("INVALID_PAYLOAD", "Pick a site.");
    if (!p.po_number) throw err("INVALID_PAYLOAD", "Enter the work order number.");
    if (!DATE.test(p.po_date)) throw err("INVALID_PAYLOAD", "Enter the work order date.");
    if (!(p.total_value_with_gst > 0)) throw err("INVALID_PAYLOAD", "Enter the work order value (with GST).");
    for (const k of ["taxable_value", "gst_amount"]) if (p[k] !== null && !(p[k] >= 0)) throw err("INVALID_PAYLOAD", "Amounts must be plain numbers.");
    const path = await store("po", file);
    try {
      const { data, error } = await supabase.rpc("docgen_record_work_order", { p: { ...p, file_url: path, file_name: file ? file.originalname : null } });
      if (error) throw refusal(error);
      return { po_id: data };
    } catch (e) { await unstore(path); throw e; }
  }

  /** A payment received, matched to the site's invoices, saved by the tracker's own record_payment(). */
  async function recordPayment(body, file) {
    need();
    let allocations = body.allocations;
    if (typeof allocations === "string") { try { allocations = JSON.parse(allocations || "[]"); } catch (e) { throw err("INVALID_PAYLOAD", "The invoice matching could not be read."); } }
    allocations = (Array.isArray(allocations) ? allocations : []).map((a) => ({ invoice_id: String(a.invoice_id || ""), amount: num(a.amount) })).filter((a) => a.amount);
    const p = {
      site_id: String(body.site_id || ""), payment_date: String(body.payment_date || ""), amount: num(body.amount),
      payment_mode: MODES.includes(body.payment_mode) ? body.payment_mode : "bank_transfer",
      payment_type: TYPES.includes(body.payment_type) ? body.payment_type : "invoice_settlement",
      reference: String(body.reference || "").trim().slice(0, 120), remarks: String(body.remarks || "").trim().slice(0, 500),
      po_id: isUuid(body.po_id) ? body.po_id : null, allocations,
    };
    if (!isUuid(p.site_id)) throw err("INVALID_PAYLOAD", "Pick a site.");
    if (!DATE.test(p.payment_date)) throw err("INVALID_PAYLOAD", "Enter the payment date.");
    if (!(p.amount > 0)) throw err("INVALID_PAYLOAD", "Enter the amount received.");
    if (allocations.some((a) => !isUuid(a.invoice_id) || !(a.amount > 0))) throw err("INVALID_PAYLOAD", "Each amount matched to an invoice must be above zero.");
    const matched = allocations.reduce((t, a) => t + a.amount, 0);
    if (matched - p.amount > 0.005) throw err("INVALID_PAYLOAD", "You matched more to invoices than the amount received.");
    const path = await store("payment_advice", file);
    try {
      const { data, error } = await supabase.rpc("docgen_record_payment", { p: { ...p, file_url: path, file_name: file ? file.originalname : null } });
      if (error) throw refusal(error);
      return { payment_id: data };
    } catch (e) { await unstore(path); throw e; }
  }

  return { fileFor, recordWorkOrder, recordPayment };
}

module.exports = { createSiteFile, FILE_TYPES };
