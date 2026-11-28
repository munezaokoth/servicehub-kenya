// services/airtel.js
// ServiceHub Kenya - Airtel Money (Airtel Africa Open API): collect payments by USSD push,
// check transaction status, and send money to an Airtel Money wallet (disbursement).
//
// Railway variables:
//   AIRTEL_CLIENT_ID, AIRTEL_CLIENT_SECRET        → collecting payments
//   AIRTEL_PIN, AIRTEL_PUBLIC_KEY (PEM)          → paying providers / refunds (disbursement)
//   AIRTEL_ENVIRONMENT = live | sandbox (default sandbox)
//   Set the callback URL in the Airtel developer portal to https://servicehub.co.ke/api/payments/airtel/callback

const axios = require("axios");
const crypto = require("crypto");

const BASE = () => (process.env.AIRTEL_ENVIRONMENT === "live" ? "https://openapi.airtel.africa" : "https://openapiuat.airtel.africa");
const PATHS = {
  token: "/auth/oauth2/token",
  collect: process.env.AIRTEL_COLLECT_PATH || "/merchant/v1/payments/",
  collectStatus: (id) => `/standard/v1/payments/${encodeURIComponent(id)}`,
  disburse: process.env.AIRTEL_DISBURSE_PATH || "/standard/v1/disbursements/",
  disburseStatus: (id) => `/standard/v1/disbursements/${encodeURIComponent(id)}`,
};

function isConfigured() {
  return !!(process.env.AIRTEL_CLIENT_ID && process.env.AIRTEL_CLIENT_SECRET);
}
function payoutConfigured() {
  return !!(isConfigured() && process.env.AIRTEL_PIN && process.env.AIRTEL_PUBLIC_KEY);
}

let cached = { token: null, until: 0 };
async function token() {
  if (cached.token && Date.now() < cached.until) return cached.token;
  const r = await axios.post(BASE() + PATHS.token, { client_id: process.env.AIRTEL_CLIENT_ID, client_secret: process.env.AIRTEL_CLIENT_SECRET, grant_type: "client_credentials" }, { headers: { "Content-Type": "application/json", Accept: "*/*" }, timeout: 15000 });
  cached = { token: r.data.access_token, until: Date.now() + (Number(r.data.expires_in || 3600) - 120) * 1000 };
  return cached.token;
}
async function headers() {
  return { "Content-Type": "application/json", Accept: "*/*", "X-Country": "KE", "X-Currency": "KES", Authorization: `Bearer ${await token()}` };
}

// Airtel wants the number without the country code: 733123456
function msisdn(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("254")) return d.slice(3);
  if (d.startsWith("0")) return d.slice(1);
  return d;
}

// Kenyan Airtel number prefixes (07xx / 01xx). Used to pay a provider through the right network.
function isAirtelNumber(phone) {
  const n = msisdn(phone);
  return /^(73\d|75[0-6]|762|78\d|10[0-2])\d{6}$/.test(n);
}

// Ask the customer to pay: they get a USSD prompt and enter their Airtel Money PIN
async function collect({ phone, amount, reference, id }) {
  const body = {
    reference: String(reference || "ServiceHub").slice(0, 64),
    subscriber: { country: "KE", currency: "KES", msisdn: msisdn(phone) },
    transaction: { amount: Math.ceil(amount), country: "KE", currency: "KES", id },
  };
  const r = await axios.post(BASE() + PATHS.collect, body, { headers: await headers(), timeout: 20000 });
  const st = (r.data && r.data.status) || {};
  return { ok: st.success === true || String(st.code) === "200", message: st.message || "", raw: r.data };
}

// TS = successful, TF = failed, TIP = in progress, TA = ambiguous (check again later)
async function collectStatus(id) {
  const r = await axios.get(BASE() + PATHS.collectStatus(id), { headers: await headers(), timeout: 15000 });
  const t = (r.data && r.data.data && r.data.data.transaction) || {};
  return { status: String(t.status || "").toUpperCase(), airtelMoneyId: t.airtel_money_id || null, message: t.message || "" };
}

// Merchant PIN, RSA-encrypted with Airtel's public key (PKCS#1 v1.5), base64
function encryptedPin() {
  let pem = String(process.env.AIRTEL_PUBLIC_KEY || "").replace(/\\n/g, "\n").trim();
  if (!/BEGIN/.test(pem)) pem = `-----BEGIN PUBLIC KEY-----\n${pem.replace(/\s+/g, "").match(/.{1,64}/g).join("\n")}\n-----END PUBLIC KEY-----`;
  return crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(process.env.AIRTEL_PIN))).toString("base64");
}

// Send money to an Airtel Money wallet
async function disburse({ phone, amount, reference, id }) {
  const body = {
    payee: { msisdn: msisdn(phone) },
    reference: String(reference || "ServiceHub payout").slice(0, 64),
    pin: encryptedPin(),
    transaction: { amount: Math.floor(amount), id, type: "B2C" },
  };
  const r = await axios.post(BASE() + PATHS.disburse, body, { headers: await headers(), timeout: 25000 });
  const st = (r.data && r.data.status) || {}, t = (r.data && r.data.data && r.data.data.transaction) || {};
  const tstat = String(t.status || "").toUpperCase();
  return {
    accepted: st.success === true || String(st.code) === "200",
    done: tstat === "TS" || st.response_code === "DP00800001001",
    failed: tstat === "TF" || st.success === false,
    airtelMoneyId: t.airtel_money_id || t.reference_id || null,
    message: st.message || t.message || "",
  };
}
async function disburseStatus(id) {
  const r = await axios.get(BASE() + PATHS.disburseStatus(id), { headers: await headers(), timeout: 15000 });
  const t = (r.data && r.data.data && r.data.data.transaction) || {};
  return { status: String(t.status || "").toUpperCase(), airtelMoneyId: t.airtel_money_id || null, message: t.message || "" };
}

// Callback body: { transaction: { id, message, status_code: TS|TF|TA, airtel_money_id } }
function parseCallback(body) {
  const t = (body && body.transaction) || {};
  return { id: t.id || null, statusCode: String(t.status_code || "").toUpperCase(), airtelMoneyId: t.airtel_money_id || null, message: t.message || "" };
}

module.exports = { isConfigured, payoutConfigured, isAirtelNumber, msisdn, collect, collectStatus, disburse, disburseStatus, parseCallback };
