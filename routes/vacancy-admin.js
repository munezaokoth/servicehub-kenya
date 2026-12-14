// routes/vacancy-admin.js
// ServiceHub Kenya - HR tools for vacancies (/api/admin/vacancies..., /api/admin/vacancy-applications...).
// Mounted before routes/admin.js. Every request re-checks the admin account, the same way routes/admin.js does.
// The HR team checks each vacancy before it goes live, reviews every application by hand, and forwards
// only the candidates it recommends to the employer.
const express = require("express");
const router = express.Router();
const firebase = require("../config/firebase");
const { verifyJWT } = require("../middleware/auth");
const { isAdminUser } = require("../utils/admin");
const V = require("../services/vacancies");
const { COL, VACANCY, STAGE, HR_STAGES } = V;

const col = (name) => firebase.db.collection(name);
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const serverError = (res, where, e) => { console.error(`Vacancy HR ${where}:`, e.message); return fail(res, 500, "Something went wrong. Please try again."); };

async function requireAdmin(req, res, next) {
  try {
    const doc = await col(COL.USERS).doc(req.user.uid).get();
    if (!doc.exists || !isAdminUser(doc.data())) return res.status(403).json({ success: false, code: "NOT_ADMIN", message: "This account is not an admin" });
    req.admin = doc.data();
    next();
  } catch (e) {
    console.error("Vacancy HR admin check:", e.message);
    res.status(500).json({ success: false, message: "Could not check admin access" });
  }
}
const guard = [verifyJWT, requireAdmin];

/* ── Counts for the tab badge ───────────────────────────────────────────── */

router.get("/vacancies/summary", guard, async (req, res) => {
  try {
    const [pending, queue] = await Promise.all([
      col(COL.VACANCIES).where("status", "==", VACANCY.PENDING).limit(500).get(),
      col(COL.APPLICATIONS).where("stage", "in", [STAGE.APPLIED, STAGE.UNDER_REVIEW]).limit(1000).get(),
    ]);
    res.json({ success: true, pendingVacancies: pending.size, applicationsToReview: queue.size });
  } catch (e) { return serverError(res, "summary", e); }
});

/* ── Vacancies ──────────────────────────────────────────────────────────── */

router.get("/vacancies", guard, async (req, res) => {
  try {
    const status = V.str(req.query.status, 20) || VACANCY.PENDING;
    if (![VACANCY.PENDING, VACANCY.OPEN, VACANCY.CLOSED, VACANCY.REJECTED, "all"].includes(status)) return fail(res, 400, "Unknown status.");
    let q = col(COL.VACANCIES);
    if (status !== "all") q = q.where("status", "==", status);
    const snap = await q.limit(500).get();
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(V.byNewest);
    res.json({ success: true, total: list.length, vacancies: list.map(V.vacancyHR) });
  } catch (e) { return serverError(res, "list", e); }
});

router.get("/vacancies/:id", guard, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    const [reports, apps] = await Promise.all([
      col(COL.REPORTS).where("vacancyId", "==", v.id).limit(100).get(),
      col(COL.APPLICATIONS).where("vacancyId", "==", v.id).limit(1000).get(),
    ]);
    const stageCounts = {};
    apps.docs.forEach((d) => { const s = d.data().stage; stageCounts[s] = (stageCounts[s] || 0) + 1; });
    res.json({
      success: true, vacancy: V.vacancyHR(v), stageCounts,
      reports: reports.docs.map((d) => d.data()).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    });
  } catch (e) { return serverError(res, "detail", e); }
});

// Approve (goes live) or reject (the employer is told why and can edit and resubmit)
router.post("/vacancies/:id/verify", guard, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.status !== VACANCY.PENDING) return fail(res, 409, "Only vacancies waiting for review can be approved or rejected.");
    const decision = V.str(req.body && req.body.decision, 10);
    if (decision !== "approve" && decision !== "reject") return fail(res, 400, "Choose approve or reject.");
    const reason = V.str(req.body && req.body.reason, 500);
    if (decision === "reject" && reason.length < 5) return fail(res, 400, "Tell the employer why the vacancy was rejected.");

    const t = V.now();
    const update = decision === "approve"
      ? { status: VACANCY.OPEN, publishedAt: t, rejectReason: "", reviewedBy: req.user.uid, reviewedAt: t, updatedAt: t }
      : { status: VACANCY.REJECTED, rejectReason: reason, reviewedBy: req.user.uid, reviewedAt: t, updatedAt: t };
    await col(COL.VACANCIES).doc(v.id).update(update);

    if (decision === "approve") {
      V.notify(v.posterId, "vacancy_approved", { vacancyId: v.id, title: v.title, message: `Your vacancy "${v.title}" is now live on ServiceHub.` });
      V.mail(v.posterEmail, `Your vacancy is live: ${v.title}`, "Your vacancy is live",
        `<p>Hi ${V.esc(v.posterName)},</p><p>Your vacancy <b>${V.esc(v.title)}</b> at ${V.esc(v.companyName)} has been checked and is now live on ServiceHub. Candidates apply through ServiceHub, and our HR team will send you the ones we recommend.</p>`);
    } else {
      V.notify(v.posterId, "vacancy_rejected", { vacancyId: v.id, title: v.title, message: `Your vacancy "${v.title}" was not approved. Open My vacancies to see why.` });
      V.mail(v.posterEmail, `Your vacancy was not approved: ${v.title}`, "Vacancy not approved",
        `<p>Hi ${V.esc(v.posterName)},</p><p>Your vacancy <b>${V.esc(v.title)}</b> was not approved yet.</p><p><b>Reason:</b> ${V.esc(reason)}</p><p>You can edit it and send it again from My vacancies on the Vacancies page.</p>`);
    }
    res.json({
      success: true, vacancy: V.vacancyHR({ ...v, ...update }),
      message: decision === "approve" ? "Vacancy approved and published." : "Vacancy rejected. The employer has been told why.",
    });
  } catch (e) { return serverError(res, "verify", e); }
});

// Close a vacancy (for example after a report), with a reason the employer will see
router.post("/vacancies/:id/close", guard, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.status === VACANCY.CLOSED) return fail(res, 409, "This vacancy is already closed.");
    const reason = V.str(req.body && req.body.reason, 500);
    if (reason.length < 5) return fail(res, 400, "Give a reason for closing this vacancy.");
    const t = V.now();
    await col(COL.VACANCIES).doc(v.id).update({ status: VACANCY.CLOSED, closeReason: reason, closedAt: t, updatedAt: t, reviewedBy: req.user.uid, reviewedAt: t });
    V.notify(v.posterId, "vacancy_closed", { vacancyId: v.id, title: v.title, message: `ServiceHub closed your vacancy "${v.title}".` });
    V.mail(v.posterEmail, `Your vacancy was closed: ${v.title}`, "Vacancy closed",
      `<p>Hi ${V.esc(v.posterName)},</p><p>ServiceHub has closed your vacancy <b>${V.esc(v.title)}</b>.</p><p><b>Reason:</b> ${V.esc(reason)}</p>`);
    res.json({ success: true, message: "Vacancy closed. The employer has been told why." });
  } catch (e) { return serverError(res, "close", e); }
});

/* ── Applications: the HR review queue ──────────────────────────────────── */

// stage=queue (default) lists applications still to review. Or pass applied, under-review,
// recommended, not-recommended or all. vacancyId narrows it to one vacancy.
router.get("/vacancy-applications", guard, async (req, res) => {
  try {
    const stage = V.str(req.query.stage, 30) || "queue";
    const vacancyId = V.str(req.query.vacancyId, 60);
    let q = col(COL.APPLICATIONS);
    if (stage === "queue") q = q.where("stage", "in", [STAGE.APPLIED, STAGE.UNDER_REVIEW]);
    else if (HR_STAGES.includes(stage)) q = q.where("stage", "==", stage);
    else if (stage !== "all") return fail(res, 400, "Unknown stage.");
    if (vacancyId && stage !== "queue") q = q.where("vacancyId", "==", vacancyId);
    const snap = await q.limit(500).get();
    let list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (vacancyId && stage === "queue") list = list.filter((a) => a.vacancyId === vacancyId);
    list.sort(V.byNewest);
    res.json({ success: true, total: list.length, applications: list.map(V.applicationHR) });
  } catch (e) { return serverError(res, "queue", e); }
});

router.get("/vacancy-applications/:id", guard, async (req, res) => {
  try {
    const a = await V.loadApplication(req.params.id);
    if (!a) return fail(res, 404, "This application could not be found.");
    const v = await V.loadVacancy(a.vacancyId);
    res.json({ success: true, application: V.applicationHR(a), vacancy: v ? V.vacancyHR(v) : null });
  } catch (e) { return serverError(res, "application", e); }
});

router.get("/vacancy-applications/:id/cv", guard, async (req, res) => {
  try {
    const cv = await col(COL.CVS).doc(req.params.id).get();
    if (!cv.exists) return fail(res, 404, "This CV is not available.");
    V.sendCv(res, cv.data());
  } catch (e) { return serverError(res, "cv", e); }
});

// HR's review: under review, recommend, or not recommend. Notes stay inside ServiceHub.
router.post("/vacancy-applications/:id/review", guard, async (req, res) => {
  try {
    const a = await V.loadApplication(req.params.id);
    if (!a) return fail(res, 404, "This application could not be found.");
    if (!HR_STAGES.includes(a.stage)) return fail(res, 409, "This application has already been forwarded or closed, so its HR review can no longer change.");
    const decision = V.str(req.body && req.body.decision, 20);
    const stages = { "under-review": STAGE.UNDER_REVIEW, recommend: STAGE.RECOMMENDED, "not-recommend": STAGE.NOT_RECOMMENDED };
    // "note" saves the HR note only and leaves the stage as it is
    if (decision !== "note" && !stages[decision]) return fail(res, 400, "Choose under review, recommend, not recommend or save note.");
    const note = V.str(req.body && req.body.note, 1000);
    const t = V.now();
    const update = decision === "note"
      ? { hrNote: note, hrReviewedBy: req.user.uid, hrReviewedAt: t, updatedAt: t }
      : { stage: stages[decision], hrNote: note || a.hrNote || "", hrReviewedBy: req.user.uid, hrReviewedAt: t, updatedAt: t };
    await col(COL.APPLICATIONS).doc(a.id).update(update);
    res.json({ success: true, application: V.applicationHR({ ...a, ...update }), message: "Review saved." });
  } catch (e) { return serverError(res, "review", e); }
});

// Forward a recommended candidate to the employer. Only then does the employer see them.
router.post("/vacancy-applications/:id/forward", guard, async (req, res) => {
  try {
    const a = await V.loadApplication(req.params.id);
    if (!a) return fail(res, 404, "This application could not be found.");
    if (a.stage !== STAGE.RECOMMENDED) return fail(res, 409, "Only candidates HR has recommended can be forwarded to the employer.");
    const v = await V.loadVacancy(a.vacancyId);
    if (!v || v.status !== VACANCY.OPEN) return fail(res, 409, "This vacancy is not open, so candidates cannot be forwarded to it.");

    const t = V.now();
    const batch = V.DB().batch();
    batch.update(col(COL.APPLICATIONS).doc(a.id), { stage: STAGE.FORWARDED, forwardedAt: t, forwardedBy: req.user.uid, updatedAt: t });
    batch.update(col(COL.VACANCIES).doc(v.id), { forwardedCount: V.admin.firestore.FieldValue.increment(1) });
    await batch.commit();

    V.notify(v.posterId, "vacancy_candidate", { vacancyId: v.id, title: v.title, message: `A candidate has been forwarded for "${v.title}". Open My vacancies to review them.` });
    V.mail(v.posterEmail, `New candidate for ${v.title}`, "New candidate forwarded",
      `<p>Hi ${V.esc(v.posterName)},</p><p>ServiceHub has recommended a candidate for <b>${V.esc(v.title)}</b>: <b>${V.esc(a.applicantName)}</b>, ${V.esc(a.applicantPhone)}${a.applicantEmail ? ", " + V.esc(a.applicantEmail) : ""}.</p><p>Sign in and open My vacancies on the Vacancies page to read the application, open the CV and respond.</p>`);
    V.notify(a.applicantId, "vacancy_update", { vacancyId: v.id, title: v.title, stage: STAGE.FORWARDED, message: `Your application for "${v.title}" has been shared with the employer.` });

    res.json({ success: true, application: V.applicationHR({ ...a, stage: STAGE.FORWARDED, forwardedAt: t }), message: "Candidate forwarded to the employer." });
  } catch (e) { return serverError(res, "forward", e); }
});

module.exports = router;
