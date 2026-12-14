// public/vacancies.js
// ServiceHub Kenya - vacancies page: browse, post (free), apply once, follow applications,
// and for employers: see the candidates ServiceHub forwards, respond, and open CVs.
(function () {
  "use strict";

  const COUNTIES = ["Mombasa","Kwale","Kilifi","Tana River","Lamu","Taita-Taveta","Garissa","Wajir","Mandera","Marsabit","Isiolo","Meru","Tharaka-Nithi","Embu","Kitui","Machakos","Makueni","Nyandarua","Nyeri","Kirinyaga","Murang'a","Kiambu","Turkana","West Pokot","Samburu","Trans Nzoia","Uasin Gishu","Elgeyo-Marakwet","Nandi","Baringo","Laikipia","Nakuru","Narok","Kajiado","Kericho","Bomet","Kakamega","Vihiga","Bungoma","Busia","Siaya","Kisumu","Homa Bay","Migori","Kisii","Nyamira","Nairobi"];
  const CATEGORIES = ["Accounting and finance","Administration and office","Agriculture","Automotive and mechanics","Beauty and hair","Catering and food","Cleaning and facilities","Construction","Customer service","Driving and logistics","Education and tutoring","Electrical","Engineering","Healthcare","Hospitality","Plumbing","Retail and sales","Security","Software and IT","Other"];
  const TYPE = { "full-time": "Full-time", "part-time": "Part-time", contract: "Contract", temporary: "Temporary", internship: "Internship", casual: "Casual" };
  const STAGE_LABEL = { applied: "Application received", "under-review": "Under review", recommended: "Under review", "not-recommended": "Not shortlisted this time", forwarded: "Shared with the employer", interview: "Interview requested", hired: "Hired", "not-selected": "Not selected this time", withdrawn: "Withdrawn" };
  const STAGE_CLASS = { applied: "", "under-review": "", recommended: "", "not-recommended": "r", forwarded: "b", interview: "b", hired: "g", "not-selected": "r", withdrawn: "r" };
  const VACANCY_LABEL = { "pending-review": ["Waiting for checking", "a"], open: ["Live", "g"], closed: ["Closed", ""], rejected: ["Not approved", "r"] };
  const CV_MAX = 600 * 1024;

  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const kes = (n) => (n == null ? "" : "KES " + Number(n).toLocaleString("en-KE"));
  const date = (d) => { if (!d) return ""; const t = new Date(d); return isNaN(t) ? "" : t.toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" }); };
  // Reads the signed-in person's name, email and id from the session token (used for prefills and ownership checks only)
  const tokenPerson = () => { try { const p = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); return { uid: p.uid, name: p.name || "", email: p.email || "" }; } catch (e) { return { uid: null, name: "", email: "" }; } };

  let token = null; try { token = localStorage.getItem("sh_token"); } catch (e) {}
  let me = token ? tokenPerson() : {};
  let editing = null;      // vacancy being edited, if any

  function toast(t) { const d = document.createElement("div"); d.className = "toast"; d.textContent = t; document.body.appendChild(d); setTimeout(() => d.remove(), 3000); }

  async function api(path, opts = {}) {
    const headers = { ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) };
    let r;
    try {
      r = await fetch("/api" + path, { method: opts.method || "GET", headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch (e) { return { ok: false, message: "Cannot reach ServiceHub. Check your connection and try again." }; }
    const d = await r.json().catch(() => ({ success: false, message: "Server error (" + r.status + ")" }));
    d.ok = r.ok && d.success !== false;
    if (r.status === 401) { token = null; try { localStorage.removeItem("sh_token"); } catch (e) {} updateAuth(); }
    return d;
  }

  function signedIn() { return Boolean(token); }
  function needSignIn(el, what) {
    el.innerHTML = `<div class="notice warn">To ${esc(what)}, <a href="/">sign in on the home page</a>, then come back here.</div>`;
  }
  function updateAuth() {
    const mine = $("#tab-mine"), apps = $("#tab-apps");
    if (mine) mine.innerHTML = `<i class="fas fa-building"></i> My vacancies`;
    if (apps) apps.innerHTML = `<i class="fas fa-file-alt"></i> My applications`;
    if (!signedIn()) { $("#post-signin").classList.remove("hidden"); $("#post-form").classList.add("hidden"); }
    else { $("#post-signin").classList.add("hidden"); $("#post-form").classList.remove("hidden"); }
  }

  /* ── Tabs ──────────────────────────────────────────────────────────── */

  // keepForm is true only when a vacancy was just opened for editing
  function go(tab, keepForm) {
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
    ["browse", "post", "mine", "applications"].forEach((t) => {
      const sec = { browse: "#v-browse", post: "#v-post", mine: "#v-mine", applications: "#v-apps" }[t];
      $(sec).classList.toggle("hidden", t !== tab);
    });
    if (tab === "browse") loadList();
    if (tab === "post" && !keepForm) resetForm();
    if (tab === "mine") loadMine();
    if (tab === "applications") loadApplications();
    window.scrollTo(0, 0);
  }
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("button[data-tab]"); if (b) go(b.dataset.tab); });

  /* ── Browse ────────────────────────────────────────────────────────── */

  function fillSelect(sel, items, first) {
    sel.innerHTML = (first ? `<option value="">${first}</option>` : "") + items.map((i) => `<option value="${esc(i)}">${esc(i)}</option>`).join("");
  }
  fillSelect($("#f-county"), COUNTIES, "All counties");
  fillSelect($("#f-category"), CATEGORIES, "All categories");
  fillSelect($("#p-county"), COUNTIES);
  fillSelect($("#p-category"), CATEGORIES);

  function vacancyCard(v) {
    return `<div class="card" data-id="${esc(v.id)}" style="cursor:pointer">
      <h3>${esc(v.title)}</h3>
      <div>${esc(v.companyName)}</div>
      <div class="meta">
        <span><i class="fas fa-map-marker-alt"></i>${esc([v.subcounty, v.county].filter(Boolean).join(", "))}</span>
        <span><i class="fas fa-briefcase"></i>${esc(TYPE[v.employmentType] || v.employmentType)}</span>
        ${v.salaryMin != null || v.salaryMax != null ? `<span><i class="fas fa-money-bill-wave"></i>${esc(v.salaryMin != null && v.salaryMax != null ? kes(v.salaryMin) + " – " + kes(v.salaryMax) : kes(v.salaryMin ?? v.salaryMax))}</span>` : ""}
        ${v.deadline ? `<span><i class="fas fa-calendar-day"></i>Closes ${esc(date(v.deadline + "T12:00:00"))}</span>` : ""}
      </div>
      <div class="chips"><span class="chip">${esc(v.category)}</span>${v.positions > 1 ? `<span class="chip">${v.positions} positions</span>` : ""}</div>
    </div>`;
  }

  async function loadList() {
    const box = $("#list");
    box.innerHTML = `<div class="empty"><i class="fas fa-spinner fa-spin"></i></div>`;
    const qs = new URLSearchParams({ q: $("#f-q").value.trim(), county: $("#f-county").value, category: $("#f-category").value, type: $("#f-type").value });
    const d = await api("/vacancies?" + qs.toString());
    if (!d.ok) { box.innerHTML = `<div class="empty">${esc(d.message || "Could not load vacancies.")}</div>`; return; }
    if (!d.vacancies.length) { box.innerHTML = `<div class="empty">No vacancies match your search yet. Try fewer filters, or post a vacancy for free.</div>`; return; }
    box.innerHTML = `<div class="hint" style="margin:0 0 10px">${d.total} vacanc${d.total === 1 ? "y" : "ies"}</div>` + d.vacancies.map(vacancyCard).join("");
    box.querySelectorAll(".card").forEach((c) => c.addEventListener("click", () => openVacancy(c.dataset.id)));
  }
  $("#f-go").addEventListener("click", loadList);
  $("#f-q").addEventListener("keydown", (e) => { if (e.key === "Enter") loadList(); });
  ["#f-county", "#f-category", "#f-type"].forEach((s) => $(s).addEventListener("change", loadList));

  /* ── Sheets (pop-up panels) ───────────────────────────────────────── */

  function sheet(html) {
    document.querySelectorAll(".dim,.sheet").forEach((e) => e.remove());
    const dim = document.createElement("div"); dim.className = "dim";
    const sh = document.createElement("div"); sh.className = "sheet"; sh.setAttribute("role", "dialog");
    sh.innerHTML = `<button class="btn ghost x" aria-label="Close" style="right:12px;top:12px"><i class="fas fa-times"></i></button>${html}`;
    document.body.append(dim, sh);
    const close = () => { dim.remove(); sh.remove(); };
    dim.onclick = close; sh.querySelector(".x").onclick = close;
    return { el: sh, close };
  }

  async function openVacancy(id) {
    const s = sheet(`<div class="empty"><i class="fas fa-spinner fa-spin"></i></div>`);
    const d = await api("/vacancies/" + encodeURIComponent(id));
    if (!d.ok) { s.el.innerHTML = `<div class="empty">${esc(d.message || "Could not load this vacancy.")}</div>`; return; }
    const v = d.vacancy;
    const isOwner = signedIn() && me.uid && v.posterId === me.uid;
    s.el.innerHTML = `<button class="btn ghost x" aria-label="Close" style="right:12px;top:12px"><i class="fas fa-times"></i></button>
      <h2>${esc(v.title)}</h2>
      <div style="color:var(--muted)">${esc(v.companyName)}</div>
      <dl class="kv">
        <dt>Location</dt><dd>${esc([v.subcounty, v.county].filter(Boolean).join(", "))}</dd>
        <dt>Type</dt><dd>${esc(TYPE[v.employmentType] || v.employmentType)}</dd>
        <dt>Category</dt><dd>${esc(v.category)}</dd>
        <dt>Positions</dt><dd>${v.positions}</dd>
        ${v.salaryMin != null || v.salaryMax != null ? `<dt>Salary</dt><dd>${esc(v.salaryMin != null && v.salaryMax != null ? kes(v.salaryMin) + " – " + kes(v.salaryMax) : kes(v.salaryMin ?? v.salaryMax))}</dd>` : ""}
        ${v.deadline ? `<dt>Deadline</dt><dd>${esc(date(v.deadline + "T12:00:00"))}</dd>` : ""}
        ${v.websiteUrl ? `<dt>Website</dt><dd><a href="${esc(v.websiteUrl)}" target="_blank" rel="noopener nofollow">${esc(v.websiteUrl)}</a></dd>` : ""}
      </dl>
      <h3 style="margin:0;font-size:1rem">The job</h3>
      <div class="desc">${esc(v.description)}</div>
      ${v.requirements ? `<h3 style="margin:14px 0 0;font-size:1rem">Requirements</h3><div class="desc">${esc(v.requirements)}</div>` : ""}
      <div class="acts" id="v-acts"></div>
      <div id="v-report" class="hidden" style="margin-top:12px">
        <label for="rep-reason">Why are you reporting this vacancy?</label>
        <textarea id="rep-reason" maxlength="500" placeholder="For example: asks for money to apply, or the company is not real."></textarea>
        <button class="btn danger" id="rep-send" style="margin-top:8px"><i class="fas fa-flag"></i> Send report</button>
      </div>
      <div class="err" id="v-err"></div>`;
    s.el.querySelector(".x").onclick = s.close;
    const acts = s.el.querySelector("#v-acts");
    if (isOwner) {
      acts.innerHTML = `<span class="hint">This is your vacancy.</span>`;
      return;
    }
    if (!signedIn()) { acts.innerHTML = `<a class="btn pri" href="/"><i class="fas fa-sign-in-alt"></i> Sign in to apply</a>`; }
    else {
      acts.innerHTML = `<button class="btn pri" id="v-apply"><i class="fas fa-paper-plane"></i> Apply</button>
        <button class="btn ghost" id="v-report-btn"><i class="fas fa-flag"></i> Report</button>`;
      acts.querySelector("#v-apply").onclick = () => { s.close(); applySheet(v); };
      acts.querySelector("#v-report-btn").onclick = () => s.el.querySelector("#v-report").classList.toggle("hidden");
      s.el.querySelector("#rep-send").onclick = async () => {
        const reason = s.el.querySelector("#rep-reason").value.trim();
        const r = await api(`/vacancies/${encodeURIComponent(v.id)}/report`, { method: "POST", body: { reason } });
        s.el.querySelector("#v-err").textContent = r.ok ? "" : (r.message || "Could not send the report.");
        if (r.ok) { toast(r.message); s.el.querySelector("#v-report").classList.add("hidden"); }
      };
    }
  }

  /* ── Applying ──────────────────────────────────────────────────────── */

  function applySheet(v) {
    if (!signedIn()) return needSignIn($("#list"), "apply");
    const s = sheet(`<h2>Apply for ${esc(v.title)}</h2>
      <div style="color:var(--muted)">${esc(v.companyName)}</div>
      <p class="hint" style="margin-top:8px">You apply once, through ServiceHub. Our HR team reviews every application by hand and recommends the best candidates to the employer.</p>
      <label for="a-name">Full name</label><input id="a-name" maxlength="80" value="${esc(me.name)}">
      <div class="row">
        <div><label for="a-phone">Phone</label><input id="a-phone" inputmode="tel" placeholder="07xx xxx xxx"></div>
        <div><label for="a-email">Email (optional)</label><input id="a-email" type="email" value="${esc(me.email)}"></div>
      </div>
      <label for="a-cover">Cover note (optional)</label>
      <textarea id="a-cover" maxlength="1500" placeholder="Why you are a good fit for this job."></textarea>
      <label for="a-cv">Your CV (PDF or Word, up to 600 KB)</label>
      <input id="a-cv" type="file" accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document">
      <label class="check"><input type="checkbox" id="a-consent"> I agree that ServiceHub HR may share my name, phone, email, cover note and CV with <b>&nbsp;${esc(v.companyName)}</b> if they recommend me for this job.</label>
      <div class="err" id="a-err"></div>
      <button class="btn pri block" id="a-send"><i class="fas fa-paper-plane"></i> Send application</button>`);
    s.el.querySelector(".x").onclick = s.close;
    const err = (m) => { s.el.querySelector("#a-err").textContent = m; };
    s.el.querySelector("#a-send").onclick = async () => {
      err("");
      const file = s.el.querySelector("#a-cv").files[0];
      if (!file) return err("Attach your CV (PDF or Word, up to 600 KB).");
      if (file.size > CV_MAX) return err("Your CV is larger than 600 KB. Please send a smaller file.");
      const cv = await readFileBase64(file).catch(() => null);
      if (!cv) return err("Your CV could not be read. Please attach it again.");
      const btn = s.el.querySelector("#a-send"); btn.disabled = true;
      const r = await api(`/vacancies/${encodeURIComponent(v.id)}/apply`, { method: "POST", body: {
        applicantName: s.el.querySelector("#a-name").value.trim(),
        applicantPhone: s.el.querySelector("#a-phone").value.trim(),
        applicantEmail: s.el.querySelector("#a-email").value.trim(),
        coverNote: s.el.querySelector("#a-cover").value.trim(),
        consent: s.el.querySelector("#a-consent").checked,
        cv: { name: file.name, type: file.type, data: cv },
      } });
      btn.disabled = false;
      if (!r.ok) return err(r.message || "Could not send your application.");
      s.close(); toast(r.message); go("applications");
    };
  }

  function readFileBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
      fr.onerror = reject;
      fr.readAsDataURL(file);
    });
  }

  /* ── Posting and editing ──────────────────────────────────────────── */

  const FIELDS = { "#p-title": "title", "#p-category": "category", "#p-county": "county", "#p-subcounty": "subcounty", "#p-type": "employmentType", "#p-positions": "positions", "#p-smin": "salaryMin", "#p-smax": "salaryMax", "#p-deadline": "deadline", "#p-desc": "description", "#p-req": "requirements", "#p-company": "companyName", "#p-reg": "registrationNo", "#p-phone": "contactPhone", "#p-email": "contactEmail", "#p-web": "websiteUrl" };

  function resetForm() {
    editing = null;
    $("#p-id").value = "";
    Object.keys(FIELDS).forEach((sel) => { $(sel).value = sel === "#p-positions" ? "1" : sel === "#p-type" ? "full-time" : ""; });
    $("#post-cancel").classList.add("hidden");
    $("#post-btn").innerHTML = `<i class="fas fa-paper-plane"></i> Send for checking`;
    $("#post-err").textContent = "";
    $("#post-notice").classList.add("hidden");
  }

  function fillForm(v) {
    editing = v;
    Object.entries(FIELDS).forEach(([sel, key]) => { $(sel).value = v[key] == null ? "" : v[key]; });
    $("#p-id").value = v.id;
    $("#post-cancel").classList.remove("hidden");
    $("#post-btn").innerHTML = `<i class="fas fa-save"></i> Save and send for checking`;
    $("#post-err").textContent = "";
  }

  $("#post-cancel").onclick = () => { resetForm(); go("mine"); };

  $("#post-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!signedIn()) return;
    const body = {};
    Object.entries(FIELDS).forEach(([sel, key]) => { body[key] = $(sel).value.trim(); });
    const btn = $("#post-btn"); btn.disabled = true;
    const id = $("#p-id").value;
    const r = id
      ? await api(`/vacancies/${encodeURIComponent(id)}`, { method: "PUT", body })
      : await api("/vacancies", { method: "POST", body });
    btn.disabled = false;
    if (!r.ok) { $("#post-err").textContent = r.message || "Could not save the vacancy."; return; }
    $("#post-err").textContent = "";
    resetForm();
    const n = $("#post-notice");
    n.textContent = r.message; n.classList.remove("hidden");
    go("mine");
  });

  /* ── My vacancies (employer) ──────────────────────────────────────── */

  async function loadMine() {
    const box = $("#mine-list");
    if (!signedIn()) return needSignIn(box, "see your vacancies");
    box.innerHTML = `<div class="empty"><i class="fas fa-spinner fa-spin"></i></div>`;
    const d = await api("/vacancies/mine");
    if (!d.ok) { box.innerHTML = `<div class="empty">${esc(d.message || "Could not load your vacancies.")}</div>`; return; }
    if (!d.vacancies.length) { box.innerHTML = `<div class="empty">You have not posted a vacancy yet.<br><br><button class="btn pri" id="go-post"><i class="fas fa-bullhorn"></i> Post a vacancy (free)</button></div>`; box.querySelector("#go-post").onclick = () => go("post"); return; }
    box.innerHTML = d.vacancies.map((v) => {
      const [label, cls] = VACANCY_LABEL[v.status] || [v.status, ""];
      const canEdit = ["pending-review", "open", "rejected"].includes(v.status);
      const canClose = canEdit;
      return `<div class="card">
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap"><h3>${esc(v.title)}</h3><span class="chip ${cls}">${esc(label)}</span></div>
        <div class="meta"><span><i class="fas fa-map-marker-alt"></i>${esc(v.county)}</span><span>Posted ${esc(date(v.createdAt))}</span><span><i class="fas fa-user-check"></i>${v.applicationsCount} applied</span><span><i class="fas fa-paper-plane"></i>${v.forwardedCount} forwarded</span></div>
        ${v.status === "rejected" && v.rejectReason ? `<div class="notice warn" style="margin-top:10px"><b>Why it was not approved:</b> ${esc(v.rejectReason)}</div>` : ""}
        ${v.status === "pending-review" ? `<p class="hint">ServiceHub is checking this vacancy. It goes live once approved.</p>` : ""}
        <div class="acts">
          ${v.status === "open" || v.status === "closed" ? `<button class="btn pri" data-act="cands" data-id="${esc(v.id)}"><i class="fas fa-users"></i> Candidates</button>` : ""}
          ${canEdit ? `<button class="btn ghost" data-act="edit" data-id="${esc(v.id)}"><i class="fas fa-pen"></i> Edit</button>` : ""}
          ${canClose ? `<button class="btn ghost" data-act="close" data-id="${esc(v.id)}"><i class="fas fa-ban"></i> Close</button>` : ""}
        </div>
      </div>`;
    }).join("");
    box.querySelectorAll("button[data-act]").forEach((b) => b.addEventListener("click", () => mineAction(b.dataset.act, b.dataset.id, d.vacancies)));
  }

  async function mineAction(act, id, list) {
    if (act === "cands") return openCandidates(id);
    if (act === "edit") {
      const v = list.find((x) => x.id === id);
      if (!v) return;
      fillForm(v); go("post", true);
      return;
    }
    if (act === "close") {
      if (!confirm("Close this vacancy? No new applications will be taken.")) return;
      const r = await api(`/vacancies/${encodeURIComponent(id)}/close`, { method: "POST" });
      toast(r.ok ? r.message : (r.message || "Could not close the vacancy."));
      loadMine();
    }
  }

  async function openCandidates(id) {
    const s = sheet(`<div class="empty"><i class="fas fa-spinner fa-spin"></i></div>`);
    const d = await api(`/vacancies/${encodeURIComponent(id)}/candidates`);
    if (!d.ok) { s.el.innerHTML = `<div class="empty">${esc(d.message || "Could not load candidates.")}</div>`; return; }
    const render = () => {
      s.el.innerHTML = `<button class="btn ghost x" aria-label="Close" style="right:12px;top:12px"><i class="fas fa-times"></i></button>
        <h2>Candidates for ${esc(d.vacancy.title)}</h2>
        <p class="hint">Only candidates that ServiceHub has checked and forwarded to you appear here.</p>
        ${d.candidates.length ? d.candidates.map((c) => `<div class="card">
            <h3>${esc(c.applicantName)}</h3>
            <div class="meta"><span><i class="fas fa-phone"></i>${esc(c.applicantPhone)}</span>${c.applicantEmail ? `<span><i class="fas fa-envelope"></i>${esc(c.applicantEmail)}</span>` : ""}<span>Forwarded ${esc(date(c.forwardedAt))}</span></div>
            <div class="chips"><span class="chip ${STAGE_CLASS[c.stage] || ""}">${esc(STAGE_LABEL[c.stage] || c.stage)}</span></div>
            ${c.coverNote ? `<div class="desc">${esc(c.coverNote)}</div>` : ""}
            ${c.cvName ? `<div class="acts"><button class="btn ghost" data-cv="${esc(c.id)}" data-name="${esc(c.cvName)}"><i class="fas fa-file-download"></i> Open CV</button></div>` : ""}
            ${d.vacancy.status === "open" ? `<div style="margin-top:12px">
              <label for="r-${esc(c.id)}">Your response</label>
              <div class="row"><select id="r-${esc(c.id)}"><option value="interview">Invite for interview</option><option value="hired">Hired</option><option value="not-selected">Not selected</option></select>
              <input id="n-${esc(c.id)}" maxlength="500" placeholder="Note to the candidate (optional)"></div>
              <button class="btn pri" style="margin-top:8px" data-save="${esc(c.id)}"><i class="fas fa-check"></i> Save response</button></div>` : ""}
          </div>`).join("") : `<div class="empty">No candidates yet. ServiceHub will send you the ones it recommends.</div>`}
        <div class="err" id="c-err"></div>`;
      s.el.querySelector(".x").onclick = s.close;
      s.el.querySelectorAll("[data-cv]").forEach((b) => b.onclick = () => downloadCv(id, b.dataset.cv, b.dataset.name));
      s.el.querySelectorAll("[data-save]").forEach((b) => b.onclick = async () => {
        const cid = b.dataset.save;
        const r = await api(`/vacancies/${encodeURIComponent(id)}/candidates/${encodeURIComponent(cid)}/respond`, { method: "POST", body: {
          decision: s.el.querySelector("#r-" + cid).value, note: s.el.querySelector("#n-" + cid).value.trim() } });
        if (!r.ok) { s.el.querySelector("#c-err").textContent = r.message || "Could not save."; return; }
        toast(r.message);
        const fresh = await api(`/vacancies/${encodeURIComponent(id)}/candidates`);
        if (fresh.ok) { d.candidates = fresh.candidates; render(); }
      });
    };
    render();
  }

  async function downloadCv(vacancyId, appId, name) {
    try {
      const r = await fetch(`/api/vacancies/${encodeURIComponent(vacancyId)}/candidates/${encodeURIComponent(appId)}/cv`, { headers: { Authorization: "Bearer " + token } });
      if (!r.ok) { const d = await r.json().catch(() => ({})); return toast(d.message || "This CV is not available."); }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = name || "cv"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) { toast("Could not open the CV. Check your connection."); }
  }

  /* ── My applications (candidate) ─────────────────────────────────── */

  async function loadApplications() {
    const box = $("#apps-list");
    if (!signedIn()) return needSignIn(box, "see your applications");
    box.innerHTML = `<div class="empty"><i class="fas fa-spinner fa-spin"></i></div>`;
    const d = await api("/vacancies/applications/mine");
    if (!d.ok) { box.innerHTML = `<div class="empty">${esc(d.message || "Could not load your applications.")}</div>`; return; }
    if (!d.applications.length) { box.innerHTML = `<div class="empty">You have not applied for any vacancy yet.<br><br><button class="btn pri" id="go-browse"><i class="fas fa-search"></i> Browse vacancies</button></div>`; box.querySelector("#go-browse").onclick = () => go("browse"); return; }
    box.innerHTML = d.applications.map((a) => `<div class="card">
        <h3>${esc(a.vacancyTitle)}</h3>
        <div>${esc(a.companyName)}</div>
        <div class="meta"><span>Applied ${esc(date(a.appliedAt))}</span>${a.updatedAt ? `<span>Updated ${esc(date(a.updatedAt))}</span>` : ""}</div>
        <div class="chips"><span class="chip ${STAGE_CLASS[a.stage] || ""}">${esc(a.status)}</span></div>
        ${a.employerNote ? `<div class="notice" style="margin-top:10px"><b>Message from the employer:</b> ${esc(a.employerNote)}</div>` : ""}
        ${a.stage !== "hired" && a.stage !== "withdrawn" ? `<div class="acts"><button class="btn ghost" data-wd="${esc(a.id)}"><i class="fas fa-undo"></i> Withdraw application</button></div>` : ""}
      </div>`).join("");
    box.querySelectorAll("[data-wd]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm("Withdraw this application?")) return;
      const r = await api(`/vacancies/applications/${encodeURIComponent(b.dataset.wd)}/withdraw`, { method: "POST" });
      toast(r.message || (r.ok ? "Withdrawn." : "Could not withdraw."));
      loadApplications();
    }));
  }

  /* ── Start ─────────────────────────────────────────────────────────── */

  updateAuth();
  go("browse");
})();
