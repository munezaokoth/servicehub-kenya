// services/mpesa.js
// ServiceHub Kenya - Safaricom M-Pesa Daraja API Integration
// Handles STK Push (Lipa na M-Pesa), C2B, B2C, and transaction status

const axios = require("axios");

const MPESA_URLS = {
  sandbox: {
    auth: "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
    stkPush: "https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest",
    stkQuery: "https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query",
    b2c: "https://sandbox.safaricom.co.ke/mpesa/b2c/v1/paymentrequest",
    transactionStatus: "https://sandbox.safaricom.co.ke/mpesa/transactionstatus/v1/query",
    accountBalance: "https://sandbox.safaricom.co.ke/mpesa/accountbalance/v1/query",
  },
  live: {
    auth: "https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
    stkPush: "https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest",
    stkQuery: "https://api.safaricom.co.ke/mpesa/stkpushquery/v1/query",
    b2c: "https://api.safaricom.co.ke/mpesa/b2c/v1/paymentrequest",
    transactionStatus: "https://api.safaricom.co.ke/mpesa/transactionstatus/v1/query",
    accountBalance: "https://api.safaricom.co.ke/mpesa/accountbalance/v1/query",
  },
};

function getEnv() {
  return process.env.MPESA_ENVIRONMENT === "live" ? "live" : "sandbox";
}

function getUrls() {
  return MPESA_URLS[getEnv()];
}

// Generate OAuth access token
async function getAccessToken() {
  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;

  if (!consumerKey || !consumerSecret) {
    throw new Error("M-Pesa consumer key/secret not configured");
  }

  const credentials = Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");

  const response = await axios.get(getUrls().auth, {
    headers: { Authorization: `Basic ${credentials}` },
    timeout: 10000,
  });

  return response.data.access_token;
}

// Generate M-Pesa password (Base64 of shortcode + passkey + timestamp)
function generatePassword() {
  const shortcode = process.env.MPESA_SHORTCODE;
  const passkey = process.env.MPESA_PASSKEY;
  const timestamp = getTimestamp();
  const raw = `${shortcode}${passkey}${timestamp}`;
  return { password: Buffer.from(raw).toString("base64"), timestamp };
}

function getTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}` +
    `${pad(now.getMonth() + 1)}` +
    `${pad(now.getDate())}` +
    `${pad(now.getHours())}` +
    `${pad(now.getMinutes())}` +
    `${pad(now.getSeconds())}`
  );
}

// Normalise phone number to 254XXXXXXXXX format
function normalisePhone(phone) {
  const cleaned = String(phone).replace(/\D/g, "");
  if (cleaned.startsWith("0")) return "254" + cleaned.slice(1);
  if (cleaned.startsWith("254")) return cleaned;
  if (cleaned.startsWith("+254")) return cleaned.slice(1);
  return "254" + cleaned;
}

// ─── STK Push (Lipa na M-Pesa Online) ─────────────────────────────────────
// Initiates a payment prompt on the customer's phone
async function initiateSTKPush({ phone, amount, accountRef, description }) {
  const accessToken = await getAccessToken();
  const { password, timestamp } = generatePassword();

  const payload = {
    BusinessShortCode: process.env.MPESA_SHORTCODE,
    Password: password,
    Timestamp: timestamp,
    TransactionType: "CustomerPayBillOnline",
    Amount: Math.ceil(amount),          // M-Pesa requires integer
    PartyA: normalisePhone(phone),
    PartyB: process.env.MPESA_SHORTCODE,
    PhoneNumber: normalisePhone(phone),
    CallBackURL: process.env.MPESA_CALLBACK_URL,
    AccountReference: accountRef || "ServiceHubKenya",
    TransactionDesc: description || "ServiceHub Kenya Payment",
  };

  const response = await axios.post(getUrls().stkPush, payload, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

  return response.data;
}

// ─── STK Query ─────────────────────────────────────────────────────────────
// Check the status of an STK Push transaction
async function querySTKPush(checkoutRequestId) {
  const accessToken = await getAccessToken();
  const { password, timestamp } = generatePassword();

  const payload = {
    BusinessShortCode: process.env.MPESA_SHORTCODE,
    Password: password,
    Timestamp: timestamp,
    CheckoutRequestID: checkoutRequestId,
  };

  const response = await axios.post(getUrls().stkQuery, payload, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

  return response.data;
}

// ─── Parse STK Push Callback ───────────────────────────────────────────────
function parseSTKCallback(callbackBody) {
  const { Body: { stkCallback } } = callbackBody;
  const result = {
    merchantRequestId: stkCallback.MerchantRequestID,
    checkoutRequestId: stkCallback.CheckoutRequestID,
    resultCode: stkCallback.ResultCode,
    resultDesc: stkCallback.ResultDesc,
    success: stkCallback.ResultCode === 0,
    amount: null,
    mpesaReceiptNumber: null,
    transactionDate: null,
    phoneNumber: null,
  };

  if (result.success && stkCallback.CallbackMetadata) {
    stkCallback.CallbackMetadata.Item.forEach((item) => {
      switch (item.Name) {
        case "Amount":           result.amount = item.Value; break;
        case "MpesaReceiptNumber": result.mpesaReceiptNumber = item.Value; break;
        case "TransactionDate":  result.transactionDate = item.Value; break;
        case "PhoneNumber":      result.phoneNumber = item.Value; break;
      }
    });
  }

  return result;
}


// ─── Configuration checks ──────────────────────────────────────────────────
// Collecting money (STK Push) needs the Lipa na M-Pesa keys; paying out (B2C) needs the B2C initiator too.
function isConfigured() {
  return !!(process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET && process.env.MPESA_SHORTCODE && process.env.MPESA_PASSKEY && process.env.MPESA_CALLBACK_URL);
}
function b2cConfigured() {
  return !!(isConfigured() && process.env.MPESA_INITIATOR_NAME && process.env.MPESA_SECURITY_CREDENTIAL);
}

// Secret path segment for M-Pesa result callbacks, so nobody else can post fake results
function callbackToken(kind) {
  const secret = process.env.MPESA_CALLBACK_SECRET || process.env.JWT_SECRET || "servicehub";
  return require("crypto").createHmac("sha256", secret).update("mpesa:" + kind).digest("hex").slice(0, 32);
}
function callbackBase() {
  try { return new URL(process.env.MPESA_CALLBACK_URL).origin; } catch (e) { return "https://servicehub.co.ke"; }
}

// ─── B2C (pay a provider or refund a client to their M-Pesa) ───────────────
async function b2cPayment({ phone, amount, remarks, occasion }) {
  const accessToken = await getAccessToken();
  const base = callbackBase();
  const payload = {
    OriginatorConversationID: require("crypto").randomUUID(),
    InitiatorName: process.env.MPESA_INITIATOR_NAME,
    SecurityCredential: process.env.MPESA_SECURITY_CREDENTIAL,
    CommandID: "BusinessPayment",
    Amount: Math.floor(amount),
    PartyA: process.env.MPESA_B2C_SHORTCODE || process.env.MPESA_SHORTCODE,
    PartyB: normalisePhone(phone),
    Remarks: String(remarks || "ServiceHub payout").slice(0, 100),
    QueueTimeOutURL: `${base}/api/payments/mpesa/b2c/timeout/${callbackToken("b2c")}`,
    ResultURL: `${base}/api/payments/mpesa/b2c/result/${callbackToken("b2c")}`,
    Occasion: String(occasion || "").slice(0, 100),
  };
  const response = await axios.post(getUrls().b2c, payload, {
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    timeout: 20000,
  });
  return { ...response.data, OriginatorConversationID: response.data.OriginatorConversationID || payload.OriginatorConversationID };
}

function parseB2CResult(body) {
  const r = (body && body.Result) || {};
  const out = {
    resultCode: Number(r.ResultCode),
    resultDesc: r.ResultDesc || "",
    success: Number(r.ResultCode) === 0,
    conversationId: r.ConversationID || null,
    originatorConversationId: r.OriginatorConversationID || null,
    transactionId: r.TransactionID || null,
    amount: null,
    receiver: null,
  };
  const items = (r.ResultParameters && r.ResultParameters.ResultParameter) || [];
  (Array.isArray(items) ? items : [items]).forEach((i) => {
    if (!i) return;
    if (i.Key === "TransactionAmount") out.amount = Number(i.Value);
    if (i.Key === "TransactionReceipt") out.transactionId = i.Value || out.transactionId;
    if (i.Key === "ReceiverPartyPublicName") out.receiver = i.Value;
  });
  return out;
}

module.exports = {
  initiateSTKPush,
  b2cPayment,
  parseB2CResult,
  isConfigured,
  b2cConfigured,
  callbackToken,
  querySTKPush,
  parseSTKCallback,
  normalisePhone,
};
