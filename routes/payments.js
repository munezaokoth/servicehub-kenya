const express = require("express");
const { body, validationResult } = require("express-validator");
const { v4: uuidv4 } = require("uuid");
const router = express.Router();
const firebase = require("../config/firebase");
const { verifyJWT } = require("../middleware/auth");
const mpesa = require("../services/mpesa");
const { sendPaymentConfirmationEmail } = require("../services/email");
const escrow = require("../services/escrow");

function validationErrors(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ success: false, errors: errors.array() });
  return null;
}

router.post("/mpesa/stk-push", verifyJWT, [body("phone").notEmpty(), body("amount").isNumeric()], async (req, res) => {
  const err = validationErrors(req, res);
  if (err) return;
  const { phone, amount, jobId, description } = req.body;
  try {
    const accountRef = jobId ? `SH-${jobId.slice(0, 8).toUpperCase()}` : "ServiceHubKenya";
    const desc = description || "ServiceHub Kenya Service Payment";
    const stkResponse = await mpesa.initiateSTKPush({ phone, amount, accountRef, description: desc });
    if (stkResponse.ResponseCode !== "0") return res.status(400).json({ success: false, message: stkResponse.ResponseDescription || "STK Push failed" });
    const paymentId = uuidv4();
    const now = new Date().toISOString();
    await firebase.db.collection(firebase.COLLECTIONS.PAYMENTS).doc(paymentId).set({ id: paymentId, userId: req.user.uid, userEmail: req.user.email, userName: req.user.name, phone: mpesa.normalisePhone(phone), amount: parseFloat(amount), jobId: jobId || null, description: desc, merchantRequestId: stkResponse.MerchantRequestID, checkoutRequestId: stkResponse.CheckoutRequestID, status: "pending", createdAt: now, updatedAt: now });
    return res.json({ success: true, message: "STK Push sent. Enter your M-Pesa PIN to complete payment.", checkoutRequestId: stkResponse.CheckoutRequestID, paymentId });
  } catch (error) {
    console.error("STK Push error:", error.message);
    return res.status(500).json({ success: false, message: "Could not initiate M-Pesa payment. Please try again." });
  }
});

router.post("/mpesa/callback", async (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  try {
    const parsed = mpesa.parseSTKCallback(req.body);
    // Escrow payments are confirmed with Safaricom before anything changes
    const esc = await escrow.confirmByCheckoutId(parsed.checkoutRequestId, parsed);
    if (esc !== undefined) return;
    const snap = await firebase.db.collection(firebase.COLLECTIONS.PAYMENTS).where("checkoutRequestId", "==", parsed.checkoutRequestId).limit(1).get();
    if (snap.empty) return;
    const paymentDoc = snap.docs[0];
    const payment = paymentDoc.data();
    await paymentDoc.ref.update({ status: parsed.success ? "completed" : "failed", resultCode: parsed.resultCode, resultDesc: parsed.resultDesc, mpesaReceiptNumber: parsed.mpesaReceiptNumber || null, updatedAt: new Date().toISOString() });
    if (parsed.success) {
      sendPaymentConfirmationEmail({ email: payment.userEmail, name: payment.userName, amount: parsed.amount, mpesaCode: parsed.mpesaReceiptNumber, jobTitle: payment.description }).catch(console.error);
    }
  } catch (error) {
    console.error("M-Pesa callback error:", error);
  }
});

router.get("/mpesa/status/:checkoutRequestId", verifyJWT, async (req, res) => {
  try {
    const snap = await firebase.db.collection(firebase.COLLECTIONS.PAYMENTS).where("checkoutRequestId", "==", req.params.checkoutRequestId).limit(1).get();
    if (!snap.empty) {
      const payment = snap.docs[0].data();
      if (payment.status === "completed" || payment.status === "failed") return res.json({ success: true, payment });
    }
    const stkResult = await mpesa.querySTKPush(req.params.checkoutRequestId);
    return res.json({ success: true, status: stkResult.ResultCode === "0" ? "completed" : "pending", resultDesc: stkResult.ResultDesc });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not check payment status" });
  }
});

router.get("/history", verifyJWT, async (req, res) => {
  try {
    const snap = await firebase.db.collection(firebase.COLLECTIONS.PAYMENTS).where("userId", "==", req.user.uid).get();
    const payments = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).slice(0, 50);
    return res.json({ success: true, payments });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not fetch payment history" });
  }
});

// ── Escrow (jobs paid through ServiceHub) ─────────────────────────────────
router.get("/config", (req, res) => res.json({ success: true, ...escrow.publicConfig() }));

router.post("/escrow/:jobId/pay", verifyJWT, async (req, res) => {
  try {
    const jobDoc = await firebase.db.collection(firebase.COLLECTIONS.JOBS).doc(req.params.jobId).get();
    if (!jobDoc.exists) return res.status(404).json({ success: false, message: "Job not found" });
    const r = await escrow.startPayment(jobDoc, req.user, req.body && req.body.phone, req.body && req.body.method);
    if (!r.ok) return res.status(r.code || 400).json({ success: false, message: r.message });
    return res.json({ success: true, message: r.message, paymentId: r.paymentId, method: r.method });
  } catch (error) {
    console.error("Escrow pay error:", (error.response && JSON.stringify(error.response.data)) || error.message);
    return res.status(500).json({ success: false, message: "Could not start the payment. Please try again." });
  }
});

// Payment status for the client or provider of a job (also checks with Safaricom if the callback is late)
router.get("/escrow/:jobId", verifyJWT, async (req, res) => {
  try {
    const jobDoc = await firebase.db.collection(firebase.COLLECTIONS.JOBS).doc(req.params.jobId).get();
    if (!jobDoc.exists) return res.status(404).json({ success: false, message: "Job not found" });
    const job = jobDoc.data();
    if (![job.clientId, job.assignedProviderId].includes(req.user.uid)) return res.status(403).json({ success: false, message: "Not authorised" });
    let payDoc = await escrow.paymentFor(job);
    if (payDoc && payDoc.data().status === "pending" && Date.now() - new Date(payDoc.data().createdAt).getTime() > 15000) {
      await escrow.confirmPayment(payDoc).catch(() => {});
      payDoc = await escrow.paymentFor(job);
    }
    const p = payDoc ? payDoc.data() : null;
    const mine = req.user.uid === job.clientId;
    return res.json({ success: true, jobStatus: (await jobDoc.ref.get()).data().status, payment: p && {
      status: p.status, method: p.method || "mpesa", amount: p.amount, commission: mine ? undefined : p.commission, providerAmount: p.providerAmount,
      mpesaReceiptNumber: mine ? p.mpesaReceiptNumber : undefined, heldAt: p.heldAt || null, releasedAt: p.releasedAt || null,
      payoutAt: p.payoutAt || null, payoutReceipt: mine ? undefined : p.payoutReceipt || null, refundAt: p.refundAt || null,
      disputed: !!p.disputed, resultDesc: p.status === "failed" ? p.resultDesc || null : undefined,
    } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not check the payment" });
  }
});

// M-Pesa B2C results (provider payouts and refunds). The secret in the path proves the call came from our request.
function b2cGuard(req, res) {
  if (req.params.token !== mpesa.callbackToken("b2c")) { res.status(404).end(); return false; }
  res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  return true;
}
router.post("/mpesa/b2c/result/:token", async (req, res) => {
  if (!b2cGuard(req, res)) return;
  try { await escrow.b2cResult(mpesa.parseB2CResult(req.body)); } catch (e) { console.error("B2C result error:", e.message); }
});
router.post("/mpesa/b2c/timeout/:token", async (req, res) => {
  if (!b2cGuard(req, res)) return;
  try { const r = mpesa.parseB2CResult(req.body); await escrow.b2cResult({ ...r, success: false, resultDesc: r.resultDesc || "M-Pesa timed out" }); } catch (e) { console.error("B2C timeout error:", e.message); }
});

// Airtel Money callback (set this URL in the Airtel developer portal). Nothing is trusted from the body:
// the payment is confirmed by asking Airtel for the transaction status.
router.post("/airtel/callback", async (req, res) => {
  res.json({ status: "received" });
  try {
    const cb = require("../services/airtel").parseCallback(req.body);
    if (!cb.id) return;
    const r = await escrow.confirmByAirtelId(cb.id, { airtelMoneyId: cb.airtelMoneyId });
    if (r !== null) return;
    // Not a collection: maybe a payout or refund we sent
    const snap = await firebase.db.collection(firebase.COLLECTIONS.PAYMENTS).where("airtelPayoutId", "==", cb.id).limit(1).get();
    if (snap.empty) return;
    const d = snap.docs[0], p = d.data();
    if (!/processing$/.test(p.status)) return;
    const st = await require("../services/airtel").disburseStatus(cb.id);
    if (st.status === "TS") await escrow.finishPayout(d.ref, p, true, st.airtelMoneyId || cb.id, "");
    else if (st.status === "TF") await escrow.finishPayout(d.ref, p, false, null, st.message || "Airtel payment failed");
  } catch (e) { console.error("Airtel callback error:", e.message); }
});

module.exports = router;
