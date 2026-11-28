// services/escrow.js
// ServiceHub Kenya - Escrow for jobs paid through ServiceHub.
//
// How the money moves:
//   1. The provider accepts the job → the job waits for payment ("awaiting-payment").
//   2. The client pays the agreed amount by M-Pesa (STK Push). ServiceHub holds it ("held") and the job starts.
//   3. When the client confirms the job is finished, ServiceHub releases the money: the provider gets the
//      amount minus the ServiceHub commission (5% by default), paid to their M-Pesa (B2C), or queued for the
//      admin to pay by hand when automatic payouts are not set up.
//   4. If something goes wrong, the client can ask for a refund; an admin decides to release or refund.
//   5. If the provider marks the job done and the client neither confirms nor disputes within
//      ESCROW_AUTO_RELEASE_DAYS (default 7), the money is released automatically.

const { v4: uuidv4 } = require("uuid");
const crypto = require("crypto");
const admin = require("firebase-admin");
const firebase = require("../config/firebase");
const mpesa = require("./mpesa");
const airtel = require("./airtel");

const C = () => firebase.COLLECTIONS;
const col = (n) => firebase.db.collection(n);
const now = () => new Date().toISOString();

const COMMISSION_RATE = (() => {
  const r = Number(process.env.COMMISSION_RATE);
  return isFinite(r) && r >= 0 && r < 0.5 ? r : 0.05;
})();
const AUTO_RELEASE_DAYS = (() => {
  const d = Number(process.env.ESCROW_AUTO_RELEASE_DAYS);
  return isFinite(d) && d >= 0 ? d : 7;
})();

// Escrow is on when it isn't switched off and M-Pesa or Airtel Money collection is configured
function methods() {
  return { mpesa: mpesa.isConfigured(), airtel: airtel.isConfigured() };
}
function enabled() {
  const m = methods();
  return process.env.ESCROW_ENABLED !== "false" && (m.mpesa || m.airtel);
}
const METHOD_NAME = { mpesa: "M-Pesa", airtel: "Airtel Money" };
const shortId = (prefix) => prefix + crypto.randomBytes(8).toString("hex").toUpperCase();

function split(amount) {
  const a = Math.round(Number(amount) || 0);
  const commission = Math.round(a * COMMISSION_RATE);
  return { amount: a, commission, providerAmount: a - commission, commissionRate: COMMISSION_RATE };
}

function publicConfig() {
  return { escrow: enabled(), methods: methods(), commissionRate: COMMISSION_RATE, commissionPercent: Math.round(COMMISSION_RATE * 1000) / 10, autoReleaseDays: AUTO_RELEASE_DAYS, automaticPayouts: { mpesa: mpesa.b2cConfigured(), airtel: airtel.payoutConfigured() } };
}

function ev(type, label, by, note) {
  return { id: uuidv4(), type, label, note: note || null, byId: by ? by.uid : null, byName: by ? by.name : "ServiceHub", at: now() };
}
const addEv = (e) => admin.firestore.FieldValue.arrayUnion(e);
const hist = (status, note, by) => admin.firestore.FieldValue.arrayUnion({ status, note: note || null, by: by ? by.name || by.uid : "ServiceHub", at: now() });

function notify(uid, type, data) {
  if (!uid) return;
  try { const { getIO } = require("../utils/socket"); const io = getIO && getIO(); if (io) io.to(`user:${uid}`).emit("notification", { type, ...data }); } catch (e) {}
  col(C().NOTIFICATIONS).add({ userId: uid, type, ...data, read: false, createdAt: now() }).catch(() => {});
}

async function paymentFor(job) {
  if (!job || !job.escrowPaymentId) return null;
  const d = await col(C().PAYMENTS).doc(job.escrowPaymentId).get();
  return d.exists ? d : null;
}

// ── 1. Client starts paying ───────────────────────────────────────────────
async function startPayment(jobDoc, user, phone, method) {
  method = method === "airtel" ? "airtel" : "mpesa";
  const job = jobDoc.data();
  if (!enabled()) return { ok: false, code: 503, message: "Payments through ServiceHub are not available right now. Please try again later." };
  if (job.clientId !== user.uid) return { ok: false, code: 403, message: "Only the client who posted this job can pay for it" };
  if (job.status !== "awaiting-payment") return { ok: false, code: 400, message: job.paymentStatus === "held" ? "This job is already paid" : "This job is not waiting for payment" };
  const { amount, commission, providerAmount, commissionRate } = split(job.acceptedAmount);
  if (!amount || amount < 1) return { ok: false, code: 400, message: "This job has no agreed amount to pay" };
  if (!methods()[method]) return { ok: false, code: 400, message: `${METHOD_NAME[method]} payments are not available right now. Please choose another way to pay.` };
  if (amount > 250000) return { ok: false, code: 400, message: "Mobile money can take at most KES 250,000 in one payment. Please contact ServiceHub support for this job." };
  const msisdn = mpesa.normalisePhone(phone || "");
  if (!/^254(7|1)\d{8}$/.test(msisdn)) return { ok: false, code: 422, message: `Enter a valid ${METHOD_NAME[method]} number, e.g. ${method === "airtel" ? "0733 123 456" : "0712 345 678"}` };
  if (method === "mpesa" && airtel.isAirtelNumber(msisdn)) return { ok: false, code: 422, message: "That is an Airtel number. Choose Airtel Money, or enter your Safaricom M-Pesa number." };
  if (method === "airtel" && !airtel.isAirtelNumber(msisdn)) return { ok: false, code: 422, message: "That doesn't look like an Airtel number. Enter your Airtel Money number, or choose M-Pesa." };

  // A payment prompt sent in the last 2 minutes is still open: don't send another
  const prev = await paymentFor(job);
  if (prev && prev.data().status === "pending" && Date.now() - new Date(prev.data().createdAt).getTime() < 120000) {
    return { ok: true, paymentId: prev.id, checkoutRequestId: prev.data().checkoutRequestId, method: prev.data().method || "mpesa", message: `A payment request is already on your phone. Enter your ${METHOD_NAME[prev.data().method || "mpesa"]} PIN to finish.` };
  }

  let stk = {}, airtelTxnId = null;
  if (method === "airtel") {
    airtelTxnId = shortId("SH");
    const r = await airtel.collect({ phone: msisdn, amount, reference: `ServiceHub ${jobDoc.id.slice(0, 8).toUpperCase()}`, id: airtelTxnId });
    if (!r.ok) return { ok: false, code: 400, message: r.message || "Airtel Money could not send the payment request" };
  } else {
    stk = await mpesa.initiateSTKPush({ phone: msisdn, amount, accountRef: `SH-${jobDoc.id.slice(0, 8).toUpperCase()}`, description: "ServiceHub escrow" });
    if (String(stk.ResponseCode) !== "0") return { ok: false, code: 400, message: stk.ResponseDescription || stk.errorMessage || "M-Pesa could not send the payment request" };
  }

  const id = uuidv4(), t = now();
  await col(C().PAYMENTS).doc(id).set({
    id, type: "escrow", jobId: jobDoc.id, jobTitle: job.title || "",
    clientId: job.clientId, clientName: job.clientName || user.name || "", providerId: job.assignedProviderId, providerName: job.assignedProviderName || "",
    userId: user.uid, userEmail: user.email || null, userName: user.name || null,
    phone: msisdn, amount, commission, providerAmount, commissionRate,
    method, merchantRequestId: stk.MerchantRequestID || null, checkoutRequestId: stk.CheckoutRequestID || null, airtelTxnId,
    status: "pending", history: [{ status: "pending", note: "Payment request sent to " + msisdn, by: user.name || user.uid, at: t }],
    createdAt: t, updatedAt: t,
  });
  await jobDoc.ref.update({ escrowPaymentId: id, paymentStatus: "pending", updatedAt: t });
  return { ok: true, paymentId: id, checkoutRequestId: stk.CheckoutRequestID || null, method, message: `Check your phone and enter your ${METHOD_NAME[method]} PIN to pay.` };
}

// ── 2. Money received: confirm with Safaricom, hold it, start the job ─────
// Called from the M-Pesa callback and from status checks. The callback itself is never trusted:
// the payment is only marked held after Safaricom confirms it through the STK query.
async function confirmPayment(payDoc, hint) {
  const p = payDoc.data();
  if (p.status !== "pending") return p.status;
  let ok = false, desc = "", receipt = (hint && (hint.mpesaReceiptNumber || hint.airtelMoneyId)) || null, failed = false;
  if (p.method === "airtel") {
    try {
      const st = await airtel.collectStatus(p.airtelTxnId);
      if (st.status === "TS") { ok = true; receipt = st.airtelMoneyId || receipt; }
      else if (st.status === "TF") { failed = true; desc = st.message || "Payment was not completed"; }
      else return "pending";
    } catch (e) { return "pending"; }
  } else try {
    const q = await mpesa.querySTKPush(p.checkoutRequestId);
    const code = String(q.ResultCode);
    if (code === "0") ok = true;
    else if (q.ResultCode !== undefined && code !== "") { failed = !/process/i.test(q.ResultDesc || ""); desc = q.ResultDesc || ""; }
  } catch (e) {
    // Safaricom answers "still processing" with an error until the client finishes; leave it pending
    const d = e.response && e.response.data;
    if (d && /process/i.test(d.errorMessage || "")) return "pending";
    if (hint && hint.success === false) { failed = true; desc = hint.resultDesc || "Payment was not completed"; }
    else return "pending";
  }
  if (hint && hint.success && hint.amount != null && Number(hint.amount) + 0.001 < p.amount) { ok = false; failed = true; desc = `Paid KES ${hint.amount}, expected KES ${p.amount}`; }

  const t = now();
  if (!ok) {
    if (!failed) return "pending";
    await payDoc.ref.update({ status: "failed", resultDesc: desc || "Payment was not completed", updatedAt: t, history: hist("failed", desc) });
    await col(C().JOBS).doc(p.jobId).update({ paymentStatus: "failed", updatedAt: t }).catch(() => {});
    notify(p.clientId, "payment_failed", { jobId: p.jobId, title: p.jobTitle, message: `Your M-Pesa payment for "${p.jobTitle}" was not completed. You can try again.` });
    return "failed";
  }

  // Only one caller may move it from pending to held
  const won = await firebase.db.runTransaction(async (tx) => {
    const fresh = await tx.get(payDoc.ref);
    if (!fresh.exists || fresh.data().status !== "pending") return false;
    tx.update(payDoc.ref, { status: "held", mpesaReceiptNumber: receipt, heldAt: t, updatedAt: t, history: hist("held", `Received KES ${p.amount}${receipt ? " · " + receipt : ""}`) });
    return true;
  });
  if (!won) return "held";

  const jobRef = col(C().JOBS).doc(p.jobId);
  const jobSnap = await jobRef.get();
  const job = jobSnap.exists ? jobSnap.data() : {};
  await jobRef.update({
    status: "in-progress", paymentStatus: "held", mpesaReceiptNumber: receipt, paidAt: t, startedAt: job.startedAt || t, updatedAt: t,
    timeline: addEv(ev("payment_held", `Client paid KES ${p.amount.toLocaleString()} into ServiceHub escrow · work can start`, null, receipt)),
  });
  notify(p.providerId, "payment_held", { jobId: p.jobId, title: p.jobTitle, message: `Payment for "${p.jobTitle}" is secured in ServiceHub escrow. You can start the work. You'll receive KES ${p.providerAmount.toLocaleString()} when the client confirms the job is done.` });
  notify(p.clientId, "payment_held", { jobId: p.jobId, title: p.jobTitle, message: `Payment received. KES ${p.amount.toLocaleString()} is held safely and goes to the provider only when you confirm the job is done.` });
  try { require("./email").sendPaymentConfirmationEmail({ email: p.userEmail, name: p.userName, amount: p.amount, mpesaCode: receipt, jobTitle: p.jobTitle }).catch(() => {}); } catch (e) {}
  return "held";
}

async function confirmByAirtelId(airtelTxnId, hint) {
  const snap = await col(C().PAYMENTS).where("airtelTxnId", "==", airtelTxnId).limit(1).get();
  if (snap.empty) return null;
  return confirmPayment(snap.docs[0], hint);
}

async function confirmByCheckoutId(checkoutRequestId, hint) {
  const snap = await col(C().PAYMENTS).where("checkoutRequestId", "==", checkoutRequestId).limit(1).get();
  if (snap.empty) return null;
  const d = snap.docs[0];
  if (d.data().type !== "escrow") return undefined;
  return confirmPayment(d, hint);
}

// ── 3. Release to the provider when the job is finished ───────────────────
async function release(jobId, by, reason) {
  const jobRef = col(C().JOBS).doc(jobId);
  const jobSnap = await jobRef.get();
  if (!jobSnap.exists) return { ok: false, message: "Job not found" };
  const job = jobSnap.data();
  const payDoc = await paymentFor(job);
  if (!payDoc) return { ok: false, message: "No escrow payment for this job" };

  const t = now();
  const won = await firebase.db.runTransaction(async (tx) => {
    const fresh = await tx.get(payDoc.ref);
    if (!fresh.exists || fresh.data().status !== "held") return false;
    tx.update(payDoc.ref, { status: "releasing", releasedAt: t, releaseReason: reason || "Job completed", updatedAt: t, history: hist("releasing", reason || "Job completed", by) });
    return true;
  });
  if (!won) return { ok: false, message: "This payment is not held in escrow" };
  const p = payDoc.data();

  const provSnap = await col(C().USERS).doc(p.providerId).get();
  const prov = provSnap.exists ? provSnap.data() : {};
  const payoutPhone = mpesa.normalisePhone(prov.mpesaPhone || prov.phone || "");
  const validPhone = /^254(7|1)\d{8}$/.test(payoutPhone);

  await jobRef.update({ paymentStatus: "released", updatedAt: t, timeline: addEv(ev("payment_released", `Payment released · KES ${p.providerAmount.toLocaleString()} to the provider (ServiceHub fee KES ${p.commission.toLocaleString()})`, by)) });
  await sendPayout(payDoc.ref, { ...p, payoutPhone: validPhone ? payoutPhone : null }, "payout", by);
  return { ok: true };
}

// Pay the provider (payout) or the client (refund) by M-Pesa B2C, or queue it for the admin
async function sendPayout(ref, p, kind, by) {
  const t = now();
  const amount = kind === "payout" ? p.providerAmount : p.amount;
  const phone = kind === "payout" ? p.payoutPhone : p.phone;
  const pending = kind === "payout" ? "payout-pending" : "refund-pending";
  const processing = kind === "payout" ? "payout-processing" : "refund-processing";
  // Providers are paid on the network of their number; refunds go back the way the client paid
  const channel = kind === "refund" ? (p.method === "airtel" ? "airtel" : "mpesa") : (phone && airtel.isAirtelNumber(phone) ? "airtel" : "mpesa");
  const auto = channel === "airtel" ? airtel.payoutConfigured() : mpesa.b2cConfigured();
  if (!phone) {
    await ref.update({ status: pending, updatedAt: t, history: hist(pending, kind === "payout" ? "Provider has no valid M-Pesa number. Pay by hand." : "No number to refund to. Refund by hand.", by) });
    return;
  }
  if (!auto || amount < 10) {
    await ref.update({ status: pending, [kind + "Phone"]: phone, payoutChannel: channel, updatedAt: t, history: hist(pending, `Pay KES ${amount} to ${phone} (${METHOD_NAME[channel]}) by hand`, by) });
    if (kind === "payout") notify(p.providerId, "payout_pending", { jobId: p.jobId, title: p.jobTitle, message: `KES ${amount.toLocaleString()} for "${p.jobTitle}" is being paid to your ${METHOD_NAME[channel]} ${phone}.` });
    return;
  }
  if (channel === "airtel") {
    const txn = shortId("SHP");
    try {
      const r = await airtel.disburse({ phone, amount, reference: kind === "payout" ? "ServiceHub payout" : "ServiceHub refund", id: txn });
      if (r.done) { await finishPayout(ref, { ...p, b2cKind: kind }, true, r.airtelMoneyId || txn, "", { [kind + "Phone"]: phone, payoutChannel: "airtel", airtelPayoutId: txn }); return; }
      if (r.accepted && !r.failed) {
        await ref.update({ status: processing, [kind + "Phone"]: phone, payoutChannel: "airtel", airtelPayoutId: txn, b2cKind: kind, updatedAt: t, history: hist(processing, `Sending KES ${amount} to ${phone} (Airtel Money)`, by) });
        return;
      }
      await ref.update({ status: pending, [kind + "Phone"]: phone, payoutChannel: "airtel", b2cError: r.message || "Airtel refused", updatedAt: t, history: hist(pending, "Automatic Airtel payment failed: " + (r.message || "refused") + ". Pay by hand.", by) });
    } catch (e) {
      const msg = (e.response && e.response.data && ((e.response.data.status && e.response.data.status.message) || e.response.data.error_description)) || e.message;
      console.error("Airtel disbursement error:", msg);
      await ref.update({ status: pending, [kind + "Phone"]: phone, payoutChannel: "airtel", b2cError: String(msg).slice(0, 200), updatedAt: t, history: hist(pending, "Automatic Airtel payment failed: " + msg + ". Pay by hand.", by) });
    }
    return;
  }
  try {
    const r = await mpesa.b2cPayment({ phone, amount, remarks: kind === "payout" ? `ServiceHub payout ${p.jobTitle}` : `ServiceHub refund ${p.jobTitle}`, occasion: p.jobId });
    if (String(r.ResponseCode) === "0") {
      await ref.update({ status: processing, [kind + "Phone"]: phone, payoutChannel: "mpesa", b2cConversationId: r.ConversationID || null, b2cOriginatorId: r.OriginatorConversationID || null, b2cKind: kind, updatedAt: t, history: hist(processing, `Sending KES ${amount} to ${phone}`, by) });
      return;
    }
    await ref.update({ status: pending, [kind + "Phone"]: phone, b2cError: r.ResponseDescription || "B2C refused", updatedAt: t, history: hist(pending, "Automatic payment failed: " + (r.ResponseDescription || "refused") + ". Pay by hand.", by) });
  } catch (e) {
    const msg = (e.response && e.response.data && (e.response.data.errorMessage || e.response.data.ResponseDescription)) || e.message;
    console.error("B2C error:", msg);
    await ref.update({ status: pending, [kind + "Phone"]: phone, b2cError: String(msg).slice(0, 200), updatedAt: t, history: hist(pending, "Automatic payment failed: " + msg + ". Pay by hand.", by) });
  }
}

// M-Pesa B2C result
async function b2cResult(parsed) {
  let snap = parsed.conversationId ? await col(C().PAYMENTS).where("b2cConversationId", "==", parsed.conversationId).limit(1).get() : null;
  if ((!snap || snap.empty) && parsed.originatorConversationId) snap = await col(C().PAYMENTS).where("b2cOriginatorId", "==", parsed.originatorConversationId).limit(1).get();
  if (!snap || snap.empty) return;
  const d = snap.docs[0], p = d.data();
  if (!/processing$/.test(p.status)) return;
  await finishPayout(d.ref, p, parsed.success, parsed.transactionId, parsed.resultDesc);
}

async function finishPayout(ref, p, success, receipt, desc, extra) {
  const kind = p.b2cKind || "payout", t = now();
  const channel = (extra && extra.payoutChannel) || p.payoutChannel || "mpesa", name = METHOD_NAME[channel];
  if (success) {
    const done = kind === "payout" ? "paid-out" : "refunded";
    await ref.update({ ...(extra || {}), status: done, [kind + "Receipt"]: receipt || null, [kind + "At"]: t, [kind + "Method"]: channel === "airtel" ? "airtel-money" : "mpesa-b2c", updatedAt: t, history: hist(done, `${name} ${receipt || ""}`.trim()) });
    await col(C().JOBS).doc(p.jobId).update({ paymentStatus: done, updatedAt: t }).catch(() => {});
    if (kind === "payout") notify(p.providerId, "payout_sent", { jobId: p.jobId, title: p.jobTitle, message: `KES ${p.providerAmount.toLocaleString()} for "${p.jobTitle}" has been sent to your ${name}${receipt ? " (" + receipt + ")" : ""}.` });
    else notify(p.clientId, "refund_sent", { jobId: p.jobId, title: p.jobTitle, message: `Your refund of KES ${p.amount.toLocaleString()} for "${p.jobTitle}" has been sent to your ${name}.` });
  } else {
    const pending = kind === "payout" ? "payout-pending" : "refund-pending";
    await ref.update({ ...(extra || {}), status: pending, b2cError: desc || "failed", updatedAt: t, history: hist(pending, `${name} payment failed: ${desc || "failed"}. Pay by hand.`) });
  }
}

// ── 4. Disputes and refunds ───────────────────────────────────────────────
async function requestRefund(jobDoc, user, reason) {
  const job = jobDoc.data();
  if (job.clientId !== user.uid) return { ok: false, code: 403, message: "Only the client can ask for a refund" };
  if (job.paymentStatus !== "held") return { ok: false, code: 400, message: "There is no payment held for this job" };
  const payDoc = await paymentFor(job);
  if (!payDoc || payDoc.data().status !== "held") return { ok: false, code: 400, message: "There is no payment held for this job" };
  const t = now(), why = String(reason || "").trim().slice(0, 500);
  await payDoc.ref.update({ disputed: true, disputeReason: why || null, disputedAt: t, updatedAt: t, history: hist("held", "Client asked for a refund" + (why ? ": " + why : ""), user) });
  await jobDoc.ref.update({ refundRequested: true, refundReason: why || null, updatedAt: t, timeline: addEv(ev("refund_requested", "Client asked for a refund · ServiceHub will review", user, why || null)) });
  notify(job.assignedProviderId, "refund_requested", { jobId: jobDoc.id, title: job.title, message: `The client asked for a refund on "${job.title}". The payment stays held while ServiceHub reviews it.` });
  return { ok: true, message: "Refund request sent. The money stays held while ServiceHub reviews it, and we'll contact you both." };
}

async function refund(jobId, by, reason) {
  const jobRef = col(C().JOBS).doc(jobId);
  const jobSnap = await jobRef.get();
  if (!jobSnap.exists) return { ok: false, message: "Job not found" };
  const job = jobSnap.data();
  const payDoc = await paymentFor(job);
  if (!payDoc) return { ok: false, message: "No escrow payment for this job" };
  const t = now();
  const won = await firebase.db.runTransaction(async (tx) => {
    const fresh = await tx.get(payDoc.ref);
    if (!fresh.exists || fresh.data().status !== "held") return false;
    tx.update(payDoc.ref, { status: "refunding", refundReason: reason || null, updatedAt: t, history: hist("refunding", reason || "Refund approved", by) });
    return true;
  });
  if (!won) return { ok: false, message: "This payment is not held in escrow" };
  const p = payDoc.data();
  await jobRef.update({ status: "cancelled", paymentStatus: "refunded", cancelReason: reason || "Refunded by ServiceHub", cancelledAt: t, updatedAt: t, timeline: addEv(ev("refunded", `Refund approved · KES ${p.amount.toLocaleString()} back to the client`, by, reason || null)) });
  notify(p.providerId, "refund_approved", { jobId: p.jobId, title: p.jobTitle, message: `ServiceHub refunded the client for "${p.jobTitle}".` });
  await sendPayout(payDoc.ref, p, "refund", by);
  return { ok: true };
}

// Admin paid by hand (M-Pesa, bank) and records the reference
async function markPaid(paymentId, kind, reference, by) {
  const ref = col(C().PAYMENTS).doc(paymentId);
  const d = await ref.get();
  if (!d.exists) return { ok: false, message: "Payment not found" };
  const p = d.data();
  const allowed = kind === "payout" ? ["payout-pending", "payout-processing"] : ["refund-pending", "refund-processing"];
  if (!allowed.includes(p.status)) return { ok: false, message: `This payment is ${p.status}` };
  const done = kind === "payout" ? "paid-out" : "refunded", t = now();
  await ref.update({ status: done, [kind + "Receipt"]: String(reference || "").slice(0, 60) || null, [kind + "At"]: t, [kind + "Method"]: "manual", updatedAt: t, history: hist(done, "Paid by hand" + (reference ? " · " + reference : ""), by) });
  await col(C().JOBS).doc(p.jobId).update({ paymentStatus: done, updatedAt: t }).catch(() => {});
  if (kind === "payout") notify(p.providerId, "payout_sent", { jobId: p.jobId, title: p.jobTitle, message: `KES ${p.providerAmount.toLocaleString()} for "${p.jobTitle}" has been paid to you${reference ? " (" + reference + ")" : ""}.` });
  else notify(p.clientId, "refund_sent", { jobId: p.jobId, title: p.jobTitle, message: `Your refund of KES ${p.amount.toLocaleString()} for "${p.jobTitle}" has been paid${reference ? " (" + reference + ")" : ""}.` });
  return { ok: true };
}

// Try the automatic payout again (after the admin fixes the number or B2C settings)
async function retryPayout(paymentId, by) {
  const ref = col(C().PAYMENTS).doc(paymentId);
  const d = await ref.get();
  if (!d.exists) return { ok: false, message: "Payment not found" };
  const p = d.data();
  if (p.status === "payout-pending") {
    const prov = await col(C().USERS).doc(p.providerId).get();
    const phone = mpesa.normalisePhone((prov.exists && (prov.data().mpesaPhone || prov.data().phone)) || "");
    await sendPayout(ref, { ...p, payoutPhone: /^254(7|1)\d{8}$/.test(phone) ? phone : null }, "payout", by);
  } else if (p.status === "refund-pending") await sendPayout(ref, p, "refund", by);
  else return { ok: false, message: `This payment is ${p.status}` };
  return { ok: true };
}

// ── 5. Automatic release after the provider marks the job done ────────────
async function autoReleaseSweep(completeJob) {
  if (!AUTO_RELEASE_DAYS) return 0;
  const cutoff = Date.now() - AUTO_RELEASE_DAYS * 864e5;
  const snap = await col(C().JOBS).where("status", "==", "pending-completion").get();
  let n = 0;
  for (const d of snap.docs) {
    const j = d.data();
    if (j.paymentStatus !== "held" || j.refundRequested || !j.completionRequestedAt) continue;
    if (new Date(j.completionRequestedAt).getTime() > cutoff) continue;
    try {
      await completeJob(d, j, null, `No response from the client for ${AUTO_RELEASE_DAYS} days after the provider marked the job done`);
      n++;
    } catch (e) { console.error("Auto-release error:", e.message); }
  }
  return n;
}

// Payments still pending after their prompt: check with Safaricom once (missed callbacks)
async function recheckPending() {
  if (!enabled()) return;
  for (const st of ["payout-processing", "refund-processing"]) {
    const ps = await col(C().PAYMENTS).where("status", "==", st).get();
    for (const d of ps.docs) {
      const p = d.data();
      if (p.payoutChannel !== "airtel" || !p.airtelPayoutId) continue;
      try {
        const r = await airtel.disburseStatus(p.airtelPayoutId);
        if (r.status === "TS") await finishPayout(d.ref, p, true, r.airtelMoneyId || p.airtelPayoutId, "");
        else if (r.status === "TF") await finishPayout(d.ref, p, false, null, r.message || "Airtel payment failed");
      } catch (e) {}
    }
  }
  const snap = await col(C().PAYMENTS).where("status", "==", "pending").get();
  for (const d of snap.docs) {
    const p = d.data();
    if (p.type !== "escrow") continue;
    const age = Date.now() - new Date(p.createdAt).getTime();
    if (age < 90000) continue;
    try {
      const r = await confirmPayment(d, null);
      if (r === "pending" && age > 30 * 60000) {
        await d.ref.update({ status: "failed", resultDesc: "No payment received", updatedAt: now(), history: hist("failed", "No payment received within 30 minutes") });
        await col(C().JOBS).doc(p.jobId).update({ paymentStatus: "failed", updatedAt: now() }).catch(() => {});
      }
    } catch (e) {}
  }
}

module.exports = { enabled, methods, confirmByAirtelId, finishPayout, split, publicConfig, startPayment, confirmPayment, confirmByCheckoutId, release, refund, requestRefund, markPaid, retryPayout, b2cResult, autoReleaseSweep, recheckPending, paymentFor, COMMISSION_RATE, AUTO_RELEASE_DAYS };
