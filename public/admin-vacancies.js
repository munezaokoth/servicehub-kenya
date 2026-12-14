// public/admin-vacancies.js
// ServiceHub Kenya - HR tab for vacancies in the admin portal.
// HR checks each new vacancy before it goes live, then reviews every application by hand and
// forwards only the candidates it recommends to the employer. Loaded by public/admin.html, which
// exposes its helpers as window.adminKit.
(function () {
  "use strict";
  const kit = window.adminKit;
  if (!kit) { console.error("admin-vacancies: admin helpers not found"); return; }

  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => kit.esc(s);
  const kes = (n) => kit.kes(n);
  const when = (d) => kit.when(d);
  const api = (path, opts) => kit.api(path, opts);
  const drawer = (html) => kit.drawer(html);
  const toast = (t) => kit.toast(t);
  const main = () => kit.main();

  let vsub = "queue", vqf = "queue", vvf = "pending-review";
  const STAGE_HR = { applied: ["New", ""], "under-review": ["Under review", "a"], recommended: ["Recommended", "g"], "not-recommended": ["Not recommended", "r"], forwarded: ["Forwarded", "b"], interview: ["Interview", "b"], hired: ["Hired", "g"], "not-selected": ["Not selected", "r"], withdrawn: ["Withdrawn", ""] };
  const chipStage = (s) => { const v = STAGE_HR[s] || [s || "—", ""]; return `<span class="chip ${v[1]}">${esc(v[0])}</span>`; };
  const VAC_HR = { "pending-review": ["Waiting for checking", "a"], open: ["Live", "g"], closed: ["Closed", ""], rejected: ["Not approved", "r"] };
  const chipVac = (s) => { const v = VAC_HR[s] || [s, ""]; return `<span class="chip ${v[1]}">${esc(v[0])}</span>`; };
  const loadingHtml = () => `<div class="empty"><i class="fas fa-spinner fa-spin"></i></div>`;

  async function downloadAdminCv(appId, name) {
    try {
      const r = await fetch(`/api/admin/vacancy-applications/${encodeURIComponent(appId)}/cv`, { headers: { Authorization: "Bearer " + kit.token() } });
      if (!r.ok) { const d = await r.json().catch(() => ({})); return toast(d.message || "This CV is not available."); }
      const blob = await r.blob(); const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = name || "cv"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) { toast("Could not open the CV."); }
  }

  async function vacancies() {
    main().innerHTML = loadingHtml();
    const sum = await api("/admin/vacancies/summary").catch(() => null);
    const ok = sum && sum.success;
    if (ok) { const n = sum.pendingVacancies + sum.applicationsToReview; const b = $("#vac-badge"); if (b) { b.textContent = n; b.classList.toggle("hidden", !n); } }
    const options = vsub === "queue"
      ? [["queue", "Still to review"], ["recommended", "Recommended"], ["not-recommended", "Not recommended"], ["forwarded", "Forwarded to employers"], ["all", "All applications"]]
      : [["pending-review", "Waiting for checking"], ["open", "Live"], ["rejected", "Not approved"], ["closed", "Closed"], ["all", "All"]];
    const current = vsub === "queue" ? vqf : vvf;
    main().innerHTML = `
      <div class="toolbar">
        <select id="vsub"><option value="queue"${vsub === "queue" ? " selected" : ""}>Applications${ok ? ` (${sum.applicationsToReview} to review)` : ""}</option><option value="vacs"${vsub === "vacs" ? " selected" : ""}>Vacancies${ok ? ` (${sum.pendingVacancies} to check)` : ""}</option></select>
        <select id="vf">${options.map(([k, l]) => `<option value="${k}"${current === k ? " selected" : ""}>${l}</option>`).join("")}</select>
      </div>
      <div class="list" id="vlist">${loadingHtml()}</div>`;
    $("#vsub").onchange = (e) => { vsub = e.target.value === "queue" ? "queue" : "vacs"; vacancies(); };
    $("#vf").onchange = (e) => { if (vsub === "queue") vqf = e.target.value; else vvf = e.target.value; vacancies(); };
    if (vsub === "queue") return vacQueue();
    return vacList();
  }

  async function vacQueue() {
    const list = $("#vlist");
    const d = await api(`/admin/vacancy-applications?stage=${encodeURIComponent(vqf)}`).catch(() => null);
    if (!d || !d.success) { list.innerHTML = `<div class="empty">${esc((d && d.message) || "Could not load")}</div>`; return; }
    list.innerHTML = d.applications.map((a) => `
      <div class="item" data-id="${esc(a.id)}"><div class="av" style="border-radius:12px;background:linear-gradient(135deg,#1d4ed8,#7c3aed)"><i class="fas fa-user-tie"></i></div><div class="t"><b>${esc(a.applicantName)}</b>
        <div class="meta"><span><i class="fas fa-briefcase"></i> ${esc(a.vacancyTitle)}</span><span><i class="fas fa-building"></i> ${esc(a.companyName)}</span><span><i class="fas fa-phone"></i> ${esc(a.applicantPhone)}</span><span>${a.cvName ? '<i class="fas fa-file-alt"></i> CV attached' : '<i class="fas fa-exclamation-triangle"></i> No CV'}</span><span>${when(a.appliedAt)}</span></div>
        <div>${chipStage(a.stage)}</div></div></div>`).join("") || `<div class="empty">Nothing here</div>`;
    list.querySelectorAll(".item").forEach((el) => el.onclick = () => openApplication(el.dataset.id));
  }

  async function vacList() {
    const list = $("#vlist");
    const d = await api(`/admin/vacancies?status=${encodeURIComponent(vvf)}`).catch(() => null);
    if (!d || !d.success) { list.innerHTML = `<div class="empty">${esc((d && d.message) || "Could not load")}</div>`; return; }
    list.innerHTML = d.vacancies.map((v) => `
      <div class="item" data-id="${esc(v.id)}"><div class="av" style="border-radius:12px;background:linear-gradient(135deg,#f59e0b,#ef4444)"><i class="fas fa-bullhorn"></i></div><div class="t"><b>${esc(v.title)}</b>
        <div class="meta"><span><i class="fas fa-building"></i> ${esc(v.companyName)}</span><span>${esc(v.county)}</span><span>Reg. ${esc(v.registrationNo)}</span><span>${v.applicationsCount} applied</span><span>${v.forwardedCount} forwarded</span>${v.reportsCount ? `<span style="color:#b91c1c"><i class="fas fa-flag"></i> ${v.reportsCount} report${v.reportsCount === 1 ? "" : "s"}</span>` : ""}<span>${when(v.createdAt)}</span></div>
        <div>${chipVac(v.status)}</div></div></div>`).join("") || `<div class="empty">Nothing here</div>`;
    list.querySelectorAll(".item").forEach((el) => el.onclick = () => openVacancyHR(el.dataset.id));
  }

  async function openVacancyHR(id) {
    const dr = drawer(loadingHtml());
    const d = await api("/admin/vacancies/" + encodeURIComponent(id)).catch(() => null);
    if (!d || !d.success) { dr.body.innerHTML = `<div class="empty">${esc((d && d.message) || "Could not load")}</div>`; return; }
    const v = d.vacancy;
    const acts = [];
    if (v.status === "pending-review") {
      acts.push(`<button class="btn ok" data-act="approve"><i class="fas fa-check"></i> Approve and publish</button>`);
      acts.push(`<button class="btn danger" data-act="reject"><i class="fas fa-times"></i> Not approved</button>`);
    }
    if (["pending-review", "open", "rejected"].includes(v.status)) acts.push(`<button class="btn ghost" data-act="close"><i class="fas fa-ban"></i> Close vacancy</button>`);
    dr.body.innerHTML = `
      <h3>${esc(v.title)}</h3><div>${chipVac(v.status)}<span class="chip">${esc(v.category)}</span><span class="chip">${esc(v.employmentType)}</span></div>
      <dl class="kv">
        <dt>Company</dt><dd>${esc(v.companyName)}</dd>
        <dt>Registration / KRA PIN</dt><dd><b>${esc(v.registrationNo)}</b> <span style="color:#64748b">Check this before approving</span></dd>
        <dt>Contact</dt><dd>${esc(v.contactPhone)}${v.contactEmail ? " · " + esc(v.contactEmail) : ""}</dd>
        <dt>Posted by</dt><dd>${esc(v.posterName || "—")}${v.posterEmail ? " · " + esc(v.posterEmail) : ""}</dd>
        <dt>Location</dt><dd>${esc([v.subcounty, v.county].filter(Boolean).join(", ") || "—")}</dd>
        <dt>Salary</dt><dd>${v.salaryMin != null || v.salaryMax != null ? `${kes(v.salaryMin)} – ${kes(v.salaryMax)}` : "Not stated"}</dd>
        <dt>Positions</dt><dd>${v.positions}</dd>
        <dt>Deadline</dt><dd>${esc(v.deadline || "None")}</dd>
        <dt>Website</dt><dd>${v.websiteUrl ? `<a href="${esc(v.websiteUrl)}" target="_blank" rel="noopener">${esc(v.websiteUrl)}</a>` : "—"}</dd>
        <dt>Posted</dt><dd>${when(v.createdAt)}</dd>
        ${v.rejectReason ? `<dt>Reason given</dt><dd>${esc(v.rejectReason)}</dd>` : ""}
        ${v.closeReason ? `<dt>Closed because</dt><dd>${esc(v.closeReason)}</dd>` : ""}
      </dl>
      <div class="msg">${esc(v.description)}${v.requirements ? "\n\nRequirements:\n" + esc(v.requirements) : ""}</div>
      ${d.reports.length ? `<h3 style="margin-top:16px">Reports (${d.reports.length})</h3>${d.reports.map((r) => `<div class="msg">${esc(r.reason)} <span style="color:#64748b">· ${when(r.createdAt)}</span></div>`).join("")}` : ""}
      <h3 style="margin-top:16px">Applications</h3>
      <div>${Object.entries(d.stageCounts).map(([k, n]) => `${chipStage(k)} ${n}`).join(" ") || '<span style="color:#64748b">None yet</span>'}</div>
      <div class="acts">${acts.join("")}</div>`;
    const send = async (decision, reason) => {
      const r = await api(`/admin/vacancies/${encodeURIComponent(id)}/verify`, { method: "POST", body: JSON.stringify({ decision, reason }) }).catch(() => null);
      toast((r && r.message) || "Could not save");
      if (r && r.success) { dr.close(); vacancies(); }
    };
    dr.body.querySelectorAll("[data-act]").forEach((b) => b.onclick = async () => {
      const act = b.dataset.act;
      if (act === "approve") { if (confirm(`Approve "${v.title}" and publish it now?`)) send("approve", ""); return; }
      if (act === "reject") { const reason = prompt("Reason the employer will see (required):"); if (reason) send("reject", reason); return; }
      if (act === "close") {
        const reason = prompt("Reason for closing (the employer will see it):");
        if (!reason) return;
        const r = await api(`/admin/vacancies/${encodeURIComponent(id)}/close`, { method: "POST", body: JSON.stringify({ reason }) }).catch(() => null);
        toast((r && r.message) || "Could not close");
        if (r && r.success) { dr.close(); vacancies(); }
      }
    });
  }

  async function openApplication(id) {
    const dr = drawer(loadingHtml());
    const d = await api("/admin/vacancy-applications/" + encodeURIComponent(id)).catch(() => null);
    if (!d || !d.success) { dr.body.innerHTML = `<div class="empty">${esc((d && d.message) || "Could not load")}</div>`; return; }
    const a = d.application, v = d.vacancy || {};
    const canReview = ["applied", "under-review", "recommended", "not-recommended"].includes(a.stage);
    dr.body.innerHTML = `
      <h3>${esc(a.applicantName)}</h3><div>${chipStage(a.stage)}</div>
      <dl class="kv">
        <dt>Applying for</dt><dd><b>${esc(a.vacancyTitle)}</b> · ${esc(a.companyName)} ${v.status ? chipVac(v.status) : ""}</dd>
        <dt>Phone</dt><dd>${esc(a.applicantPhone)}</dd>
        <dt>Email</dt><dd>${esc(a.applicantEmail || "—")}</dd>
        <dt>Applied</dt><dd>${when(a.appliedAt)}</dd>
        <dt>CV</dt><dd>${a.cvName ? `<button class="btn ghost" id="cv-open"><i class="fas fa-file-download"></i> ${esc(a.cvName)}</button>` : '<span style="color:#b91c1c">No CV attached</span>'}</dd>
        ${a.hrReviewedAt ? `<dt>Last HR review</dt><dd>${when(a.hrReviewedAt)}</dd>` : ""}
        ${a.forwardedAt ? `<dt>Forwarded</dt><dd>${when(a.forwardedAt)}</dd>` : ""}
        ${a.employerNote ? `<dt>Employer's note</dt><dd>${esc(a.employerNote)}</dd>` : ""}
      </dl>
      ${a.coverNote ? `<h3>Cover note</h3><div class="msg">${esc(a.coverNote)}</div>` : ""}
      <h3 style="margin-top:14px">HR notes</h3>
      <div style="color:#64748b;font-size:.85rem">Only the HR team sees these notes. The candidate and the employer never do.</div>
      <textarea id="hr-note" maxlength="1000" style="width:100%;min-height:80px;margin-top:8px;padding:10px;border:1.5px solid #e2e8f0;border-radius:10px;font:inherit" placeholder="Notes for the HR team">${esc(a.hrNote)}</textarea>
      <div class="acts">
        ${canReview ? `<button class="btn ghost" data-rv="note"><i class="fas fa-save"></i> Save note</button>
          <button class="btn ghost" data-rv="under-review">Under review</button>
          <button class="btn ok" data-rv="recommend"><i class="fas fa-thumbs-up"></i> Recommend</button>
          <button class="btn danger" data-rv="not-recommend"><i class="fas fa-thumbs-down"></i> Not recommended</button>` : ""}
        ${a.stage === "recommended" ? `<button class="btn pri" id="fwd"><i class="fas fa-paper-plane"></i> Forward to the employer</button>` : ""}
      </div>
      ${a.stage === "recommended" ? `<p style="color:#64748b;font-size:.85rem">Forwarding sends the candidate's name, phone, email, cover note and CV to the employer, and nothing else.</p>` : ""}`;
    const cvBtn = dr.body.querySelector("#cv-open");
    if (cvBtn) cvBtn.onclick = () => downloadAdminCv(a.id, a.cvName);
    const note = () => dr.body.querySelector("#hr-note").value.trim();
    dr.body.querySelectorAll("[data-rv]").forEach((b) => b.onclick = async () => {
      const r = await api(`/admin/vacancy-applications/${encodeURIComponent(a.id)}/review`, { method: "POST", body: JSON.stringify({ decision: b.dataset.rv, note: note() }) }).catch(() => null);
      toast((r && r.message) || "Could not save");
      if (r && r.success && b.dataset.rv !== "note") { dr.close(); vacancies(); }
    });
    const fwd = dr.body.querySelector("#fwd");
    if (fwd) fwd.onclick = async () => {
      if (!confirm(`Forward ${a.applicantName} to ${a.companyName}?`)) return;
      const r = await api(`/admin/vacancy-applications/${encodeURIComponent(a.id)}/forward`, { method: "POST", body: JSON.stringify({}) }).catch(() => null);
      toast((r && r.message) || "Could not forward");
      if (r && r.success) { dr.close(); vacancies(); }
    };
  }

  // admin.html calls this when the Vacancies tab is opened
  window.adminVacancies = vacancies;
})();
