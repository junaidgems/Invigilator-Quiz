import { getFirebase, isConfigured } from "./firebase-config.js";
import {
  signInWithEmailAndPassword, signOut, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc, getDoc, setDoc, getDocs, collection, query, orderBy, where, writeBatch, deleteDoc,
  getCountFromServer,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const { auth, db } = getFirebase("admin");
const $ = (id) => document.getElementById(id);
const LETTERS = "ABCDEFGH";
const IDLE_LIMIT = 30 * 60 * 1000;

let config = {};
let rows = [];
let questions = [];
let keys = {};

function loading(on, text = "Loading…") {
  $("loading").classList.toggle("hidden", !on);
  $("loadingText").textContent = text;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtCnic = (d = "") => (d.length === 13 ? `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}` : d);
const fmtTime = (ts) => (ts?.toDate ? ts.toDate().toLocaleString() : "–");
const fmtDur = (ms) => {
  if (!ms || ms < 0) return "–";
  const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
};
const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s || 0}s`);
const isSafeImg = (s) => typeof s === "string" && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(s);

// ------------------------------------------------------------ auth + idle logout
if (!isConfigured) $("configBanner").classList.remove("hidden");

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").textContent = "";
  loading(true, "Signing in…");
  try {
    await signInWithEmailAndPassword(auth, $("lEmail").value.trim(), $("lPass").value);
    $("lPass").value = "";
  } catch (err) {
    $("loginError").textContent =
      ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"].includes(err.code)
        ? "Incorrect email or password."
        : err.code === "auth/too-many-requests"
        ? "Too many attempts. Try again later."
        : err.code === "auth/operation-not-allowed"
        ? "Email/Password sign-in is not enabled in Firebase Authentication."
        : err.message;
  } finally {
    loading(false);
  }
});
$("logoutBtn").onclick = () => signOut(auth);

let lastActivity = Date.now();
["mousemove", "keydown", "click", "scroll"].forEach((ev) =>
  document.addEventListener(ev, () => (lastActivity = Date.now()), { passive: true })
);
setInterval(() => {
  if (auth.currentUser && Date.now() - lastActivity > IDLE_LIMIT) {
    signOut(auth);
    $("loginError").textContent = "You were signed out after 30 minutes of inactivity.";
  }
}, 30000);

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    $("loginView").classList.remove("hidden");
    $("dashView").classList.add("hidden");
    $("adminMeta").classList.add("hidden");
    $("detailModal").classList.add("hidden");
    rows = [];
    return;
  }
  const adm = await getDoc(doc(db, "admins", user.uid)).catch(() => null);
  if (!adm?.exists()) {
    $("loginError").innerHTML =
      `This account does not have administrator access. In Firestore, create a document in the <b>admins</b> collection with this ID:<br><code>${esc(user.uid)}</code>`;
    await signOut(auth);
    return;
  }
  lastActivity = Date.now();
  $("loginView").classList.add("hidden");
  $("dashView").classList.remove("hidden");
  $("adminMeta").classList.remove("hidden");
  $("adminEmail").textContent = user.email;
  await loadConfig();
  await loadQuestions();
  await loadResults();
});

// ------------------------------------------------------------ tabs
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    document.querySelectorAll(".tabpanel").forEach((p) => p.classList.toggle("hidden", p.id !== "tab-" + t.dataset.tab));
  })
);

// ------------------------------------------------------------ settings
async function loadConfig() {
  const snap = await getDoc(doc(db, "config", "exam"));
  config = {
    title: "Invigilator Recruitment Test", durationMinutes: 30, maxWarnings: 5,
    shuffleQuestions: true, shuffleOptions: true, active: false,
    ...(snap.exists() ? snap.data() : {}),
  };
  $("sTitle").value = config.title;
  $("sDuration").value = config.durationMinutes;
  $("sWarn").value = config.maxWarnings;
  $("sShuffleQ").checked = !!config.shuffleQuestions;
  $("sShuffleO").checked = config.shuffleOptions !== false;
  $("sActive").checked = !!config.active;
}

$("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("sError").textContent = $("sOk").textContent = "";
  const data = {
    title: $("sTitle").value.trim(),
    durationMinutes: parseInt($("sDuration").value, 10),
    maxWarnings: parseInt($("sWarn").value, 10),
    shuffleQuestions: $("sShuffleQ").checked,
    shuffleOptions: $("sShuffleO").checked,
    active: $("sActive").checked,
  };
  if (!(data.durationMinutes >= 1 && data.durationMinutes <= 600) || !(data.maxWarnings >= 1 && data.maxWarnings <= 50)) {
    return ($("sError").textContent = "Enter valid numbers.");
  }
  try {
    await setDoc(doc(db, "config", "exam"), data, { merge: true });
    config = { ...config, ...data };
    $("sOk").textContent = "Settings saved.";
  } catch (err) {
    $("sError").textContent = err.message;
  }
});

// ------------------------------------------------------------ question bank
async function loadQuestions() {
  const [qs, ks] = await Promise.all([
    getDocs(query(collection(db, "questions"), orderBy("order"))),
    getDocs(collection(db, "answerKeys")),
  ]);
  questions = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
  keys = Object.fromEntries(ks.docs.map((d) => [d.id, d.data().answer]));
  $("qCount").textContent = `(${questions.length})`;
  $("qList").innerHTML =
    questions
      .map((q) => `<li><p>${esc(q.text)}</p><ul>${q.options
        .map((o, i) => `<li class="${keys[q.id] === i ? "correct" : ""}">${LETTERS[i]}. ${esc(o)}</li>`)
        .join("")}</ul></li>`)
      .join("") || '<p class="muted">No questions yet.</p>';
}

$("qFile").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (f) $("qText").value = await f.text();
});

function parseCSV(text) {
  const out = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); out.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out.filter((r) => r.some((x) => x.trim()));
}

function parseQuestions(raw) {
  raw = raw.trim().replace(/^﻿/, "");
  let items;
  if (raw.startsWith("[")) {
    items = JSON.parse(raw).map((q) => ({ text: q.question ?? q.text, options: q.options, answer: q.answer }));
  } else {
    const table = parseCSV(raw);
    const hasHeader = (table[0]?.[0] || "").trim().toLowerCase() === "question";
    items = (hasHeader ? table.slice(1) : table).map((r) => {
      const cells = r.map((x) => x.trim());
      return { text: cells[0], options: cells.slice(1, -1).filter(Boolean), answer: cells[cells.length - 1] };
    });
  }
  return items.map((q, i) => {
    const n = i + 1;
    if (!q.text || typeof q.text !== "string") throw new Error(`Question ${n}: question text is missing.`);
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 8)
      throw new Error(`Question ${n}: needs between 2 and 8 options.`);
    let a = q.answer;
    if (typeof a === "string" && /^[A-Ha-h]$/.test(a.trim())) a = a.trim().toUpperCase().charCodeAt(0) - 65;
    else if (typeof a === "string" && /^\d+$/.test(a.trim())) a = parseInt(a, 10);
    if (!Number.isInteger(a) || a < 0 || a >= q.options.length)
      throw new Error(`Question ${n}: answer must be a letter A–${LETTERS[q.options.length - 1]}.`);
    return { text: q.text.trim().slice(0, 2000), options: q.options.map((o) => String(o).trim().slice(0, 500)), answer: a };
  });
}

async function deleteCollection(path) {
  const snap = await getDocs(collection(db, ...path));
  for (let i = 0; i < snap.docs.length; i += 450) {
    const b = writeBatch(db);
    snap.docs.slice(i, i + 450).forEach((d) => b.delete(d.ref));
    await b.commit();
  }
}

$("importBtn").addEventListener("click", async () => {
  $("qError").textContent = $("qOk").textContent = "";
  let parsed;
  try {
    parsed = parseQuestions($("qText").value);
    if (!parsed.length) throw new Error("No questions found.");
  } catch (err) {
    return ($("qError").textContent = err.message);
  }
  if (!confirm(`Replace the entire question bank with ${parsed.length} questions?`)) return;
  loading(true, "Importing questions…");
  try {
    await deleteCollection(["questions"]);
    await deleteCollection(["answerKeys"]);
    for (let i = 0; i < parsed.length; i += 200) {
      const b = writeBatch(db);
      parsed.slice(i, i + 200).forEach((q, j) => {
        const id = "q" + String(i + j + 1).padStart(4, "0");
        b.set(doc(db, "questions", id), { text: q.text, options: q.options, order: i + j + 1 });
        b.set(doc(db, "answerKeys", id), { answer: q.answer });
      });
      await b.commit();
    }
    $("qOk").textContent = `${parsed.length} questions imported.`;
    $("qText").value = "";
    $("qFile").value = "";
    await loadQuestions();
  } catch (err) {
    $("qError").textContent = err.message;
  } finally {
    loading(false);
  }
});

$("clearQBtn").addEventListener("click", async () => {
  if (!confirm("Delete ALL questions and answer keys?")) return;
  loading(true, "Deleting…");
  try {
    await deleteCollection(["questions"]);
    await deleteCollection(["answerKeys"]);
    await loadQuestions();
  } finally {
    loading(false);
  }
});

// ------------------------------------------------------------ results
const STATUS_LABEL = { submitted: "Submitted", terminated: "Terminated", in_progress: "In progress", expired: "Expired" };

function displayStatus(r) {
  if (r.status === "in_progress") {
    const end = (r.startedAt?.toMillis?.() || 0) + (config.durationMinutes || 30) * 60000;
    return Date.now() > end + 2 * 60000 ? "expired" : "in_progress";
  }
  return r.status;
}

function lookAwayPct(r) {
  const s = r.stats || {};
  if (!s.examSec) return null;
  return Math.min(100, Math.round((((s.gazeAwaySec || 0) + (s.headAwaySec || 0)) / s.examSec) * 100));
}

async function loadResults() {
  loading(true, "Loading results…");
  try {
    const snap = await getDocs(collection(db, "attempts"));
    rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const total = questions.length;
    await Promise.all(
      rows.map(async (r) => {
        const answers = r.answers || {};
        r.score = Object.entries(answers).filter(([q, a]) => keys[q] === a).length;
        r.total = total;
        r.answered = Object.keys(answers).length;
        r.dstatus = displayStatus(r);
        r.lookPct = lookAwayPct(r);
        const ev = collection(db, "attempts", r.id, "events");
        const [maj, min] = await Promise.all([
          getCountFromServer(query(ev, where("severity", "==", "major"))),
          getCountFromServer(query(ev, where("severity", "==", "minor"))),
        ]);
        r.major = maj.data().count;
        r.minor = min.data().count;
        r.taken = r.submittedAt?.toMillis && r.startedAt?.toMillis ? r.submittedAt.toMillis() - r.startedAt.toMillis() : 0;
      })
    );
    rows.sort((a, b) => (b.startedAt?.toMillis?.() || 0) - (a.startedAt?.toMillis?.() || 0));
    renderResults();
  } catch (err) {
    $("resultsNote").textContent = "Could not load results: " + err.message;
  } finally {
    loading(false);
  }
}

function renderResults() {
  const term = $("search").value.trim().toLowerCase();
  const sf = $("statusFilter").value;
  const list = rows.filter(
    (r) =>
      (!sf || r.dstatus === sf) &&
      (!term || [r.name, r.cnic, fmtCnic(r.cnic), r.email].some((x) => String(x || "").toLowerCase().includes(term)))
  );

  const done = rows.filter((r) => r.dstatus === "submitted" && r.total);
  const avg = done.length ? Math.round((done.reduce((s, r) => s + r.score / r.total, 0) / done.length) * 100) : null;
  const count = (s) => rows.filter((r) => r.dstatus === s).length;
  $("stats").innerHTML = [
    ["Candidates", rows.length], ["Submitted", count("submitted")], ["Terminated", count("terminated")],
    ["In progress", count("in_progress")], ["Average score", avg === null ? "–" : avg + "%"],
  ].map(([k, v]) => `<div class="stat"><span>${k}</span><b>${v}</b></div>`).join("");

  $("resultsBody").innerHTML =
    list
      .map((r) => {
        const pct = r.total ? Math.round((r.score / r.total) * 100) : 0;
        const look = r.lookPct === null ? "–" : r.lookPct + "%";
        return `<tr>
          <td><b>${esc(r.name)}</b><br><span class="muted">${esc(r.email)}</span></td>
          <td class="num">${esc(fmtCnic(r.cnic))}</td>
          <td><span class="badge ${esc(r.dstatus)}">${STATUS_LABEL[r.dstatus] || esc(r.dstatus)}</span></td>
          <td>${fmtTime(r.startedAt)}</td>
          <td class="num">${fmtDur(r.taken)}</td>
          <td class="num"><b>${r.score}/${r.total}</b> <span class="muted">${pct}%</span></td>
          <td class="num ${r.major ? "hot" : ""}">${r.major}</td>
          <td class="num">${r.minor}</td>
          <td class="num ${r.lookPct >= 15 ? "hot" : ""}">${look}</td>
          <td class="actions"><button class="btn small" data-view="${esc(r.id)}">Report</button>
            <button class="btn small danger-outline" data-del="${esc(r.id)}" title="Delete this attempt so the candidate can retake">Delete</button></td>
        </tr>`;
      })
      .join("") || `<tr><td colspan="10" class="muted center">No attempts recorded.</td></tr>`;
  $("resultsNote").textContent = `Showing ${list.length} of ${rows.length}. Scores use the current answer key.`;
}

$("search").addEventListener("input", renderResults);
$("statusFilter").addEventListener("change", renderResults);
$("refreshBtn").addEventListener("click", async () => { await loadQuestions(); await loadResults(); });

$("resultsBody").addEventListener("click", async (e) => {
  const view = e.target.closest("[data-view]")?.dataset.view;
  const del = e.target.closest("[data-del]")?.dataset.del;
  if (view) openDetail(rows.find((r) => r.id === view));
  if (del) {
    const r = rows.find((x) => x.id === del);
    if (!confirm(`Delete the attempt of ${r.name} (${fmtCnic(r.cnic)})?\n\nAll answers and proctoring evidence will be permanently removed, and the candidate will be able to sit the examination again.`)) return;
    loading(true, "Deleting attempt…");
    try {
      await deleteCollection(["attempts", del, "events"]);
      await deleteDoc(doc(db, "attempts", del));
      await loadResults();
    } catch (err) {
      alert(err.message);
    } finally {
      loading(false);
    }
  }
});

function bar(label, sec, total, red) {
  const pct = total ? Math.min(100, Math.round((sec / total) * 100)) : 0;
  return `<div class="bar-row"><span>${label}</span><div class="track"><div class="fill ${red ? "red" : ""}" style="width:${pct}%"></div></div><b>${fmtSec(sec || 0)}</b></div>`;
}

async function openDetail(r) {
  loading(true, "Loading report…");
  let events = [];
  try {
    const s = await getDocs(query(collection(db, "attempts", r.id, "events"), orderBy("at")));
    events = s.docs.map((d) => d.data());
  } catch (err) {
    console.error(err);
  }
  loading(false);

  const startPhoto = events.find((ev) => ev.type === "START_PHOTO" && isSafeImg(ev.snapshot));
  const timeline = events.filter((ev) => ev.severity !== "info");
  const s = r.stats || {};
  const answers = r.answers || {};

  const qRows = questions
    .map((q, i) => {
      const chosen = answers[q.id];
      const correct = keys[q.id];
      const mark = chosen === undefined ? '<span class="muted">–</span>' : chosen === correct ? '<b class="ok">Correct</b>' : '<b class="bad">Wrong</b>';
      return `<tr><td class="num">${i + 1}</td><td>${esc(q.text)}</td>
        <td>${chosen === undefined ? '<span class="muted">Not answered</span>' : esc(LETTERS[chosen] + ". " + (q.options[chosen] ?? ""))}</td>
        <td>${esc(LETTERS[correct] + ". " + (q.options[correct] ?? ""))}</td><td>${mark}</td></tr>`;
    })
    .join("");

  const evHtml = timeline.length
    ? timeline
        .map((ev) => `<div class="event ${ev.severity === "major" ? "major" : ""}">
          ${isSafeImg(ev.snapshot) ? `<img src="${ev.snapshot}" alt="Camera snapshot" data-zoom>` : '<div class="noimg"></div>'}
          <div><b>${esc(String(ev.type).replace(/_/g, " "))}</b> <span class="badge ${ev.severity === "major" ? "major" : "minor"}">${ev.severity === "major" ? "Warning" : "Flag"}</span>
          <p>${esc(ev.message)}</p>${ev.detail ? `<div class="det">${esc(ev.detail)}</div>` : ""}<time>${fmtTime(ev.at)}</time></div></div>`)
        .join("")
    : '<p class="muted">No violations recorded.</p>';

  $("detailTitle").textContent = `Candidate report: ${r.name}`;
  $("detailBody").innerHTML = `
    <div class="profile">
      ${startPhoto ? `<img src="${startPhoto.snapshot}" alt="Reference photo" data-zoom>` : '<div class="nophoto">No reference photo</div>'}
      <div class="info-grid">
        <div><span>Name</span><b>${esc(r.name)}</b></div>
        <div><span>CNIC</span><b class="mono">${esc(fmtCnic(r.cnic))}</b></div>
        <div><span>Email</span><b>${esc(r.email)}</b></div>
        <div><span>Status</span><b><span class="badge ${esc(r.dstatus)}">${STATUS_LABEL[r.dstatus] || esc(r.dstatus)}</span></b></div>
        <div><span>Score</span><b>${r.score}/${r.total} (${r.total ? Math.round((r.score / r.total) * 100) : 0}%)</b></div>
        <div><span>Answered</span><b>${r.answered}/${r.total}</b></div>
        <div><span>Warnings / flags</span><b>${r.major} / ${r.minor}</b></div>
        <div><span>End reason</span><b>${esc(r.endReason || "–")}</b></div>
        <div><span>Started</span><b>${fmtTime(r.startedAt)}</b></div>
        <div><span>Finished</span><b>${fmtTime(r.submittedAt)}</b></div>
        <div><span>Last activity</span><b>${fmtTime(r.lastSeen)}</b></div>
        <div><span>Time taken</span><b>${fmtDur(r.taken)}</b></div>
        <div class="span-all"><span>Device</span><b style="font-weight:400;font-size:.8rem">${esc(r.screen || "")}<br>${esc(r.userAgent || "")}</b></div>
      </div>
    </div>

    <h3 class="sect">Attention analysis ${s.examSec ? `(${fmtSec(s.examSec)} monitored)` : ""}</h3>
    ${s.examSec ? `<div class="bars">
      ${bar("Eyes off screen", s.gazeAwaySec, s.examSec)}
      ${bar("Head turned away", s.headAwaySec, s.examSec)}
      ${bar("Eyes closed", s.eyesClosedSec, s.examSec)}
      ${bar("No face visible", s.noFaceSec, s.examSec, true)}
      ${bar("Multiple faces", s.multiFaceSec, s.examSec, true)}
    </div>` : '<p class="muted">No monitoring statistics recorded yet.</p>'}

    <h3 class="sect">Proctoring log (${timeline.length})</h3>
    <div class="events">${evHtml}</div>

    <h3 class="sect">Responses</h3>
    <div class="table-wrap"><table class="data"><thead><tr><th>#</th><th>Question</th><th>Candidate answer</th><th>Correct answer</th><th>Result</th></tr></thead>
    <tbody>${qRows}</tbody></table></div>`;
  $("detailModal").classList.remove("hidden");
}

$("detailClose").onclick = () => $("detailModal").classList.add("hidden");
$("detailModal").addEventListener("click", (e) => {
  if (e.target.id === "detailModal") $("detailModal").classList.add("hidden");
  const img = e.target.closest("[data-zoom]");
  if (img) {
    const z = document.createElement("div");
    z.className = "zoom";
    const big = document.createElement("img");
    big.src = img.src;
    z.appendChild(big);
    z.onclick = () => z.remove();
    document.body.appendChild(z);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const z = document.querySelector(".zoom");
  if (z) z.remove();
  else $("detailModal").classList.add("hidden");
});

$("csvBtn").addEventListener("click", () => {
  const head = ["Name", "CNIC", "Email", "Status", "Started", "Finished", "Time taken", "Score", "Total", "Percent",
    "Answered", "Warnings", "Flags", "Looking away %", "Eyes off (s)", "Head away (s)", "No face (s)", "End reason"];
  const lines = rows.map((r) => {
    const s = r.stats || {};
    return [
      r.name, fmtCnic(r.cnic), r.email, STATUS_LABEL[r.dstatus] || r.dstatus, fmtTime(r.startedAt), fmtTime(r.submittedAt),
      fmtDur(r.taken), r.score, r.total, r.total ? Math.round((r.score / r.total) * 100) : 0, r.answered, r.major, r.minor,
      r.lookPct ?? "", s.gazeAwaySec ?? "", s.headAwaySec ?? "", s.noFaceSec ?? "", r.endReason || "",
    ];
  });
  // Prefix formula-like cells so spreadsheets don't execute them.
  const cell = (v) => {
    let t = String(v ?? "");
    if (/^[=+\-@]/.test(t)) t = "'" + t;
    return `"${t.replace(/"/g, '""')}"`;
  };
  const csv = [head, ...lines].map((l) => l.map(cell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `exam-results-${new Date().toISOString().slice(0, 10)}.csv` });
  a.click();
  URL.revokeObjectURL(url);
});
