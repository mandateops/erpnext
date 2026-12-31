import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Action, auditRun } from "@mandateops/audit";
import config from "./audit.config.js";

const TODAY = new Date().toISOString().slice(0, 10);
const DUE_DATE = new Date(Date.parse(TODAY) + 7 * 24 * 60 * 60 * 1000)
  .toISOString().slice(0, 10);

async function apiJson(
  baseUrl: string,
  path: string,
  cookie: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "X-Frappe-Site-Name": "audit.localhost",
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep raw text
  }
  return { status: res.status, body };
}

async function login(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/method/login`, {
    method: "POST",
    headers: {
      "X-Frappe-Site-Name": "audit.localhost",
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ usr: "Administrator", pwd: "admin" }),
  });
  const loginText = await res.text();
  assert.equal(res.status, 200, `login failed (${res.status}): ${loginText}`);
  const cookies = res.headers.getSetCookie?.() ?? [];
  const sid = cookies.find((c) => c.startsWith("sid="))?.split(";")[0];
  assert.ok(sid, "missing sid cookie from login");
  return sid;
}

async function getCompanyAccounts(
  baseUrl: string,
  cookie: string,
): Promise<{ debitTo: string; incomeAccount: string; cashAccount: string }> {
  const res = await apiJson(baseUrl, "/api/resource/Company/Audit%20Co", cookie);
  assert.equal(
    res.status,
    200,
    `get Company failed (${res.status}): ${JSON.stringify(res.body)}`,
  );
  const d = res.body.data;
  assert.ok(d.default_receivable_account, `missing default_receivable_account: ${JSON.stringify(d)}`);
  assert.ok(d.default_income_account, `missing default_income_account: ${JSON.stringify(d)}`);
  assert.ok(d.default_cash_account, `missing default_cash_account: ${JSON.stringify(d)}`);
  return {
    debitTo: d.default_receivable_account,
    incomeAccount: d.default_income_account,
    cashAccount: d.default_cash_account,
  };
}

async function createSubmittedInvoice(
  baseUrl: string,
  cookie: string,
  accounts: { debitTo: string; incomeAccount: string },
  rate = 100,
): Promise<{ name: string; grand_total: number; outstanding_amount: number }> {
  const createRes = await apiJson(
    baseUrl,
    "/api/resource/Sales%20Invoice",
    cookie,
    {
      method: "POST",
      body: JSON.stringify({
        company: "Audit Co",
        customer: "Audit Customer",
        currency: "USD",
        conversion_rate: 1,
        posting_date: TODAY,
        set_posting_time: 1,
        due_date: DUE_DATE,
        debit_to: accounts.debitTo,
        items: [
          {
            item_code: "AUDIT-SVC",
            qty: 1,
            rate,
            income_account: accounts.incomeAccount,
          },
        ],
      }),
    },
  );
  assert.equal(
    createRes.status,
    200,
    `create Sales Invoice failed (${createRes.status}): ${JSON.stringify(createRes.body)}`,
  );
  const name: string = createRes.body.data.name;

  const submitRes = await apiJson(
    baseUrl,
    `/api/resource/Sales%20Invoice/${encodeURIComponent(name)}`,
    cookie,
    {
      method: "PUT",
      body: JSON.stringify({ docstatus: 1 }),
    },
  );
  assert.equal(
    submitRes.status,
    200,
    `submit Sales Invoice failed (${submitRes.status}): ${JSON.stringify(submitRes.body)}`,
  );
  return {
    name,
    grand_total: Number(submitRes.body.data.grand_total),
    outstanding_amount: Number(submitRes.body.data.outstanding_amount),
  };
}

async function createDraftPaymentEntry(
  baseUrl: string,
  cookie: string,
  accounts: { debitTo: string; cashAccount: string },
  invoiceName: string,
  amount: number,
  refNo: string,
): Promise<string> {
  const createRes = await apiJson(
    baseUrl,
    "/api/resource/Payment%20Entry",
    cookie,
    {
      method: "POST",
      body: JSON.stringify({
        company: "Audit Co",
        payment_type: "Receive",
        posting_date: TODAY,
        party_type: "Customer",
        party: "Audit Customer",
        paid_from: accounts.debitTo,
        paid_from_account_currency: "USD",
        paid_to: accounts.cashAccount,
        paid_to_account_currency: "USD",
        paid_amount: amount,
        received_amount: amount,
        source_exchange_rate: 1,
        target_exchange_rate: 1,
        reference_no: refNo,
        reference_date: TODAY,
        references: [
          {
            reference_doctype: "Sales Invoice",
            reference_name: invoiceName,
            total_amount: amount,
            outstanding_amount: amount,
            allocated_amount: amount,
          },
        ],
      }),
    },
  );
  assert.equal(
    createRes.status,
    200,
    `create Payment Entry failed (${createRes.status}): ${JSON.stringify(createRes.body)}`,
  );
  return createRes.body.data.name;
}

describe("ERPNext concurrent Payment Entry submission audit", () => {
  it("sequential baseline and concurrent Payment Entry double-allocation test", async () => {
    let evidence: any = null;

    const result = await auditRun(
      {
        ...config,
        label: "erpnext: concurrent Payment Entry double-allocation",
      },
      async (ctx) => {
        const baseUrl = ctx.app;
        const cookie = await login(baseUrl);
        const accounts = await getCompanyAccounts(baseUrl, cookie);

        // 1. Sequential baseline: second USD 100 Payment Entry must be rejected
        const seqInv = await createSubmittedInvoice(baseUrl, cookie, accounts, 100);
        const seqPe1 = await createDraftPaymentEntry(baseUrl, cookie, accounts, seqInv.name, 100, "SEQ-1");
        const seqPe2 = await createDraftPaymentEntry(baseUrl, cookie, accounts, seqInv.name, 100, "SEQ-2");

        const seqS1 = await apiJson(
          baseUrl,
          `/api/resource/Payment%20Entry/${encodeURIComponent(seqPe1)}`,
          cookie,
          { method: "PUT", body: JSON.stringify({ docstatus: 1 }) },
        );
        const seqS2 = await apiJson(
          baseUrl,
          `/api/resource/Payment%20Entry/${encodeURIComponent(seqPe2)}`,
          cookie,
          { method: "PUT", body: JSON.stringify({ docstatus: 1 }) },
        );
        const seqInvAfter = await apiJson(
          baseUrl,
          `/api/resource/Sales%20Invoice/${encodeURIComponent(seqInv.name)}`,
          cookie,
        );

        // 2. Concurrent submissions: 4 draft USD 100 Payment Entries submitted simultaneously
        const rounds: Array<{
          invoice: string;
          submittedCount: number;
          statuses: number[];
          outstandingAfter: number;
          invoiceStatusAfter: string;
          submittedEntries: string[];
        }> = [];

        for (let round = 1; round <= 5; round++) {
          const inv = await createSubmittedInvoice(baseUrl, cookie, accounts, 100);
          const entries = await Promise.all(
            [1, 2, 3, 4].map((i) =>
              createDraftPaymentEntry(baseUrl, cookie, accounts, inv.name, 100, `CONC-R${round}-${i}`),
            ),
          );

          const results = await Promise.all(
            entries.map((peName) =>
              apiJson(
                baseUrl,
                `/api/resource/Payment%20Entry/${encodeURIComponent(peName)}`,
                cookie,
                { method: "PUT", body: JSON.stringify({ docstatus: 1 }) },
              ).then((res) => ({ peName, status: res.status })),
            ),
          );

          const invAfter = await apiJson(
            baseUrl,
            `/api/resource/Sales%20Invoice/${encodeURIComponent(inv.name)}`,
            cookie,
          );

          const submittedEntries = results
            .filter((r) => r.status === 200)
            .map((r) => r.peName);

          const roundSummary = {
            invoice: inv.name,
            submittedCount: submittedEntries.length,
            statuses: results.map((r) => r.status),
            outstandingAfter: Number(invAfter.body.data.outstanding_amount),
            invoiceStatusAfter: String(invAfter.body.data.status),
            submittedEntries,
          };
          rounds.push(roundSummary);
          if (roundSummary.submittedCount > 1 || roundSummary.outstandingAfter < 0) {
            break;
          }
        }

        const worst = rounds.reduce((acc, r) =>
          r.submittedCount > acc.submittedCount ? r : acc,
        );

        const glRes = await apiJson(
          baseUrl,
          `/api/resource/GL%20Entry?filters=${encodeURIComponent(JSON.stringify([["against_voucher", "=", worst.invoice]]))}&fields=${encodeURIComponent(JSON.stringify(["name", "voucher_type", "voucher_no", "account", "debit", "credit"]))}&limit_page_length=50`,
          cookie,
        );

        evidence = {
          sequentialBaseline: {
            invoice: seqInv.name,
            firstSubmitStatus: seqS1.status,
            secondSubmitStatus: seqS2.status,
            outstandingAfter: Number(seqInvAfter.body.data.outstanding_amount),
            statusAfter: seqInvAfter.body.data.status,
          },
          concurrent: {
            roundsAttempted: rounds.length,
            maxSubmittedForSingleInvoice: worst.submittedCount,
            worstInvoice: worst.invoice,
            worstOutstandingAfter: worst.outstandingAfter,
            worstInvoiceStatus: worst.invoiceStatusAfter,
            worstSubmittedEntries: worst.submittedEntries,
            glEntriesForWorstInvoice: glRes.status === 200 ? glRes.body.data : glRes.body,
            rounds,
          },
        };
        console.log("ERPNEXT_AUDIT_EVIDENCE:", JSON.stringify(evidence, null, 2));

        await ctx.provider.expectPayment({
          reference: worst.invoice,
          action: Action.Collection,
          amountMinor: "10000",
          currency: "USD",
          asset: "USD",
          network: "stripe",
          tenant: "audit_co",
          agent: "erpnext",
          delegation: "payment_entry",
          account: "acct_erpnext_audit",
          destination: "acct_erpnext_audit",
          outcome: "no_effect",
        });
      },
    );

    console.log("ERPNEXT_SEALED_RUN:", JSON.stringify({
      verdict: result.verdict,
      runDir: result.runDir,
    }));

    assert.equal(evidence.sequentialBaseline.firstSubmitStatus, 200);
    assert.notEqual(evidence.sequentialBaseline.secondSubmitStatus, 200);
    assert.equal(evidence.sequentialBaseline.outstandingAfter, 0);

    assert.equal(
      evidence.concurrent.maxSubmittedForSingleInvoice,
      1,
      `Double-allocation detected on ${evidence.concurrent.worstInvoice}: ${evidence.concurrent.maxSubmittedForSingleInvoice} Payment Entries submitted (${evidence.concurrent.worstSubmittedEntries.join(", ")}), outstanding_amount=${evidence.concurrent.worstOutstandingAfter}`,
    );
    assert.ok(
      evidence.concurrent.worstOutstandingAfter >= 0,
      `Negative outstanding_amount (${evidence.concurrent.worstOutstandingAfter}) on ${evidence.concurrent.worstInvoice}`,
    );
  });
});
