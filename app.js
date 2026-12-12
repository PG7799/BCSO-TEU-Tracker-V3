window.addEventListener("error", (event) => {
  console.error("TEU global error:", event.error || event.message);
  const el = document.getElementById("formMessage");
  if (el && el.textContent === "") {
    el.textContent = `JavaScript error: ${event.message || "Unknown error"}`;
    el.className = "form-message error";
  }
});

window.addEventListener("unhandledrejection", (event) => {
  console.error("TEU unhandled rejection:", event.reason);
  const el = document.getElementById("formMessage");
  if (el && el.textContent === "") {
    el.textContent = `Request error: ${event.reason?.message || event.reason || "Unknown error"}`;
    el.className = "form-message error";
  }
});

const CATEGORIES = [
  {key:"arrest", label:"Arrests", icon:"⚖️"},
  {key:"pit", label:"PITs", icon:"🚓"},
  {key:"pursuit", label:"Pursuits", icon:"🚨"},
  {key:"citation", label:"Citations", icon:"📝"},
  {key:"crash", label:"Crash Investigations", icon:"💥"},
  {key:"grappler", label:"Grappler Deployments", icon:"🪝"},
  {key:"felony_stop", label:"Felony Stops", icon:"🛑"},
  {key:"assist", label:"Agency Assists", icon:"🤝"},
  {key:"dui", label:"DUI / DWI", icon:"🍺"},
  {key:"other", label:"Other", icon:"📌"}
];

const SUPABASE_CONFIGURED =
  typeof window.SUPABASE_URL === "string" &&
  typeof window.SUPABASE_ANON_KEY === "string" &&
  window.SUPABASE_URL.startsWith("https://") &&
  !window.SUPABASE_URL.includes("YOUR_") &&
  window.SUPABASE_ANON_KEY.length > 20 &&
  !window.SUPABASE_ANON_KEY.includes("YOUR_");

const sb = SUPABASE_CONFIGURED && window.supabase
  ? window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY)
  : null;

const $ = id => document.getElementById(id);
const categoryMap = Object.fromEntries(CATEGORIES.map(c => [c.key, c]));
let currentMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
let events = [];
let roster = [];
let currentSession = null;
let currentUserIsAdmin = false;
let approvalSchemaReady = true;

function normalizeTEUUsername(value = "") {
  return String(value).trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
}
function internalTEUEmail(username) {
  return `${normalizeTEUUsername(username)}@teu.internal`;
}

function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-01`;
}

function escapeHtml(value="") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"
  }[char]));
}

function setStatus(online, text) {
  $("connectionStatus").textContent = text;
  $("connectionStatus").className = `status ${online ? "online" : "offline"}`;
}

function showMessage(id, text, type="") {
  $(id).textContent = text;
  $(id).className = `form-message ${type}`;
}

function setup() {
  $("monthTitle").textContent =
    currentMonth.toLocaleDateString(undefined, {month:"long", year:"numeric"});

  $("activityDate").value = new Date().toISOString().slice(0,10);
  $("category").innerHTML = CATEGORIES
    .map(c => `<option value="${c.key}">${c.label}</option>`)
    .join("");

  $("activityForm").addEventListener("submit", addActivity);
  $("refreshBtn").addEventListener("click", load);
  $("adminBtn").addEventListener("click", openAdmin);
  $("memberLoginBtn").addEventListener("click", openMemberLogin);
  $("closeMemberLogin").addEventListener("click", closeMemberLogin);
  $("memberLoginForm").addEventListener("submit", memberLogin);
  $("closeAdmin").addEventListener("click", closeAdmin);
  $("loginForm").addEventListener("submit", login);
  $("logoutBtn").addEventListener("click", logout);
  $("resetMonthBtn").addEventListener("click", resetMonth);
  $("rosterForm").addEventListener("submit", addRosterMember);
  $("activityTable").addEventListener("click", event => {
    const row = event.target.closest("tr[data-event-id]");
    if (row) openReportDetails(row.dataset.eventId);
  });
  $("activityTable").addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = event.target.closest("tr[data-event-id]");
    if (!row) return;
    event.preventDefault();
    openReportDetails(row.dataset.eventId);
  });
  $("closeReportModal").addEventListener("click", closeReportDetails);
  $("approveReportBtn").addEventListener("click", approveCurrentReport);
  $("denyReportBtn").addEventListener("click", denyCurrentReport);

  renderStats();
  renderSummary();
  renderTable();
  renderRoster();

  if (!SUPABASE_CONFIGURED) {
    setStatus(false, "Configuration error");
    showMessage("formMessage", "Supabase configuration is missing or invalid.", "error");
    return;
  }

  if (!window.supabase) {
    setStatus(false, "Supabase SDK failed");
    showMessage(
      "formMessage",
      "The Supabase JavaScript library did not load. Disable browser blocking/VPN extensions or use the included CDN fallback.",
      "error"
    );
    return;
  }

  setStatus(false, "Connecting…");

  Promise.race([
    load(),
    new Promise(resolve => setTimeout(() => resolve("__TIMEOUT__"), 10000))
  ])
  .then(result => {
    if (result === "__TIMEOUT__" &&
        $("connectionStatus").textContent === "Connecting…") {
      setStatus(false, "Connection timeout");
      showMessage(
        "formMessage",
        "Supabase did not respond within 10 seconds. Open F12 → Console for the exact error.",
        "error"
      );
    }
  })
  .catch(error => {
    console.error("TEU initial load failed:", error);
    setStatus(false, "Connection error");
    showMessage(
      "formMessage",
      `Database connection error: ${error?.message || error}`,
      "error"
    );
  });

  sb.auth.getSession().then(({data}) => updateAdminUI(data.session));

  sb.auth.onAuthStateChange((_event, session) => {
    updateAdminUI(session);
  });

  sb.channel("teu-live")
    .on(
      "postgres_changes",
      {event:"*", schema:"public", table:"teu_events"},
      () => load()
    )
    .subscribe(status => {
      if (status === "SUBSCRIBED") setStatus(true, "Live");
    });
}

async function load() {
  if (!sb) {
    throw new Error("Supabase client was not initialized.");
  }

  try {
    const fetchAllMonthlyEvents = async (includeApprovalFields) => {
      const pageSize = 1000;
      const allRows = [];
      let offset = 0;
      while (true) {
        let query = sb.from("teu_events").select(
          includeApprovalFields
            ? "id,category,member,activity_date,notes,bodycam_url,created_at,approval_status,approved_at,approved_by,rejected_at,rejected_by"
            : "id,category,member,activity_date,notes,bodycam_url,created_at"
        )
          .eq("month_start", monthKey(currentMonth))
          .order("created_at", {ascending:false})
          .range(offset, offset + pageSize - 1);
        const page = await query;
        if (page.error) return {data:null,error:page.error};
        const rows = page.data || [];
        allRows.push(...rows);
        if (rows.length < pageSize) break;
        offset += pageSize;
      }
      return {data:allRows,error:null};
    };

    let {data, error} = await fetchAllMonthlyEvents(true);

    approvalSchemaReady = true;

    // Keep the dashboard and historical activity visible until the approval
    // migration has been applied. This fallback does not delete or modify data.
    if (error && (
      error.code === "42703" ||
      /approval_status.*does not exist|column .*approval_status.* does not exist/i.test(error.message || "")
    )) {
      const legacyResult = await fetchAllMonthlyEvents(false);

      if (legacyResult.error) {
        setStatus(false, "Database error");
        showMessage("formMessage", legacyResult.error.message, "error");
        throw legacyResult.error;
      }

      approvalSchemaReady = false;
      data = (legacyResult.data || []).map(report => ({
        ...report,
        approval_status: "approved",
        approved_at: report.created_at,
        approved_by: null
      }));
      showMessage(
        "formMessage",
        "Your reports are still in the database. Run the report approval SQL migration to enable pending/approved review.",
        "error"
      );
    } else if (error) {
      setStatus(false, "Database error");
      showMessage("formMessage", error.message, "error");
      throw error;
    }

    events = data || [];

    await loadRoster();

    setStatus(true, "Live");
    renderStats();
    renderSummary();
    renderTable();
    renderRoster();

    return true;
  } catch (error) {
    console.error("TEU load() failed:", error);
    if ($("connectionStatus").textContent === "Connecting…") {
      setStatus(false, "Database error");
    }
    showMessage(
      "formMessage",
      `Database error: ${error?.message || error}`,
      "error"
    );
    throw error;
  }
}

function approvedEvents() {
  return events.filter(event => event.approval_status === "approved");
}

function renderStats() {
  const approved = approvedEvents();
  const priority = [
    "arrest","pit","pursuit","citation",
    "crash","grappler","felony_stop","dui"
  ];

  $("statsGrid").innerHTML = priority.map(key => {
    const category = categoryMap[key];
    const count = approved.filter(e => e.category === key).length;

    return `
      <div class="stat">
        <div class="icon">${category.icon}</div>
        <div class="value">${count}</div>
        <div class="label">${category.label}</div>
      </div>`;
  }).join("");
}

function renderSummary() {
  const counts = {};
  approvedEvents().forEach(event => {
    counts[event.category] = (counts[event.category] || 0) + 1;
  });

  const rows = CATEGORIES
    .filter(category => counts[category.key])
    .map(category => `
      <div class="summary-item">
        <span>${category.label}</span>
        <span>${counts[category.key]}</span>
      </div>`)
    .join("");

  $("summary").innerHTML = rows ||
    `<div class="empty">No activity recorded for this month.</div>`;
}

function renderTable() {
  $("activityTable").innerHTML = events.length
    ? events.map(event => {
      const approved = event.approval_status === "approved";
      const denied = event.approval_status === "rejected";
      const statusLabel = approved ? "APPROVED" : denied ? "DENIED" : "PENDING APPROVAL";
      const preview = String(event.notes || "No report message provided.").replace(/\\s+/g, " ").trim();
      return `
        <tr class="report-row" data-event-id="${escapeHtml(event.id)}" tabindex="0" role="button" aria-label="View report details for ${escapeHtml(event.member || "member")}">
          <td>${new Date(`${event.activity_date}T00:00:00`).toLocaleDateString()}</td>
          <td>${escapeHtml(categoryMap[event.category]?.label || event.category)}</td>
          <td>${escapeHtml(event.member || "—")}</td>
          <td class="report-preview-cell">${escapeHtml(preview || "No report message provided.")}</td>
          <td><span class="approval-pill ${approved ? "approved" : denied ? "denied" : "pending"}">${statusLabel}</span></td>
        </tr>`;
    }).join("")
    : `<tr><td colspan="5" class="empty">No activity recorded yet.</td></tr>`;
}

let activeReportId = null;

function openReportDetails(id) {
  const report = events.find(item => String(item.id) === String(id));
  if (!report) return;
  activeReportId = String(report.id);
  const category = categoryMap[report.category]?.label || report.category;
  const isApproved = report.approval_status === "approved";
  const isDenied = report.approval_status === "rejected";
  $("reportDetailTitle").textContent = category;
  $("reportDetailMeta").textContent = `${report.member || "Unknown member"} • ${new Date(`${report.activity_date}T00:00:00`).toLocaleDateString()}`;
  $("reportDetailMessage").textContent = report.notes || "No report message was provided.";
  const proofLink = String(report.bodycam_url || "").trim();
  const proofContainer = $("reportBodycamProof");
  if (proofLink) {
    let safeProofUrl = null;
    try {
      const parsedProofUrl = new URL(proofLink);
      if (parsedProofUrl.protocol === "https:" || parsedProofUrl.protocol === "http:") {
        safeProofUrl = parsedProofUrl.href;
      }
    } catch (_) {}
    proofContainer.innerHTML = safeProofUrl
      ? `<a class="bodycam-proof-link" href="${escapeHtml(safeProofUrl)}" target="_blank" rel="noopener noreferrer">Open bodycam footage <span aria-hidden="true">↗</span></a>`
      : "The submitted footage link is invalid.";
    proofContainer.classList.remove("hidden");
  } else {
    proofContainer.textContent = "No bodycam footage link was attached.";
    proofContainer.classList.remove("hidden");
  }
  $("reportDetailStatus").textContent = isApproved ? "APPROVED" : isDenied ? "DENIED" : "PENDING APPROVAL";
  $("reportDetailStatus").className = `approval-pill ${isApproved ? "approved" : isDenied ? "denied" : "pending"}`;
  $("reportApprovedAt").textContent = isApproved && report.approved_at
    ? `Approved on ${new Date(report.approved_at).toLocaleString()}`
    : isApproved ? "Approved" : isDenied ? `Denied${report.rejected_at ? ` on ${new Date(report.rejected_at).toLocaleString()}` : ""}. This report is excluded from statistics.` : "This report is waiting for administrator review.";
  const canReview = approvalSchemaReady && currentUserIsAdmin && !isApproved && !isDenied;
  $("approveReportBtn").classList.toggle("hidden", !canReview);
  $("approveReportBtn").disabled = !canReview;
  $("approveReportBtn").textContent = "Approve Report";
  $("denyReportBtn").classList.toggle("hidden", !canReview);
  $("denyReportBtn").disabled = !canReview;
  $("reportModalMessage").textContent = "";
  $("reportModal").classList.remove("hidden");
}

function closeReportDetails() {
  $("reportModal").classList.add("hidden");
  activeReportId = null;
}

async function approveCurrentReport() {
  if (!currentUserIsAdmin || !currentSession || !activeReportId) {
    $("reportModalMessage").textContent = "Administrator access is required.";
    return;
  }
  $("approveReportBtn").disabled = true;
  $("reportModalMessage").textContent = "Approving report…";
  const {data,error} = await sb
    .from("teu_events")
    .update({
      approval_status: "approved",
      approved_by: currentSession.user.id,
      approved_at: new Date().toISOString()
    })
    .eq("id", activeReportId)
    .eq("approval_status", "pending")
    .select("id")
    .maybeSingle();

  if (error) {
    $("approveReportBtn").disabled = false;
    $("reportModalMessage").textContent = `Could not approve report: ${error.message}`;
    return;
  }
  if (!data) {
    $("approveReportBtn").disabled = false;
    $("reportModalMessage").textContent =
      "No report was updated. It may already be approved, or your account may not have database approval permissions.";
    await load();
    return;
  }

  const reportId = activeReportId;
  await load();
  const updated = events.find(item => String(item.id) === reportId);
  if (updated) {
    openReportDetails(updated.id);
    $("reportModalMessage").textContent = "Report approved successfully.";
  }
}

async function denyCurrentReport() {
  if (!currentUserIsAdmin || !currentSession || !activeReportId) {
    $("reportModalMessage").textContent = "Administrator access is required.";
    return;
  }
  if (!window.confirm("Deny this report? It will remain visible for recordkeeping but will not count toward TEU statistics.")) return;

  $("denyReportBtn").disabled = true;
  $("approveReportBtn").disabled = true;
  $("reportModalMessage").textContent = "Denying report…";
  const {data,error} = await sb.from("teu_events").update({
    approval_status: "rejected",
    rejected_by: currentSession.user.id,
    rejected_at: new Date().toISOString()
  }).eq("id", activeReportId).eq("approval_status", "pending").select("id").maybeSingle();

  if (error) {
    $("denyReportBtn").disabled = false;
    $("approveReportBtn").disabled = false;
    $("reportModalMessage").textContent = `Could not deny report: ${error.message}`;
    return;
  }
  if (!data) {
    $("denyReportBtn").disabled = false;
    $("approveReportBtn").disabled = false;
    $("reportModalMessage").textContent = "No report was updated. It may already have been reviewed, or your account may not have database approval permissions.";
    await load();
    return;
  }
  const reportId = activeReportId;
  await load();
  const updated = events.find(item => String(item.id) === reportId);
  if (updated) {
    openReportDetails(updated.id);
    $("reportModalMessage").textContent = "Report denied. It remains saved and is excluded from statistics.";
  }
}

async function addActivity(event) {
  event.preventDefault();

  if (!sb) {
    showMessage("formMessage", "Supabase is not configured.", "error");
    return;
  }

  if (!currentSession) {
    showMessage("formMessage", "Sign in with your TEU member account before submitting activity.", "error");
    return;
  }

  const date = $("activityDate").value;
  if (!date) {
    showMessage("formMessage", "Choose an activity date.", "error");
    return;
  }

  const dateObject = new Date(`${date}T00:00:00`);
  if (monthKey(dateObject) !== monthKey(currentMonth)) {
    showMessage(
      "formMessage",
      "The activity date must be in the current reporting month.",
      "error"
    );
    return;
  }

  const rosterMember = currentUserIsAdmin
    ? roster.find(member =>
        member.active &&
        String(member.callsign).toLowerCase() === String($("member").value).toLowerCase()
      )
    : roster.find(member =>
        member.auth_user_id &&
        String(member.auth_user_id) === String(currentSession.user.id) &&
        member.active
      );

  if (!rosterMember) {
    showMessage(
      "formMessage",
      "Your account is not linked to an active TEU roster member.",
      "error"
    );
    return;
  }

  const reportDescription = $("notes").value.trim();
  if (!reportDescription) {
    showMessage("formMessage", "A report description is required before submitting activity.", "error");
    $("notes").focus();
    return;
  }

  const bodycamUrl = $("bodycamUrl").value.trim();
  let validatedBodycamUrl = null;
  if (bodycamUrl) {
    let parsedBodycamUrl;
    try {
      parsedBodycamUrl = new URL(bodycamUrl);
    } catch (_) {
      showMessage("formMessage", "Enter a valid bodycam footage link, or leave the field blank.", "error");
      return;
    }
    if (!["https:", "http:"].includes(parsedBodycamUrl.protocol)) {
      showMessage("formMessage", "The bodycam link must start with https:// or http://.", "error");
      return;
    }
    validatedBodycamUrl = parsedBodycamUrl.href;
  }

  const payload = {
    category: $("category").value,
    member: rosterMember.callsign,
    activity_date: date,
    month_start: monthKey(dateObject),
    notes: reportDescription,
    bodycam_url: validatedBodycamUrl,
    ...(currentUserIsAdmin ? {
      approval_status: "approved",
      approved_by: currentSession.user.id,
      approved_at: new Date().toISOString()
    } : {})
  };

  const {error} = await sb.from("teu_events").insert(payload);

  if (error) {
    showMessage("formMessage", error.message, "error");
    return;
  }

  $("notes").value = "";
  $("bodycamUrl").value = "";
  showMessage(
    "formMessage",
    currentUserIsAdmin
      ? "Report filed by administrator and approved. Statistics have been updated."
      : approvalSchemaReady
        ? "Report submitted and is awaiting administrator approval."
        : "Activity recorded. Run the report approval SQL migration to enable administrator approval.",
    "success"
  );
  await load();
}

function openMemberLogin() {
  $("memberLoginModal").classList.remove("hidden");
}

function closeMemberLogin() {
  $("memberLoginModal").classList.add("hidden");
}

async function memberLogin(event) {
  event.preventDefault();
  if (!sb) { showMessage("memberLoginMessage","Supabase is not configured.","error"); return; }

  const username = normalizeTEUUsername($("memberUsername").value);
  const password = $("memberPassword").value;
  if (!username || !password) {
    showMessage("memberLoginMessage","Enter your username and password.","error");
    return;
  }

  const {data,error}=await sb.auth.signInWithPassword({
    email: internalTEUEmail(username),
    password
  });

  if (error) {
    showMessage("memberLoginMessage","Invalid username or password.","error");
    return;
  }

  await loadRoster();
  const ownMember=roster.find(m =>
    m.auth_user_id &&
    String(m.auth_user_id)===String(data.user.id) &&
    m.active
  );

  if (!ownMember) {
    await sb.auth.signOut();
    showMessage("memberLoginMessage","This account is not linked to an active TEU roster member.","error");
    return;
  }

  closeMemberLogin();
  await updateAdminUI(data.session);
  $("memberPassword").value="";
  showMessage("formMessage",`Signed in as ${ownMember.callsign} — ${ownMember.name}.`,"success");
}

function openAdmin() {
  $("adminModal").classList.remove("hidden");
  updateAdminUIFromCurrentSession();
}

function closeAdmin() {
  $("adminModal").classList.add("hidden");
}

async function updateAdminUIFromCurrentSession() {
  if (!sb) return;
  const {data} = await sb.auth.getSession();
  updateAdminUI(data.session);
}

async function updateAdminUI(session) {
  currentSession = session || null;
  currentUserIsAdmin = false;

  if (!session) {
    $("rosterAdminControls").classList.add("hidden");
    $("rosterActionsHeader").classList.add("hidden");
    $("loginForm").classList.remove("hidden");
    $("adminControls").classList.add("hidden");
    $("adminStatus").textContent = "";
    populateMemberSelect();
    renderRoster();
    return;
  }

  const email = String(session.user.email || "").toLowerCase();

  const highLevelEmails = [
    "lc0628339@gmail.com",
    "masterdevv27@gmail.com",
    "ksickler1203@gmail.com"
  ];

  let isAdmin = highLevelEmails.includes(email);

  if (!isAdmin && sb) {
    const { data: adminRow } = await sb
      .from("teu_admins")
      .select("user_id,security_level")
      .eq("user_id", session.user.id)
      .maybeSingle();

    isAdmin = !!adminRow;
  }

  currentUserIsAdmin = isAdmin;

  $("rosterAdminControls").classList.toggle("hidden", !isAdmin);
  $("rosterActionsHeader").classList.toggle("hidden", !isAdmin);

  if (isAdmin) {
    $("loginForm").classList.add("hidden");
    $("adminControls").classList.remove("hidden");
    $("adminStatus").textContent =
      `Administrator: ${session.user.email}`;
  } else {
    $("loginForm").classList.remove("hidden");
    $("adminControls").classList.add("hidden");
  }

  populateMemberSelect();
  renderRoster();
  renderTable();
}
async function login(event) {
  event.preventDefault();

  if (!sb) {
    showMessage("adminMessage", "Supabase is not configured.", "error");
    return;
  }

  const email = $("email").value.trim();
  const password = $("password").value;

  const {data, error} = await sb.auth.signInWithPassword({
    email,
    password
  });

  if (error) {
    showMessage(
      "adminMessage",
      "Invalid email/password or the Supabase admin account has not been created yet.",
      "error"
    );
    return;
  }

  await updateAdminUI(data.session);
  await load();
  showMessage(
    "adminMessage",
    "Signed in. You can approve or deny submitted reports and use the available admin tools.",
    "success"
  );
}

async function logout() {
  if (sb) await sb.auth.signOut();
  await updateAdminUI(null);
  $("email").value = "";
  $("password").value = "";
  $("memberUsername").value = "";
  $("memberPassword").value = "";
  await loadRoster();
  showMessage("adminMessage", "", "");
}


async function loadRoster() {
  if (!sb) return;

  let {data, error} = await sb
    .from("teu_roster")
    .select("id,callsign,name,rank,subdivision_rank,certifications,active,auth_user_id,created_at,updated_at");

  if (error) {
    // Backward-compatible fallback if auth_user_id has not been added yet.
    const fallback = await sb
      .from("teu_roster")
      .select("id,callsign,name,rank,subdivision_rank,certifications,active,created_at,updated_at");

    if (fallback.error) {
      showMessage(
        "rosterMessage",
        `Roster database error: ${fallback.error.message}`,
        "error"
      );
      roster = [];
      renderRoster();
      throw fallback.error;
    }

    data = fallback.data || [];
  }

  roster = data || [];

  // If the migration exists but auth_user_id was not returned, try separately.
  if (roster.length && !Object.prototype.hasOwnProperty.call(roster[0], "auth_user_id")) {
    const authResult = await sb
      .from("teu_roster")
      .select("id,auth_user_id");

    if (!authResult.error && authResult.data) {
      const authById = new Map(
        authResult.data.map(row => [String(row.id), row.auth_user_id])
      );

      roster = roster.map(member => ({
        ...member,
        auth_user_id: authById.get(String(member.id)) || null
      }));
    }
  }

  renderRoster();
  return roster;
}

function populateMemberSelect() {
  const select = $("member");
  if (!select) return;

  if (currentSession && currentUserIsAdmin) {
    const activeMembers = roster.filter(member => member.active);
    select.innerHTML = `<option value="">Select a TEU member</option>` +
      activeMembers.map(member =>
        `<option value="${escapeHtml(member.callsign)}">${escapeHtml(member.callsign)} — ${escapeHtml(member.name)}</option>`
      ).join("");
    select.disabled = activeMembers.length === 0;
    return;
  }

  if (currentSession) {
    const ownMember = roster.find(member =>
      member.auth_user_id &&
      String(member.auth_user_id) === String(currentSession.user.id) &&
      member.active
    );

    if (ownMember) {
      select.innerHTML =
        `<option value="${escapeHtml(ownMember.callsign)}">${escapeHtml(ownMember.callsign)} — ${escapeHtml(ownMember.name)}</option>`;
      select.value = ownMember.callsign;
      select.disabled = true;
      return;
    }
  }

  select.innerHTML = `<option value="">Sign in as a TEU member</option>`;
  select.disabled = true;
}
function getCurrentMonthReportCount(callsign) {
  return approvedEvents().filter(event =>
    event.member &&
    String(event.member).toLowerCase() === String(callsign).toLowerCase() &&
    monthKey(new Date(`${event.activity_date}T00:00:00`)) === monthKey(currentMonth)
  ).length;
}

function renderRoster() {
  const rankOrder = {
    "Overseer": 0,
    "Commander": 1,
    "Co Commander": 2,
    "FTO": 3,
    "TEU Traffic Member": 4
  };

  roster.sort((a, b) => {
    const rankDifference =
      (rankOrder[a.subdivision_rank] ?? 99) -
      (rankOrder[b.subdivision_rank] ?? 99);

    if (rankDifference !== 0) return rankDifference;

    if (a.active !== b.active) return a.active ? -1 : 1;

    return String(a.callsign).localeCompare(
      String(b.callsign),
      undefined,
      {numeric: true, sensitivity: "base"}
    );
  });

  populateMemberSelect();

  const activeCount = roster.filter(m => m.active).length;
  $("rosterCount").textContent =
    `${roster.length} Member${roster.length === 1 ? "" : "s"} • ${activeCount} Active`;

  const showActions = currentUserIsAdmin === true;

  $("rosterActionsHeader").classList.toggle("hidden", !showActions);

  $("rosterTable").innerHTML = roster.length ? roster.map(m => {
    const monthlyReports = getCurrentMonthReportCount(m.callsign);

    return `
      <tr class="${m.active ? "" : "inactive-row"}">
        <td><strong>${escapeHtml(m.callsign)}</strong></td>
        <td>${escapeHtml(m.name)}</td>
        <td>${escapeHtml(m.rank)}</td>
        <td>${escapeHtml(m.subdivision_rank)}</td>
        <td>${(Array.isArray(m.certifications) && m.certifications.length) ? m.certifications.map(escapeHtml).join(", ") : "None"}</td>
        <td>
          <span class="monthly-reports">${monthlyReports}</span>
        </td>
        <td>
          <span class="roster-status ${m.active ? "active" : "inactive"}">
            ${m.active ? "ACTIVE" : "INACTIVE"}
          </span>
        </td>
        ${showActions ? `<td class="roster-actions">
          <button class="btn secondary small" onclick="editRosterMember('${m.id}')">Edit</button>
          <button class="btn danger small" onclick="removeRosterMember('${m.id}')">Remove</button>
        </td>` : ""}
      </tr>`;
  }).join("") :
  `<tr><td colspan="${showActions ? 8 : 7}" class="empty">No TEU members are currently listed.</td></tr>`;
}
async function addRosterMember(event) {
  event.preventDefault();
  if (!currentSession) {
    showMessage("rosterMessage","Administrator authentication required.","error");
    return;
  }

  const username=normalizeTEUUsername($("rosterUsername").value);
  const password=$("rosterPassword").value;

  if (username.length<3) {
    showMessage("rosterMessage","Username must be at least 3 characters.","error"); return;
  }
  if (password.length<8) {
    showMessage("rosterMessage","Password must be at least 8 characters.","error"); return;
  }

  const payload={
    action:"create",
    username,
    password,
    callsign:$("rosterCallsign").value.trim(),
    name:$("rosterName").value.trim(),
    rank:$("rosterRank").value.trim(),
    subdivision_rank:$("rosterSubdivisionRank").value,
    certifications:Array.from($("rosterCertifications").selectedOptions).map(option => option.value),
    active:$("rosterActive").checked
  };

  if (!payload.callsign || !payload.name || !payload.rank) {
    showMessage("rosterMessage","Complete all member fields.","error"); return;
  }

  const {data,error}=await sb.functions.invoke("manage-teu-member",{body:payload});
  if (error || data?.error) {
    showMessage("rosterMessage",data?.error || error?.message || "Could not create TEU account.","error");
    return;
  }

  // The Edge Function creates/links the account. Store certifications
  // separately so existing member creation remains backward compatible.
  const createdMember = await sb
    .from("teu_roster")
    .select("id")
    .eq("callsign", payload.callsign)
    .maybeSingle();

  if (!createdMember.error && createdMember.data) {
    const assignmentUpdate = await sb
      .from("teu_roster")
      .update({certifications: payload.certifications})
      .eq("id", createdMember.data.id);

    if (assignmentUpdate.error) {
      showMessage("rosterMessage", `Account created, but certifications could not be saved: ${assignmentUpdate.error.message}`, "error");
      await loadRoster();
      return;
    }
  }

  $("rosterForm").reset();
  $("rosterActive").checked=true;
  showMessage("rosterMessage",`Account "${username}" created and linked to ${payload.callsign}.`,"success");
  await loadRoster();
}

async function editRosterMember(id) {
  if (!currentSession) return;
  const m = roster.find(x => String(x.id) === String(id));
  if (!m) return;

  const callsign = prompt("Callsign:", m.callsign); if (callsign === null) return;
  const name = prompt("Name:", m.name); if (name === null) return;
  const rank = prompt("Rank:", m.rank); if (rank === null) return;
  const sub = prompt("TEU Rank (Overseer, Commander, Co Commander, FTO, TEU Traffic Member):", m.subdivision_rank);
  if (sub === null) return;
  const assignments = prompt("Certifications (comma-separated: Speed Unit, Commercial Vehicle Enforcement, Vehicular Crimes Unit):", (m.certifications || []).join(", "));
  if (assignments === null) return;
  const activeInput = prompt("Active? Enter YES or NO:", m.active ? "YES" : "NO");
  if (activeInput === null) return;

  const allowed = ["Overseer","Commander","Co Commander","FTO","TEU Traffic Member"];
  if (!allowed.includes(sub.trim())) {
    showMessage("rosterMessage", "Invalid subdivision rank.", "error");
    return;
  }

  const allowedAssignments = ["Speed Unit", "Commercial Vehicle Enforcement", "Vehicular Crimes Unit"];
  const parsedAssignments = assignments.split(",").map(value => value.trim()).filter(Boolean);
  const invalidAssignments = parsedAssignments.filter(value => !allowedAssignments.includes(value));
  if (invalidAssignments.length) {
    showMessage("rosterMessage", `Invalid special assignment(s): ${invalidAssignments.join(", ")}`, "error");
    return;
  }

  const {error} = await sb.from("teu_roster").update({
    callsign: callsign.trim(),
    name: name.trim(),
    rank: rank.trim(),
    subdivision_rank: sub.trim(),
    certifications: [...new Set(parsedAssignments)],
    active: activeInput.trim().toLowerCase() === "yes"
  }).eq("id", id);

  if (error) {
    showMessage("rosterMessage", error.message, "error");
    return;
  }
  showMessage("rosterMessage", "TEU member updated.", "success");
  await loadRoster();
}

async function removeRosterMember(id) {
  if (!currentSession) return;

  const member = roster.find(x => String(x.id) === String(id));
  if (!member) return;

  if (!confirm(
    `Remove ${member.name} (${member.callsign}) from the TEU roster?\n\nTheir login will also be disabled. Historical activity reports will remain.`
  )) return;

  const { data, error } = await sb.functions.invoke(
    "manage-teu-member",
    { body: { action: "remove", roster_id: id } }
  );

  if (error || data?.error) {
    showMessage(
      "rosterMessage",
      data?.error || error?.message || "Could not remove TEU member.",
      "error"
    );
    return;
  }

  showMessage("rosterMessage", "TEU member removed and login disabled.", "success");
  await loadRoster();
}
window.editRosterMember = editRosterMember;
window.removeRosterMember = removeRosterMember;

async function resetMonth() {
  if (!sb) {
    showMessage("adminMessage", "Supabase is not configured.", "error");
    return;
  }

  const {data: sessionData} = await sb.auth.getSession();
  if (!sessionData.session) {
    showMessage("adminMessage", "Administrator authentication required.", "error");
    return;
  }

  if (!confirm(
    "Reset ALL activity for the current month?\n\nThis cannot be undone."
  )) return;

  const {data, error} = await sb.rpc(
    "reset_current_teu_month",
    {target_month: monthKey(currentMonth)}
  );

  if (error) {
    showMessage(
      "adminMessage",
      "The database rejected the reset. Make sure this Supabase user is listed in public.teu_admins.",
      "error"
    );
    return;
  }

  showMessage(
    "adminMessage",
    `Reset complete. ${data || 0} entries removed.`,
    "success"
  );

  await load();
}

setup();
