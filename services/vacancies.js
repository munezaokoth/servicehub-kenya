// services/vacancies.js
// ServiceHub Kenya - vacancies: the rules shared by employers, candidates and the HR team.
// Posting a vacancy is free. ServiceHub checks every vacancy before it goes live. Candidates apply
// through ServiceHub, the HR team reviews every application by hand, and only the candidates HR
// recommends are forwarded to the employer. HR notes and candidates who were not recommended never
// reach the employer.

const firebase = require("../config/firebase");
const email = require("./email");

const COL = {
  USERS: "users",
  VACANCIES: "vacancies",
  APPLICATIONS: "vacancy_applications",
  CVS: "vacancy_cvs",
  REPORTS: "vacancy_reports",
};
const VACANCY = { PENDING: "pending-review", OPEN: "open", CLOSED: "closed", REJECTED: "rejected" };
const STAGE = {
  APPLIED: "applied",
  UNDER_REVIEW: "under-review",
  RECOMMENDED: "recommended",
  NOT_RECOMMENDED: "not-recommended",
  FORWARDED: "forwarded",
  INTERVIEW: "interview",
  HIRED: "hired",
  NOT_SELECTED: "not-selected",
  WITHDRAWN: "withdrawn",
};
const HR_STAGES = [STAGE.APPLIED, STAGE.UNDER_REVIEW, STAGE.RECOMMENDED, STAGE.NOT_RECOMMENDED];
const EMPLOYER_STAGES = [STAGE.FORWARDED, STAGE.INTERVIEW, STAGE.HIRED, STAGE.NOT_SELECTED];
const EMPLOYMENT_TYPES = ["full-time", "part-time", "contract", "temporary", "internship", "casual"];
const CV_TYPES = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};
const CV_MAX_BYTES = 600 * 1024;
const CV_REQUIRED = true;            // HR reviews every application by hand, so a CV is expected
const DEFAULT_MAX_APPLICATIONS = 300;
const MAX_ACTIVE_VACANCIES = 10;     // waiting for review or live, per employer account
const MAX_DAYS_AHEAD = 180;

const DB = () => firebase.db;
const { admin } = firebase;
const now = () => new Date().toISOString();
const nairobiToday = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const byNewest = (a, b) => String(b.createdAt || b.appliedAt || "").localeCompare(String(a.createdAt || a.appliedAt || ""));

/* ── Input checks ──────────────────────────────────────────────────────── */

function cleanPhone(p) {
  const d = String(p == null ? "" : p).replace(/[\s\-()]/g, "");
  return /^(\+?254|0)?[17]\d{8}$/.test(d) ? d : null;
}
// "" when empty, null when not a valid address
function cleanEmail(e) {
  const s = str(e, 120).toLowerCase();
  if (!s) return "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s : null;
}
// "" when empty, null when not a valid web address
function cleanUrl(u) {
  const s = str(u, 200);
  if (!s) return "";
  try {
    const x = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s);
    return /^https?:$/.test(x.protocol) ? x.href : null;
  } catch { return null; }
}

function parseVacancy(b = {}) {
  const fail = (error) => ({ error });
  const v = {
    title: str(b.title, 120),
    category: str(b.category, 80),
    description: str(b.description, 4000),
    requirements: str(b.requirements, 2000),
    county: str(b.county, 40),
    subcounty: str(b.subcounty, 60),
    employmentType: str(b.employmentType, 20),
    companyName: str(b.companyName, 120),
    registrationNo: str(b.registrationNo, 30).toUpperCase(),
    contactPhone: cleanPhone(b.contactPhone),
    contactEmail: cleanEmail(b.contactEmail),
    websiteUrl: cleanUrl(b.websiteUrl),
    deadline: "",
  };
  if (v.title.length < 3) return fail("Give the job a title (at least 3 characters).");
  if (!v.category) return fail("Choose a category for the job.");
  if (v.description.length < 30) return fail("Describe the job in at least 30 characters: what the work is and what a good candidate does.");
  if (!v.county) return fail("Choose the county where the job is.");
  if (!EMPLOYMENT_TYPES.includes(v.employmentType)) return fail("Choose the type of employment.");
  if (v.companyName.length < 2) return fail("Enter the name of the company or organisation.");
  if (!/^[A-Z0-9\/-]{5,30}$/.test(v.registrationNo)) return fail("Enter the company's business registration number or KRA PIN.");
  if (!v.contactPhone) return fail("Enter a valid Kenyan phone number for the company.");
  if (v.contactEmail === null) return fail("Enter a valid contact email, or leave it empty.");
  if (v.websiteUrl === null) return fail("Enter a valid website address, or leave it empty.");

  const positions = Number(b.positions || 1);
  if (!Number.isInteger(positions) || positions < 1 || positions > 500) return fail("The number of positions must be between 1 and 500.");
  v.positions = positions;

  const money = (x) => {
    if (x === "" || x == null) return null;
    const n = Number(x);
    return Number.isInteger(n) && n >= 0 && n <= 10000000 ? n : NaN;
  };
  v.salaryMin = money(b.salaryMin);
  v.salaryMax = money(b.salaryMax);
  if (Number.isNaN(v.salaryMin) || Number.isNaN(v.salaryMax)) return fail("The salary must be a whole number of shillings.");
  if (v.salaryMin !== null && v.salaryMax !== null && v.salaryMax < v.salaryMin) return fail("The highest salary is lower than the lowest salary.");

  const d = str(b.deadline, 10);
  if (d) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return fail("The deadline must be a date.");
    const end = new Date(d + "T23:59:59+03:00");
    if (isNaN(end.getTime())) return fail("The deadline must be a date.");
    if (d < nairobiToday()) return fail("The deadline has already passed.");
    if (end.getTime() - Date.now() > MAX_DAYS_AHEAD * 864e5) return fail("A deadline can be at most six months away.");
    v.deadline = d;
  }
  return { value: v };
}

// A PDF, DOC or DOCX file must start with its own signature, so a renamed file is refused
function looksLikeCv(buf, mime) {
  if (mime === "application/pdf") return buf.slice(0, 4).toString("latin1") === "%PDF";
  if (mime === "application/msword") return buf.slice(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  return buf.slice(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
}

function parseCv(cv) {
  if (!cv || !cv.data) return CV_REQUIRED ? { error: "Attach your CV (PDF or Word, up to 600 KB)." } : { value: null };
  const mime = str(cv.type, 100);
  if (!CV_TYPES[mime]) return { error: "Your CV must be a PDF or a Word document." };
  const data = String(cv.data).replace(/^data:[^,]+,/, "");
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(data)) return { error: "Your CV could not be read. Please attach it again." };
  const buf = Buffer.from(data, "base64");
  if (!buf.length) return { error: "Your CV could not be read. Please attach it again." };
  if (buf.length > CV_MAX_BYTES) return { error: "Your CV is larger than 600 KB. Please send a smaller file." };
  if (!looksLikeCv(buf, mime)) return { error: "Your CV could not be read. Please attach it again." };
  const base = str(cv.name, 100).replace(/\.(pdf|docx?|PDF|DOCX?)$/, "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim() || "CV";
  return { value: { name: `${base}.${CV_TYPES[mime]}`, mime, size: buf.length, data } };
}

function parseApplication(b = {}, user) {
  const name = str(b.applicantName || user.name, 80);
  if (name.length < 2) return { error: "Enter your full name." };
  const phone = cleanPhone(b.applicantPhone);
  if (!phone) return { error: "Enter a valid Kenyan phone number." };
  const email_ = cleanEmail(b.applicantEmail || user.email);
  if (email_ === null) return { error: "Enter a valid email address, or leave it empty." };
  const consent = b.consent === true || b.consent === "true";
  if (!consent) return { error: "Please agree that ServiceHub HR may share your application with the employer if you are recommended." };
  return { value: { name, phone, email: email_, coverNote: str(b.coverNote, 1500), consent: true } };
}

/* ── Shapes sent to each audience ──────────────────────────────────────── */

// Anyone: only what a job seeker needs to read the advert
function vacancyPublic(v) {
  return {
    id: v.id, title: v.title, category: v.category, description: v.description, requirements: v.requirements || "",
    county: v.county, subcounty: v.subcounty || "", employmentType: v.employmentType, positions: v.positions,
    salaryMin: v.salaryMin ?? null, salaryMax: v.salaryMax ?? null, deadline: v.deadline || "",
    companyName: v.companyName, websiteUrl: v.websiteUrl || "", publishedAt: v.publishedAt || v.createdAt,
  };
}
// The employer who posted it
function vacancyOwner(v) {
  return {
    ...vacancyPublic(v), status: v.status, rejectReason: v.rejectReason || "", registrationNo: v.registrationNo,
    contactPhone: v.contactPhone, contactEmail: v.contactEmail || "", applicationsCount: v.applicationsCount || 0,
    forwardedCount: v.forwardedCount || 0, maxApplications: v.maxApplications || DEFAULT_MAX_APPLICATIONS,
    createdAt: v.createdAt, updatedAt: v.updatedAt, closedAt: v.closedAt || null,
  };
}
// HR team
function vacancyHR(v) {
  return {
    ...vacancyOwner(v), posterId: v.posterId, posterName: v.posterName || "", posterEmail: v.posterEmail || "",
    reportsCount: v.reportsCount || 0, reviewedAt: v.reviewedAt || null, reviewedBy: v.reviewedBy || null,
    closeReason: v.closeReason || "",
  };
}

const CANDIDATE_LABEL = {
  [STAGE.APPLIED]: "Application received",
  [STAGE.UNDER_REVIEW]: "Under review",
  [STAGE.RECOMMENDED]: "Under review",          // HR's decision stays private until the candidate is forwarded
  [STAGE.NOT_RECOMMENDED]: "Not shortlisted this time",
  [STAGE.FORWARDED]: "Shared with the employer",
  [STAGE.INTERVIEW]: "Interview requested",
  [STAGE.HIRED]: "Hired",
  [STAGE.NOT_SELECTED]: "Not selected this time",
  [STAGE.WITHDRAWN]: "Withdrawn",
};
function candidateLabel(stage, vacancyStatus) {
  if (vacancyStatus === VACANCY.CLOSED && HR_STAGES.includes(stage)) return "Position closed";
  return CANDIDATE_LABEL[stage] || stage;
}
// The applicant
function candidateView(a, v) {
  return {
    id: a.id, vacancyId: a.vacancyId, vacancyTitle: a.vacancyTitle, companyName: a.companyName,
    status: candidateLabel(a.stage, v && v.status), stage: a.stage,
    employerNote: EMPLOYER_STAGES.includes(a.stage) ? a.employerNote || "" : "",
    cvName: a.cvName || "", appliedAt: a.appliedAt, updatedAt: a.updatedAt,
  };
}
// The employer, for forwarded candidates only
function employerView(a) {
  return {
    id: a.id, applicantName: a.applicantName, applicantPhone: a.applicantPhone, applicantEmail: a.applicantEmail || "",
    coverNote: a.coverNote || "", cvName: a.cvName || "", cvSize: a.cvSize || 0, stage: a.stage,
    employerNote: a.employerNote || "", appliedAt: a.appliedAt, forwardedAt: a.forwardedAt || null,
    respondedAt: a.respondedAt || null,
  };
}
// HR team
function applicationHR(a) {
  return {
    ...employerView(a), applicantId: a.applicantId, vacancyId: a.vacancyId, vacancyTitle: a.vacancyTitle,
    companyName: a.companyName, hrNote: a.hrNote || "", hrReviewedAt: a.hrReviewedAt || null,
    hrReviewedBy: a.hrReviewedBy || null, updatedAt: a.updatedAt,
  };
}

/* ── Data helpers ──────────────────────────────────────────────────────── */

async function loadVacancy(id) {
  if (!id || typeof id !== "string") return null;
  const snap = await DB().collection(COL.VACANCIES).doc(id).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}
async function loadApplication(id) {
  if (!id || typeof id !== "string") return null;
  const snap = await DB().collection(COL.APPLICATIONS).doc(id).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}
// Map of vacancy id → vacancy, for a list of ids
async function loadVacancies(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  if (!unique.length) return map;
  const snaps = await DB().getAll(...unique.map((id) => DB().collection(COL.VACANCIES).doc(id)));
  snaps.forEach((s) => { if (s.exists) map.set(s.id, { id: s.id, ...s.data() }); });
  return map;
}

function sendCv(res, cv) {
  res.setHeader("Content-Type", cv.mime);
  res.setHeader("Content-Disposition", `attachment; filename="${String(cv.name || "cv").replace(/"/g, "")}"`);
  res.setHeader("Cache-Control", "no-store");
  res.send(Buffer.from(cv.data, "base64"));
}

/* ── Messages (live notification + email, never blocking the request) ── */

function notify(uid, type, data) {
  if (!uid) return;
  try {
    const { getIO } = require("../utils/socket");
    const io = getIO && getIO();
    if (io) io.to(`user:${uid}`).emit("notification", { type, ...data });
  } catch (e) {}
}
function mail(to, subject, title, bodyHtml) {
  if (!to) return;
  email.sendVacancyNoticeEmail({ to, subject, title, html: bodyHtml }).catch((e) => console.error("Vacancy email:", e.message));
}

module.exports = {
  COL, VACANCY, STAGE, HR_STAGES, EMPLOYER_STAGES, EMPLOYMENT_TYPES, CV_REQUIRED, DEFAULT_MAX_APPLICATIONS, MAX_ACTIVE_VACANCIES,
  admin, now, nairobiToday, str, esc, byNewest, DB,
  parseVacancy, parseApplication, parseCv, cleanPhone, cleanEmail,
  vacancyPublic, vacancyOwner, vacancyHR, candidateLabel, candidateView, employerView, applicationHR,
  loadVacancy, loadApplication, loadVacancies, sendCv, notify, mail,
};
