import { getFirebase, isConfigured } from "./firebase-config.js";
import { signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc, getDoc, setDoc, updateDoc, addDoc, collection, getDocs, query, orderBy, serverTimestamp,
  getCountFromServer,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { Proctor } from "./proctor.js";

const { auth, db } = getFirebase();
const $ = (id) => document.getElementById(id);
const LETTERS = "ABCDEFGH";

const state = {
  config: null,
  candidate: null,
  cnicDigits: "",
  attemptRef: null,
  attempt: null,
  resume: false,
  questions: [],
  order: [],
  answers: {},
  visited: new Set(),
  marked: new Set(),
  current: 0,
  warnings: 0,
  deadline: 0,
  clockOffset: 0,
  running: false,
  ended: false,
  dirty: false,
  proctor: null,
  prevStats: {},
  calibrating: false,
  timers: [],
};

// ---------------------------------------------------------------- helpers
function show(id, step) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("hidden", s.id !== id));
  document.querySelectorAll("#steps li").forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle("done", n < step);
    li.classList.toggle("current", n === step);
  });
  $("steps").classList.toggle("hidden", step === 3);
  document.body.classList.toggle("in-exam", step === 3);
  window.scrollTo(0, 0);
}

function loading(on, text = "Loading…") {
  $("loading").classList.toggle("hidden", !on);
  $("loadingText").textContent = text;
}

class UserError extends Error {
  constructor(msg) { super(msg); this.userMessage = msg; }
}

function friendly(e) {
  if (e?.userMessage) return e.userMessage;
  console.error(e);
  if (e?.code === "unavailable" || !navigator.onLine) return "No internet connection. Check your connection and try again.";
  if (e?.code === "permission-denied") return "Access denied. Please contact the invigilation team.";
  if (e?.code === "auth/operation-not-allowed") return "Anonymous sign-in is not enabled in Firebase Authentication.";
  return "An error occurred: " + (e?.message || e);
}

function normalizeConfig(c = {}) {
  return {
    title: c.title || "Invigilator Recruitment Test",
    durationMinutes: Number(c.durationMinutes) || 30,
    maxWarnings: Number(c.maxWarnings) || 5,
    shuffleQuestions: c.shuffleQuestions !== false,
    shuffleOptions: c.shuffleOptions !== false,
    active: c.active === true,
  };
}

const fmtCnic = (d) => `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}`;
const now = () => Date.now() + state.clockOffset;

function isExpired(attempt) {
  const start = attempt.startedAt?.toMillis?.();
  return start && start + state.config.durationMinutes * 60000 < Date.now();
}

function seededRandom(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) {
    h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------- dialog & toast
function modal({ title, text, tone = "info", actions, extra = "" }) {
  $("modalTitle").textContent = title;
  $("modalText").textContent = text;
  $("modalExtra").innerHTML = extra;
  $("modalHead").className = "dialog-head " + tone;
  const box = $("modalActions");
  box.innerHTML = "";
  for (const a of actions) {
    const b = document.createElement("button");
    b.className = "btn " + (a.primary ? "primary" : a.danger ? "danger" : "");
    b.textContent = a.label;
    b.onclick = a.onClick;
    box.appendChild(b);
  }
  $("modal").classList.remove("hidden");
  box.querySelector(".primary, .danger, button")?.focus();
}
const closeModal = () => $("modal").classList.add("hidden");

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 5000);
}

// ---------------------------------------------------------------- auth
function waitForAuth() {
  return new Promise((res) => {
    const un = onAuthStateChanged(auth, (u) => { un(); res(u); });
  });
}
async function ensureUser() {
  const u = auth.currentUser || (await waitForAuth());
  if (u) return u;
  return (await signInAnonymously(auth)).user;
}

// ---------------------------------------------------------------- 1. candidate details
$("fCnic").addEventListener("input", (e) => {
  const d = e.target.value.replace(/\D/g, "").slice(0, 13);
  let out = d.slice(0, 5);
  if (d.length > 5) out += "-" + d.slice(5, 12);
  if (d.length > 12) out += "-" + d.slice(12);
  e.target.value = out;
});

$("signinForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("signinError");
  err.textContent = "";
  const name = $("fName").value.trim().replace(/\s+/g, " ");
  const cnic = $("fCnic").value.trim();
  const email = $("fEmail").value.trim().toLowerCase();

  if (name.length < 3 || !/^[\p{L} .'-]+$/u.test(name)) return (err.textContent = "Enter your full name using letters only.");
  if (!/^\d{5}-\d{7}-\d$/.test(cnic)) return (err.textContent = "Enter a valid 13-digit CNIC number.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return (err.textContent = "Enter a valid email address.");
  if (!$("fConsent").checked) return (err.textContent = "You must give consent to monitoring to sit the examination.");
  if (!isConfigured) return (err.textContent = "The portal is not configured yet.");

  $("signinBtn").disabled = true;
  loading(true, "Verifying your details…");
  try {
    await ensureUser();
    const cfg = await getDoc(doc(db, "config", "exam"));
    state.config = normalizeConfig(cfg.data());
    if (!cfg.exists() || !state.config.active) {
      throw new UserError("The examination is not open at this time. Please contact the invigilation team.");
    }
    state.cnicDigits = cnic.replace(/-/g, "");
    state.attemptRef = doc(db, "attempts", state.cnicDigits);

    let snap;
    try {
      snap = await getDoc(state.attemptRef);
    } catch (e2) {
      if (e2.code === "permission-denied") {
        throw new UserError("An examination attempt is already registered against this CNIC. If you believe this is an error, contact the invigilation team.");
      }
      throw e2;
    }

    if (snap.exists()) {
      const a = snap.data();
      if (a.status !== "in_progress") return showDone(a.status, { name: a.name, cnic: a.cnic });
      if (isExpired(a)) return showDone("expired", { name: a.name, cnic: a.cnic });
      state.resume = true;
      state.candidate = { name: a.name, email: a.email };
    } else {
      state.resume = false;
      state.candidate = { name, email };
    }
    await openPrecheck();
  } catch (e2) {
    err.textContent = friendly(e2);
  } finally {
    loading(false);
    $("signinBtn").disabled = false;
  }
});

// ---------------------------------------------------------------- 2. system check
function setCheck(name, status, text) {
  const tr = document.querySelector(`[data-check="${name}"]`);
  tr.classList.remove("ok", "fail");
  if (status === "ok" || status === "fail") tr.classList.add(status);
  tr.querySelector(".st").textContent = text || (status === "ok" ? "Passed" : status === "fail" ? "Failed" : "Pending");
  updateStartBtn();
}
function checkOk(name) {
  return document.querySelector(`[data-check="${name}"]`).classList.contains("ok");
}
function updateStartBtn() {
  const all = [...document.querySelectorAll("[data-check]")].every((tr) => tr.classList.contains("ok"));
  $("startBtn").disabled = !all || !$("rulesAck").checked || state.questions.length === 0;
}
$("rulesAck").addEventListener("change", updateStartBtn);

const FACE_TEXT = {
  ok: ["Face and eyes on screen", "ok"],
  none: ["No face detected", "bad"],
  multiple: ["More than one face detected", "bad"],
  gaze: ["Eyes away from screen", "warn"],
  head: ["Head turned away", "warn"],
  eyes: ["Eyes closed", "warn"],
  camera: ["Camera unavailable", "bad"],
};

function onFaceStatus({ state: s, faces }) {
  const [text, tone] = FACE_TEXT[s] || FACE_TEXT.none;
  if (!state.running) {
    const tag = $("preFaceTag");
    tag.textContent = faces === 1 ? "Face detected" : text;
    tag.className = "cam-tag " + (faces === 1 ? "ok" : "bad");
    setCheck("face", faces === 1 ? "ok" : "fail", faces === 1 ? "Passed" : faces > 1 ? "Multiple faces" : "Not detected");
    $("calibBtn").disabled = faces !== 1 || state.calibrating;
  } else {
    const fs = $("faceStatus");
    fs.textContent = text;
    fs.className = "monitor " + tone;
  }
}

async function openPrecheck() {
  show("screen-precheck", 2);
  $("precheckCamSlot").appendChild($("cam"));
  $("startBtn").textContent = state.resume ? "Resume examination" : "Start examination";
  $("precheckError").textContent = "";

  setCheck("fullscreen", document.documentElement.requestFullscreen ? "ok" : "fail");
  if (window.screen.isExtended === true) {
    setCheck("screen", "fail", "Second display found");
    $("precheckError").textContent = "A second display is connected. Disconnect it and reload this page.";
  } else {
    setCheck("screen", "ok");
  }

  loading(true, "Loading examination…");
  try {
    const qs = await getDocs(query(collection(db, "questions"), orderBy("order")));
    state.questions = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (!state.questions.length) $("precheckError").textContent = "No questions have been published yet. Contact the invigilation team.";
  } catch (e) {
    $("precheckError").textContent = friendly(e);
  }

  loading(true, "Starting camera and eye tracking…");
  state.proctor = new Proctor({
    video: $("cam"),
    onViolation,
    onFaceStatus,
    onLevel: (v) => ($("micLevel").style.width = Math.round(v * 100) + "%"),
  });
  try {
    await state.proctor.init();
    setCheck("camera", "ok");
    setCheck("mic", state.proctor.stream.getAudioTracks().length ? "ok" : "fail");
  } catch (e) {
    console.error(e);
    setCheck("camera", "fail");
    setCheck("mic", "fail");
    $("preFaceTag").textContent = "Camera unavailable";
    $("precheckError").textContent =
      e?.name === "NotAllowedError"
        ? "Camera and microphone access was blocked. Click the camera icon in the address bar, allow access, then reload this page."
        : e?.name === "NotFoundError"
        ? "No camera or microphone was found. Connect them and reload this page."
        : e?.name === "NotReadableError"
        ? "Your camera is being used by another application. Close it and reload this page."
        : e?.name === "VirtualCamera"
        ? e.message
        : "Could not start the camera or eye tracking: " + (e?.message || e);
  } finally {
    loading(false);
  }
}

$("calibBtn").addEventListener("click", async () => {
  state.calibrating = true;
  $("calibBtn").disabled = true;
  $("precheckError").textContent = "";
  const bar = $("calibProgress");
  bar.classList.remove("run");
  $("calib").classList.remove("hidden");
  void bar.offsetWidth;
  bar.classList.add("run");
  try {
    await state.proctor.calibrate(3000);
    setCheck("calibration", "ok", "Calibrated");
  } catch (e) {
    setCheck("calibration", "fail", "Try again");
    $("precheckError").textContent = e.message;
  } finally {
    $("calib").classList.add("hidden");
    state.calibrating = false;
    $("calibBtn").disabled = false;
    $("calibBtn").textContent = "Recalibrate";
  }
});

$("startBtn").addEventListener("click", async () => {
  $("startBtn").disabled = true;
  try {
    await document.documentElement.requestFullscreen({ navigationUI: "hide" });
  } catch {
    $("precheckError").textContent = "Full-screen mode is required. Allow it and try again.";
    $("startBtn").disabled = false;
    return;
  }
  loading(true, "Starting examination…");
  try {
    if (!state.resume) {
      await setDoc(state.attemptRef, {
        uid: auth.currentUser.uid,
        name: state.candidate.name,
        cnic: state.cnicDigits,
        email: state.candidate.email,
        status: "in_progress",
        startedAt: serverTimestamp(),
        lastSeen: serverTimestamp(),
        answers: {},
        warnings: 0,
        userAgent: navigator.userAgent.slice(0, 300),
        screen: `${screen.width}x${screen.height} @${window.devicePixelRatio}x · ${state.proctor.cameraLabel}`.slice(0, 200),
      });
    }
    await syncClock();
    state.answers = { ...(state.attempt.answers || {}) };
    state.warnings = state.attempt.warnings || 0;
    state.prevStats = state.attempt.stats || {};
    buildOrder();
    loadNav();
    beginExam();
  } catch (e) {
    document.exitFullscreen?.().catch(() => {});
    $("precheckError").textContent =
      e?.code === "permission-denied"
        ? "Could not start: the examination may have closed, or this CNIC is already registered."
        : friendly(e);
    $("startBtn").disabled = false;
  } finally {
    loading(false);
  }
});

async function syncClock() {
  await updateDoc(state.attemptRef, { lastSeen: serverTimestamp() });
  const snap = await getDoc(state.attemptRef);
  state.attempt = snap.data();
  state.clockOffset = state.attempt.lastSeen.toMillis() - Date.now();
  state.deadline = state.attempt.startedAt.toMillis() + state.config.durationMinutes * 60000;
}

function buildOrder() {
  const rnd = seededRandom(state.cnicDigits + state.attempt.uid);
  let qs = state.questions;
  if (state.config.shuffleQuestions) qs = shuffle(qs, rnd);
  state.order = qs.map((q) => {
    const idx = q.options.map((_, i) => i);
    return { ...q, perm: state.config.shuffleOptions ? shuffle(idx, rnd) : idx };
  });
}

// Navigation state (visited / marked) is per-browser convenience only.
const navKey = () => "irt-nav-" + state.cnicDigits;
function saveNav() {
  try {
    localStorage.setItem(navKey(), JSON.stringify({ v: [...state.visited], m: [...state.marked], c: state.current }));
  } catch {}
}
function loadNav() {
  try {
    const d = JSON.parse(localStorage.getItem(navKey()) || "null");
    if (d) {
      state.visited = new Set(d.v || []);
      state.marked = new Set(d.m || []);
      state.current = Math.min(Math.max(0, d.c || 0), state.order.length - 1);
    }
  } catch {}
}

// ---------------------------------------------------------------- 3. examination
function buildWatermark() {
  const text = `${state.candidate.name} · ${fmtCnic(state.cnicDigits)}`;
  const wm = $("watermark");
  wm.innerHTML = "";
  for (let i = 0; i < 12; i++) {
    const s = document.createElement("span");
    s.textContent = text;
    wm.appendChild(s);
  }
}

function beginExam() {
  state.running = true;
  show("screen-exam", 3);
  $("sessionBar").classList.remove("hidden");
  $("hdrName").textContent = state.candidate.name;
  $("hdrCnic").textContent = fmtCnic(state.cnicDigits);
  $("warnMax").textContent = state.config.maxWarnings;
  updateWarnings();
  buildWatermark();
  $("examCamSlot").appendChild($("cam"));
  $("cam").play().catch(() => {});
  render();

  state.proctor.start();
  state.proctor.raise("START_PHOTO");
  if (state.resume) state.proctor.raise("PAGE_RELOAD");

  tickTimer();
  state.timers.push(setInterval(tickTimer, 1000));
  state.timers.push(setInterval(heartbeat, 60000));
  state.timers.push(setInterval(() => state.dirty && saveAnswers(), 10000));
}

function render() {
  const n = state.order.length;
  const q = state.order[state.current];
  state.visited.add(q.id);

  $("qIndex").textContent = `Question ${state.current + 1}`;
  $("qOf").textContent = `of ${n}`;
  $("qText").textContent = q.text;
  $("markedTag").classList.toggle("hidden", !state.marked.has(q.id));
  $("markBtn").textContent = state.marked.has(q.id) ? "Unmark review" : "Mark for review & next";

  const box = $("qOptions");
  box.innerHTML = "";
  q.perm.forEach((orig, k) => {
    const selected = state.answers[q.id] === orig;
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", selected);
    b.className = "option" + (selected ? " selected" : "");
    b.innerHTML = `<span class="radio"></span><span class="opt-letter"></span><span class="opt-text"></span>`;
    b.querySelector(".opt-letter").textContent = LETTERS[k];
    b.querySelector(".opt-text").textContent = q.options[orig];
    b.onclick = () => choose(q, orig);
    box.appendChild(b);
  });

  $("prevBtn").disabled = state.current === 0;
  $("nextBtn").textContent = state.current === n - 1 ? "Save & review" : "Save & next";

  let answered = 0, notAnswered = 0, marked = 0, notVisited = 0;
  const pal = $("palette");
  pal.innerHTML = "";
  state.order.forEach((item, i) => {
    const isAns = item.id in state.answers;
    const isMarked = state.marked.has(item.id);
    let cls = "";
    if (isMarked) { cls = isAns ? "marked answered" : "marked"; marked++; }
    else if (isAns) { cls = "answered"; }
    else if (state.visited.has(item.id)) { cls = "notanswered"; }
    if (isAns) answered++;
    else if (state.visited.has(item.id)) notAnswered++;
    else notVisited++;

    const b = document.createElement("button");
    b.type = "button";
    b.textContent = i + 1;
    b.className = "pal " + cls + (i === state.current ? " current" : "");
    b.setAttribute("aria-label", `Question ${i + 1}`);
    b.onclick = () => go(i);
    pal.appendChild(b);
  });
  $("cAnswered").textContent = answered;
  $("cNot").textContent = notAnswered;
  $("cMarked").textContent = marked;
  $("cNotVisited").textContent = notVisited;
  saveNav();
}

function go(i) {
  state.current = Math.max(0, Math.min(i, state.order.length - 1));
  render();
}

function choose(q, orig) {
  if (state.ended) return;
  state.answers[q.id] = orig;
  render();
  saveAnswers();
}

async function saveAnswers() {
  state.dirty = true;
  $("saveState").textContent = "Saving…";
  $("saveState").className = "savestate";
  try {
    await updateDoc(state.attemptRef, { answers: state.answers, lastSeen: serverTimestamp() });
    state.dirty = false;
    $("saveState").textContent = "All responses saved";
  } catch (e) {
    console.error(e);
    $("saveState").textContent = "Not saved. Retrying…";
    $("saveState").className = "savestate bad";
  }
}

function mergedStats() {
  const cur = state.proctor?.getStats() || {};
  const out = { ...state.prevStats };
  for (const [k, v] of Object.entries(cur)) out[k] = (out[k] || 0) + v;
  return out;
}

function heartbeat() {
  if (state.ended) return;
  const data = { lastSeen: serverTimestamp(), stats: mergedStats() };
  if (state.dirty) data.answers = state.answers;
  updateDoc(state.attemptRef, data).then(() => { state.dirty = false; }).catch(() => {});
}

$("prevBtn").onclick = () => go(state.current - 1);
$("nextBtn").onclick = () => {
  if (state.current < state.order.length - 1) go(state.current + 1);
  else confirmSubmit();
};
$("clearBtn").onclick = () => {
  const q = state.order[state.current];
  if (!(q.id in state.answers)) return;
  delete state.answers[q.id];
  render();
  saveAnswers();
};
$("markBtn").onclick = () => {
  const q = state.order[state.current];
  if (state.marked.has(q.id)) {
    state.marked.delete(q.id);
    render();
  } else {
    state.marked.add(q.id);
    if (state.current < state.order.length - 1) go(state.current + 1);
    else render();
  }
};
$("submitBtn").onclick = confirmSubmit;

function confirmSubmit() {
  const n = state.order.length;
  const answered = Object.keys(state.answers).length;
  const marked = state.order.filter((q) => state.marked.has(q.id)).length;
  modal({
    title: "Submit examination",
    text: "Once submitted, you cannot return to the examination or change your answers.",
    tone: "info",
    extra: `<table class="kv small">
      <tr><th>Total questions</th><td>${n}</td></tr>
      <tr><th>Answered</th><td>${answered}</td></tr>
      <tr><th>Not answered</th><td>${n - answered}</td></tr>
      <tr><th>Marked for review</th><td>${marked}</td></tr></table>`,
    actions: [
      { label: "Return to examination", onClick: closeModal },
      { label: "Submit", primary: true, onClick: () => { closeModal(); endExam("submitted", "Submitted by candidate"); } },
    ],
  });
}

function tickTimer() {
  const left = Math.max(0, state.deadline - now());
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  const s = Math.floor((left % 60000) / 1000);
  const pad = (x) => String(x).padStart(2, "0");
  $("timer").textContent = (h ? h + ":" : "") + pad(m) + ":" + pad(s);
  $("timerBox").classList.toggle("low", left < 5 * 60000);
  if (left <= 0 && !state.ended) endExam("submitted", "Time up");
}

function updateWarnings() {
  $("warnCount").textContent = state.warnings;
  $("warnBox").classList.toggle("hot", state.warnings > 0);
}

// ---------------------------------------------------------------- violations
async function onViolation(v) {
  if (state.ended || !state.running) return;
  const event = { type: v.type, severity: v.severity, message: v.message, at: serverTimestamp() };
  if (v.snapshot) event.snapshot = v.snapshot;
  if (v.detail) event.detail = v.detail;
  addDoc(collection(state.attemptRef, "events"), event).catch((e) => console.warn("event log failed", e));

  if (v.severity === "info") return;
  if (v.severity === "minor") return toast(v.message + " This has been recorded.");

  state.warnings++;
  updateWarnings();
  updateDoc(state.attemptRef, { warnings: state.warnings, lastSeen: serverTimestamp() }).catch(() => {});

  if (state.warnings >= state.config.maxWarnings) {
    return endExam("terminated", "Warning limit reached (last: " + v.type + ")");
  }
  const left = state.config.maxWarnings - state.warnings;
  modal({
    title: `Proctoring warning ${state.warnings} of ${state.config.maxWarnings}`,
    text: `${v.message} This incident has been recorded with a camera snapshot. ${left} more warning${left > 1 ? "s" : ""} will end your examination automatically.`,
    tone: "danger",
    actions: [{
      label: document.fullscreenElement ? "Continue examination" : "Return to full screen",
      primary: true,
      onClick: acknowledge,
    }],
  });
}

async function acknowledge() {
  if (!document.fullscreenElement) {
    try { await document.documentElement.requestFullscreen({ navigationUI: "hide" }); } catch {}
  }
  if (document.fullscreenElement) closeModal();
}

document.addEventListener("fullscreenchange", () => {
  if (state.running && !state.ended && !document.fullscreenElement && $("modal").classList.contains("hidden")) {
    modal({
      title: "Full-screen mode required",
      text: "The examination can only continue in full-screen mode.",
      tone: "warn",
      actions: [{ label: "Return to full screen", primary: true, onClick: acknowledge }],
    });
  }
});

window.addEventListener("beforeunload", (e) => {
  if (state.running && !state.ended) { e.preventDefault(); e.returnValue = ""; }
});

// ---------------------------------------------------------------- 4. submission
async function endExam(status, reason) {
  if (state.ended) return;
  state.ended = true;
  state.running = false;
  state.timers.forEach(clearInterval);
  const stats = mergedStats();
  state.proctor?.stop();
  loading(true, "Submitting your examination…");
  let saved = true;
  try {
    await updateDoc(state.attemptRef, {
      answers: state.answers,
      status,
      endReason: reason,
      warnings: state.warnings,
      stats,
      submittedAt: serverTimestamp(),
    });
  } catch (e) {
    console.error(e);
    saved = false;
  }
  try { localStorage.removeItem(navKey()); } catch {}
  loading(false);
  closeModal();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $("sessionBar").classList.add("hidden");
  showDone(status, { name: state.candidate.name, cnic: state.cnicDigits, saved, reason });
}

function showDone(status, { name, cnic, saved = true, reason = "" }) {
  state.proctor?.stop();
  show("screen-done", 4);
  const texts = {
    submitted: ["Submission received", "ok",
      "Your examination has been submitted successfully. Results will be communicated by the invigilation team."],
    terminated: ["Examination terminated", "bad",
      "Your examination was ended automatically because the permitted number of proctoring warnings was reached. Your responses up to that point were saved and the session will be reviewed."],
    expired: ["Time expired", "warn",
      "The time allowed for your examination has ended. Responses saved before the deadline have been recorded."],
  };
  const [title, tone, text] = texts[status] || texts.submitted;
  $("doneHead").className = "slip-head " + tone;
  $("doneTitle").textContent = title;
  $("doneText").textContent = text + (saved ? "" :
    " The final submission could not reach the server, but responses saved earlier are recorded. Please inform the invigilation team.");
  const ref = "IRT-" + (cnic || "").slice(-4) + "-" + (auth.currentUser?.uid || "").slice(0, 6).toUpperCase();
  const rows = [
    ["Candidate", name],
    ["CNIC", cnic ? fmtCnic(cnic) : "–"],
    ["Status", title + (reason === "Time up" ? " (time ended)" : "")],
    ["Recorded at", new Date().toLocaleString()],
    ["Reference no.", ref],
  ];
  const t = $("doneTable");
  t.innerHTML = "";
  for (const [k, v] of rows) {
    const tr = t.insertRow();
    const th = document.createElement("th");
    th.textContent = k;
    tr.appendChild(th);
    tr.insertCell().textContent = v;
  }
}

// ---------------------------------------------------------------- boot
(async function boot() {
  show("screen-signin", 1);
  if (!isConfigured) {
    $("configBanner").classList.remove("hidden");
    return;
  }
  try {
    await ensureUser();
    const cfg = await getDoc(doc(db, "config", "exam"));
    const c = normalizeConfig(cfg.data());
    $("examTitle").textContent = c.title;
    $("infoTitle").textContent = c.title;
    document.title = c.title;
    $("infoTime").textContent = c.durationMinutes + " min";
    $("infoWarn").textContent = c.maxWarnings;
    $("infoStatus").textContent = c.active ? "Open" : "Closed";
    $("infoStatus").className = c.active ? "on" : "off";
    const count = await getCountFromServer(collection(db, "questions"));
    $("infoQ").textContent = count.data().count;
  } catch (e) {
    console.warn("boot", e);
  }
})();
