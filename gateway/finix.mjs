// Finix hosted checkout for one existing IGL invoice. No payment credentials,
// amounts, tenant references or transfer IDs are accepted from the customer.
import { readFileSync } from "node:fs";
import { createPaymentLink, getPaymentLink, getPaymentAttempts, getTransfer, getTransferReversals } from "../platform/ops/src/finix.js";
import { ApiError, E, json } from "../platform/api/src/lib/http.js";

const mismatch = () => E.conflict("Finix payment could not be matched to this invoice. Contact billing support.");
const pending = () => json({ status: "pending" }, 202);
export const secret = (env, key) => env[key + "_FILE"] ? readFileSync(env[key + "_FILE"], "utf8").trim() : env[key];
const https = value => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) throw Error("Expected a secure Finix checkout URL");
  return url;
};

export function configureFinix(env) {
  if (!env.IGL_FINIX_CHECKOUT || env.IGL_FINIX_CHECKOUT === "off") return null;
  // The shared ops client's legacy default is live. Require explicit sandbox
  // settings and construct a fresh config with no base URL override.
  if (env.IGL_FINIX_CHECKOUT !== "sandbox" || env.FINIX_ENV !== "sandbox" ||
      env.IGL_ENV !== "sandbox" || env.IGL_COMMERCIAL_MODE !== "managed" || env.FINIX_BASE_URL) {
    throw Error("Finix checkout requires an isolated managed sandbox and FINIX_ENV=sandbox");
  }
  const client = { FINIX_ENV: "sandbox", FINIX_USERNAME: secret(env, "FINIX_USERNAME"), FINIX_PASSWORD: secret(env, "FINIX_PASSWORD") };
  const merchant = env.FINIX_MERCHANT_ID, application = env.FINIX_APPLICATION_ID;
  if (!client.FINIX_USERNAME || !client.FINIX_PASSWORD || !/^MU[a-zA-Z0-9]+$/.test(merchant) || !/^AP[a-zA-Z0-9]+$/.test(application)) {
    throw Error("Missing Finix sandbox credentials, merchant or application ID");
  }
  const terms = https(env.FINIX_TERMS_URL).href;
  const origin = env.FINIX_CHECKOUT_ORIGIN ? https(env.FINIX_CHECKOUT_ORIGIN).origin : null;
  return { client, merchant, application, terms, origin };
}

export async function provider(call) {
  try { return await call(); }
  catch { throw new ApiError(502, "Finix unavailable", "Unable to verify payment with Finix."); }
}

export async function finixInvoice({ config, tenant, invoiceId, action, get, run, payment, principal, audit }) {
  if (!config?.origin) throw E.notFound();
  const { client, merchant, application, origin, terms } = config;
  const invoice = await get(`SELECT i.*, t.plan_id, t.end_at, a.state AS account_state
    FROM commercial_invoices i JOIN commercial_terms t ON t.id=i.term_id AND t.tenant_id=i.tenant_id
    JOIN commercial_accounts a ON a.tenant_id=i.tenant_id WHERE i.id=? AND i.tenant_id=?`, invoiceId, tenant);
  if (!invoice) throw E.notFound();
  if (invoice.status === "paid" && action === "verify") return json({ status: "paid" });
  if (invoice.status !== "open" || invoice.amount_minor <= 0 || invoice.currency !== "USD" ||
      invoice.end_at <= Date.now() || !["developer","business"].includes(invoice.plan_id)) throw mismatch();
  if (action === "checkout" && invoice.account_state !== "active") throw E.forbidden("Account suspended");
  const existing = await get("SELECT * FROM commercial_finix_checkouts WHERE invoice_id=? AND tenant_id=?", invoiceId, tenant);
  let link;
  if (!existing) {
    if (action !== "checkout") throw E.notFound("Start checkout first");
    const reserved = await run(`INSERT OR IGNORE INTO commercial_finix_checkouts
      (invoice_id,tenant_id,merchant_id,application_id,environment,created_at) VALUES(?,?,?,?,'sandbox',?)`,
    invoiceId, tenant, merchant, application, Date.now());
    if (reserved.changes !== 1) throw mismatch();
    link = await provider(() => createPaymentLink(client, {
      merchant_id: merchant, nickname: "IGL " + invoice.plan_id + " " + invoiceId,
      payment_frequency: "ONE_TIME", is_multiple_use: false, allowed_payment_methods: ["PAYMENT_CARD"],
      amount_details: { amount_type: "FIXED", currency: invoice.currency, total_amount: invoice.amount_minor },
      additional_details: { terms_of_service_url: terms, expiration_in_minutes: 60 },
      tags: { app: "idme", tier: invoice.plan_id, invoice: invoiceId }
    }));
  } else {
    if (!existing.link_id || existing.merchant_id !== merchant || existing.application_id !== application ||
        existing.environment !== "sandbox") throw mismatch();
    link = await provider(() => getPaymentLink(client, existing.link_id));
  }
  if (!/^payment_link_[a-zA-Z0-9_-]+$/.test(link.id) || (existing && link.id !== existing.link_id) ||
      link.merchant_id !== merchant || link.application_id !== application || link.is_multiple_use !== false ||
      link.payment_frequency !== "ONE_TIME" || link.amount_details?.amount_type !== "FIXED" ||
      link.amount_details.currency !== invoice.currency || link.amount_details.total_amount !== invoice.amount_minor ||
      link.tags?.app !== "idme" || link.tags.tier !== invoice.plan_id || link.tags.invoice !== invoiceId) throw mismatch();
  if (!existing) {
    const bound = await run("UPDATE commercial_finix_checkouts SET link_id=? WHERE invoice_id=? AND tenant_id=? AND link_id IS NULL",
      link.id, invoiceId, tenant);
    if (bound.changes !== 1) throw mismatch();
    await audit(principal, tenant, "finix_checkout", { type: "invoice", id: invoiceId }, { linkId: link.id, environment: "sandbox" });
  }
  if (link.state === "ACTIVE") {
    if (action === "verify") return pending();
    const url = https(link.link_url);
    if (url.origin !== origin) throw mismatch();
    return json({ status: "open", checkoutUrl: url.href, environment: "sandbox" });
  }
  if (link.state !== "COMPLETED") throw mismatch();

  // A redirect, completed link or caller-provided transaction alone never
  // settles an invoice. Follow the exact Finix attempt to the underlying debit.
  const page = await provider(() => getPaymentAttempts(client, link.id));
  const attempts = page._embedded?.transfer_attempts;
  if (!Array.isArray(attempts) || page.page?.next_cursor || page._links?.next?.href) throw mismatch();
  const succeeded = attempts.filter(a => a.state === "SUCCEEDED");
  if (!succeeded.length) return pending();
  const [attempt] = succeeded;
  if (succeeded.length !== 1 || attempt.entity_id !== link.id ||
      attempt.merchant_id !== merchant || attempt.amount !== invoice.amount_minor ||
      attempt.currency !== invoice.currency || !/^TR[a-zA-Z0-9]+$/.test(attempt.transfer_id)) throw mismatch();
  const transfer = await provider(() => getTransfer(client, attempt.transfer_id));
  if (transfer.id !== attempt.transfer_id || transfer.type !== "DEBIT" || transfer.merchant !== merchant ||
      transfer.application !== application || transfer.amount !== invoice.amount_minor || transfer.currency !== invoice.currency ||
      transfer.state !== "SUCCEEDED") throw mismatch();
  const reversals = await provider(() => getTransferReversals(client, transfer.id));
  if (!Array.isArray(reversals._embedded?.transfers) || reversals._embedded.transfers.length ||
      reversals.page?.next_cursor || reversals._links?.next?.href) throw mismatch();
  return payment(principal, tenant, invoiceId, "paid", {
    eventRef: "finix:sandbox:" + transfer.id, amountMinor: transfer.amount, currency: transfer.currency
  }, "finix_verified_sandbox");
}
