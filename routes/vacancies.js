// routes/vacancies.js
// ServiceHub Kenya - vacancies for employers and candidates (/api/vacancies/...).
// Anyone can read open vacancies. Posting, applying and following applications needs an account.
// HR decisions are made in routes/vacancy-admin.js.
const express = require("express");
const router = express.Router();
const firebase = require("../config/firebase");
const { verifyJWT, optionalAuth } = require("../middleware/auth");
const V = require("../services/vacancies");
const { COL, VACANCY, STAGE, EMPLOYER_STAGES, DEFAULT_MAX_APPLICATIONS, MAX_ACTIVE_VACANCIES } = V;

const col = (name) => firebase.db.collection(name);
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const serverError = (res, where, e) => { console.error(`Vacancies ${where}:`, e.message); return fail(res, 500, "Something went wrong. Please try again."); };

/* ── Public ─────────────────────────────────────────────────────────────── */

// Open vacancies, newest first. Filters: q, county, category, type
router.get("/", async (req, res) => {
  try {
    const q = V.str(req.query.q, 80).toLowerCase();
    const county = V.str(req.query.county, 40).toLowerCase();
    const category = V.str(req.query.category, 80).toLowerCase();
    const type = V.str(req.query.type, 20).toLowerCase();
    const snap = await col(COL.VACANCIES).where("status", "==", VACANCY.OPEN).limit(500).get();
    const today = V.nairobiToday();
    let list = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((v) => !v.deadline || v.deadline >= today);
    if (q) list = list.filter((v) => [v.title, v.companyName, v.description, v.category].some((x) => String(x || "").toLowerCase().includes(q)));
    if (county) list = list.filter((v) => String(v.county || "").toLowerCase() === county);
    if (category) list = list.filter((v) => String(v.category || "").toLowerCase() === category);
    if (type) list = list.filter((v) => v.employmentType === type);
    list.sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")));
    res.json({ success: true, total: list.length, vacancies: list.slice(0, 100).map(V.vacancyPublic) });
  } catch (e) { return serverError(res, "list", e); }
});

/* ── Employer: my vacancies ─────────────────────────────────────────────── */

router.get("/mine", verifyJWT, async (req, res) => {
  try {
    const snap = await col(COL.VACANCIES).where("posterId", "==", req.user.uid).limit(200).get();
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(V.byNewest);
    res.json({ success: true, vacancies: list.map(V.vacancyOwner) });
  } catch (e) { return serverError(res, "mine", e); }
});

// Post a vacancy. It is free and waits for ServiceHub's check before it goes live.
router.post("/", verifyJWT, async (req, res) => {
  try {
    const parsed = V.parseVacancy(req.body);
    if (parsed.error) return fail(res, 400, parsed.error);
    const mine = await col(COL.VACANCIES).where("posterId", "==", req.user.uid).limit(100).get();
    const active = mine.docs.map((d) => d.data()).filter((v) => v.status === VACANCY.PENDING || v.status === VACANCY.OPEN).length;
    if (active >= MAX_ACTIVE_VACANCIES) return fail(res, 429, `You can have up to ${MAX_ACTIVE_VACANCIES} vacancies waiting for review or live at a time. Close one to post another.`);

    const ref = col(COL.VACANCIES).doc();
    const t = V.now();
    const data = {
      ...parsed.value, posterId: req.user.uid, posterName: req.user.name || "", posterEmail: req.user.email || "",
      status: VACANCY.PENDING, applicationsCount: 0, forwardedCount: 0, reportsCount: 0,
      maxApplications: DEFAULT_MAX_APPLICATIONS, createdAt: t, updatedAt: t, publishedAt: null,
    };
    await ref.set(data);
    res.status(201).json({
      success: true, vacancy: V.vacancyOwner({ id: ref.id, ...data }),
      message: "Thank you. ServiceHub checks every vacancy before it goes live, and we'll let you know once it's approved.",
    });
  } catch (e) { return serverError(res, "create", e); }
});

// Edit a vacancy. Any change sends it back for checking, so it is hidden until it is approved again.
router.put("/:id", verifyJWT, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.posterId !== req.user.uid) return fail(res, 403, "Only the employer who posted this vacancy can change it.");
    if (![VACANCY.PENDING, VACANCY.OPEN, VACANCY.REJECTED].includes(v.status)) return fail(res, 409, "This vacancy can no longer be changed.");
    const parsed = V.parseVacancy(req.body);
    if (parsed.error) return fail(res, 400, parsed.error);
    const wasLive = v.status === VACANCY.OPEN;
    const update = { ...parsed.value, status: VACANCY.PENDING, rejectReason: "", updatedAt: V.now() };
    await col(COL.VACANCIES).doc(v.id).update(update);
    res.json({
      success: true, vacancy: V.vacancyOwner({ ...v, ...update }),
      message: wasLive ? "Your changes are saved. The vacancy is hidden until ServiceHub has checked it again." : "Your changes are saved.",
    });
  } catch (e) { return serverError(res, "update", e); }
});

router.post("/:id/close", verifyJWT, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.posterId !== req.user.uid) return fail(res, 403, "Only the employer who posted this vacancy can close it.");
    if (v.status === VACANCY.CLOSED) return fail(res, 409, "This vacancy is already closed.");
    const t = V.now();
    await col(COL.VACANCIES).doc(v.id).update({ status: VACANCY.CLOSED, closedAt: t, updatedAt: t });
    res.json({ success: true, message: "The vacancy is closed. No new applications will be taken." });
  } catch (e) { return serverError(res, "close", e); }
});

// Candidates HR has forwarded for this vacancy, with their contact details and CV
router.get("/:id/candidates", verifyJWT, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.posterId !== req.user.uid) return fail(res, 403, "Only the employer who posted this vacancy can see its candidates.");
    const snap = await col(COL.APPLICATIONS).where("vacancyId", "==", v.id).limit(500).get();
    const list = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((a) => EMPLOYER_STAGES.includes(a.stage))
      .sort((a, b) => String(b.forwardedAt || "").localeCompare(String(a.forwardedAt || "")));
    res.json({ success: true, vacancy: V.vacancyOwner(v), candidates: list.map(V.employerView) });
  } catch (e) { return serverError(res, "candidates", e); }
});

// The employer's decision on a forwarded candidate: interview, hired or not selected
router.post("/:id/candidates/:appId/respond", verifyJWT, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.posterId !== req.user.uid) return fail(res, 403, "Only the employer who posted this vacancy can respond.");
    const decisions = { interview: STAGE.INTERVIEW, hired: STAGE.HIRED, "not-selected": STAGE.NOT_SELECTED };
    const stage = decisions[V.str(req.body && req.body.decision, 20)];
    if (!stage) return fail(res, 400, "Choose interview, hired or not selected.");
    const a = await V.loadApplication(req.params.appId);
    if (!a || a.vacancyId !== v.id) return fail(res, 404, "This candidate could not be found.");
    if (!EMPLOYER_STAGES.includes(a.stage)) return fail(res, 409, "Only candidates that ServiceHub has forwarded to you can be updated.");
    const note = V.str(req.body && req.body.note, 500);
    const t = V.now();
    await col(COL.APPLICATIONS).doc(a.id).update({ stage, employerNote: note, respondedAt: t, updatedAt: t });
    const status = V.candidateLabel(stage, v.status);
    V.notify(a.applicantId, "vacancy_update", { vacancyId: v.id, title: v.title, stage, message: `Update on your application for "${v.title}": ${status}.` });
    V.mail(a.applicantEmail, `Update on your application: ${v.title}`, "Application update",
      `<p>Hi ${V.esc(a.applicantName)},</p><p>There is an update on your application for <b>${V.esc(v.title)}</b> at ${V.esc(v.companyName)}: <b>${V.esc(status)}</b>.</p>${note ? `<p>${V.esc(note)}</p>` : ""}<p>You can follow it under My applications on the Vacancies page.</p>`);
    res.json({ success: true, message: `Saved: ${status}.` });
  } catch (e) { return serverError(res, "respond", e); }
});

// The CV of a forwarded candidate
router.get("/:id/candidates/:appId/cv", verifyJWT, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.posterId !== req.user.uid) return fail(res, 403, "Only the employer who posted this vacancy can open CVs.");
    const a = await V.loadApplication(req.params.appId);
    if (!a || a.vacancyId !== v.id || !EMPLOYER_STAGES.includes(a.stage)) return fail(res, 404, "This CV is not available.");
    const cv = await col(COL.CVS).doc(a.id).get();
    if (!cv.exists) return fail(res, 404, "This CV is not available.");
    V.sendCv(res, cv.data());
  } catch (e) { return serverError(res, "cv", e); }
});

/* ── Candidates: my applications ────────────────────────────────────────── */

router.get("/applications/mine", verifyJWT, async (req, res) => {
  try {
    const snap = await col(COL.APPLICATIONS).where("applicantId", "==", req.user.uid).limit(200).get();
    const apps = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(V.byNewest);
    const vacancies = await V.loadVacancies(apps.map((a) => a.vacancyId));
    res.json({ success: true, applications: apps.map((a) => V.candidateView(a, vacancies.get(a.vacancyId))) });
  } catch (e) { return serverError(res, "my applications", e); }
});

router.post("/applications/:id/withdraw", verifyJWT, async (req, res) => {
  try {
    const a = await V.loadApplication(req.params.id);
    if (!a || a.applicantId !== req.user.uid) return fail(res, 404, "This application could not be found.");
    if (a.stage === STAGE.HIRED || a.stage === STAGE.WITHDRAWN) return fail(res, 409, "This application can no longer be withdrawn.");
    await col(COL.APPLICATIONS).doc(a.id).update({ stage: STAGE.WITHDRAWN, updatedAt: V.now() });
    res.json({ success: true, message: "Your application has been withdrawn." });
  } catch (e) { return serverError(res, "withdraw", e); }
});

// Apply once for an open vacancy. The application and the CV are saved together.
router.post("/:id/apply", verifyJWT, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    if (v.status !== VACANCY.OPEN) return fail(res, 409, "This vacancy is not accepting applications.");
    if (v.deadline && v.deadline < V.nairobiToday()) return fail(res, 409, "The deadline for this vacancy has passed.");
    if (v.posterId === req.user.uid) return fail(res, 400, "You cannot apply for your own vacancy.");
    if ((v.applicationsCount || 0) >= (v.maxApplications || DEFAULT_MAX_APPLICATIONS)) return fail(res, 409, "This vacancy has received all the applications it can take.");

    const appId = `${v.id}_${req.user.uid}`;
    const existing = await col(COL.APPLICATIONS).doc(appId).get();
    if (existing.exists) return fail(res, 409, "You have already applied for this vacancy.");

    const parsed = V.parseApplication(req.body, req.user);
    if (parsed.error) return fail(res, 400, parsed.error);
    const cv = V.parseCv(req.body && req.body.cv);
    if (cv.error) return fail(res, 400, cv.error);

    const t = V.now();
    const appData = {
      vacancyId: v.id, vacancyTitle: v.title, companyName: v.companyName, posterId: v.posterId,
      applicantId: req.user.uid, applicantName: parsed.value.name, applicantPhone: parsed.value.phone,
      applicantEmail: parsed.value.email, coverNote: parsed.value.coverNote, consentShare: true,
      stage: STAGE.APPLIED, hasCv: Boolean(cv.value), cvName: cv.value ? cv.value.name : "", cvSize: cv.value ? cv.value.size : 0,
      hrNote: "", hrReviewedBy: null, hrReviewedAt: null, forwardedAt: null, employerNote: "", respondedAt: null,
      appliedAt: t, updatedAt: t,
    };
    const batch = V.DB().batch();
    batch.create(col(COL.APPLICATIONS).doc(appId), appData);
    if (cv.value) batch.set(col(COL.CVS).doc(appId), { applicationId: appId, name: cv.value.name, mime: cv.value.mime, size: cv.value.size, data: cv.value.data, createdAt: t });
    batch.update(col(COL.VACANCIES).doc(v.id), { applicationsCount: V.admin.firestore.FieldValue.increment(1) });
    await batch.commit();

    V.mail(appData.applicantEmail, `Application received: ${v.title}`, "Application received",
      `<p>Hi ${V.esc(appData.applicantName)},</p><p>Thank you for applying for <b>${V.esc(v.title)}</b> at ${V.esc(v.companyName)}. The ServiceHub HR team reviews every application by hand, and we'll let you know as it moves forward. You can follow it under My applications on the Vacancies page.</p>`);
    res.status(201).json({
      success: true, application: V.candidateView({ id: appId, ...appData }, v),
      message: "Application sent. The ServiceHub HR team will review it. You can follow it under My applications.",
    });
  } catch (e) {
    if (e && e.code === 6) return fail(res, 409, "You have already applied for this vacancy.");
    return serverError(res, "apply", e);
  }
});

/* ── Anyone signed in: report a vacancy ─────────────────────────────────── */

router.post("/:id/report", verifyJWT, async (req, res) => {
  try {
    const reason = V.str(req.body && req.body.reason, 500);
    if (reason.length < 5) return fail(res, 400, "Tell us briefly why you are reporting this vacancy.");
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    try {
      await col(COL.REPORTS).doc(`${v.id}_${req.user.uid}`).create({ vacancyId: v.id, reporterId: req.user.uid, reason, createdAt: V.now() });
    } catch (e) {
      if (e && e.code === 6) return fail(res, 409, "You have already reported this vacancy. Thank you.");
      throw e;
    }
    await col(COL.VACANCIES).doc(v.id).update({ reportsCount: V.admin.firestore.FieldValue.increment(1) });
    res.json({ success: true, message: "Thank you. The HR team will look at this vacancy." });
  } catch (e) { return serverError(res, "report", e); }
});

// Public detail of an open vacancy. The employer who posted it also sees it while it is waiting for review.
router.get("/:id", optionalAuth, async (req, res) => {
  try {
    const v = await V.loadVacancy(req.params.id);
    if (!v) return fail(res, 404, "This vacancy could not be found.");
    const isOwner = Boolean(req.user && req.user.uid === v.posterId);
    if (isOwner) return res.json({ success: true, vacancy: V.vacancyOwner(v) });
    if (v.status !== VACANCY.OPEN) return fail(res, 404, "This vacancy is no longer available.");
    res.json({ success: true, vacancy: V.vacancyPublic(v) });
  } catch (e) { return serverError(res, "detail", e); }
});

module.exports = router;
