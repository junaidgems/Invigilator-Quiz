// Browser-side proctoring:
//  - Face + eye tracking (MediaPipe FaceLandmarker: 478 landmarks, iris, blendshapes, head pose)
//  - Microphone loudness
//  - Focus / tab / full-screen / clipboard / keyboard / mouse
//  - Developer tools, second screen, duplicate tabs, virtual cameras
const TASKS_VISION = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
const LANDMARK_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

// Tunable thresholds. Gaze/head values are measured relative to the calibration baseline.
export const CFG = {
  tickMs: 200,
  noFaceMs: 3000,
  multiFaceMs: 1500,
  gazeMs: 2000,        // eyes off-screen this long -> flag
  headMs: 2000,        // head turned this long -> flag
  eyesClosedMs: 4000,
  gazeSide: 0.32,      // blendshape units (0..1)
  gazeDown: 0.38,
  gazeUp: 0.32,
  headYaw: 25,         // degrees
  headPitch: 20,
  blink: 0.55,
  noiseRms: 0.08,
  maxSnapshots: 60,
  escalateAfter: 3,    // every N gaze/head flags = 1 warning
  devtoolsPx: 160,
};

const VIRTUAL_CAMERA = /virtual|obs|manycam|snap camera|xsplit|splitcam|youcam|e2esoft|chromacam|vcam/i;

// severity: "major" counts toward the warning limit, "minor" is logged and shown,
// "info" is logged silently.
export const RULES = {
  FOCUS_LOST:      { severity: "major", group: "focus", cooldown: 3000, snapshot: true,
                     message: "You left the examination window (switched tab or opened another application)." },
  FULLSCREEN_EXIT: { severity: "major", group: "focus", cooldown: 3000,
                     message: "You exited full-screen mode." },
  NO_FACE:         { severity: "major", cooldown: 10000, snapshot: true,
                     message: "Your face is not visible to the camera." },
  MULTIPLE_FACES:  { severity: "major", cooldown: 10000, snapshot: true,
                     message: "More than one person was detected in the camera." },
  CAMERA_OFF:      { severity: "major", cooldown: 10000,
                     message: "Your camera stopped or was disconnected." },
  COPY_PASTE:      { severity: "major", cooldown: 3000,
                     message: "Copy, cut and paste are not permitted." },
  SCREENSHOT:      { severity: "major", cooldown: 3000,
                     message: "Taking screenshots is not permitted." },
  PAGE_RELOAD:     { severity: "major", cooldown: 0,
                     message: "The examination page was reloaded or reopened." },
  DEVTOOLS:        { severity: "major", cooldown: 15000,
                     message: "Developer tools or a browser side panel was opened." },
  SECOND_SCREEN:   { severity: "major", cooldown: 30000,
                     message: "A second display was connected." },
  DUPLICATE_TAB:   { severity: "major", cooldown: 10000,
                     message: "The examination portal was opened in another tab or window." },
  REPEATED_GAZE:   { severity: "major", cooldown: 0, snapshot: true,
                     message: "Your eyes or head repeatedly moved away from the screen." },
  GAZE_AWAY:       { severity: "minor", group: "look", cooldown: 6000, snapshot: true, escalate: "REPEATED_GAZE",
                     message: "Your eyes moved away from the screen." },
  HEAD_TURNED:     { severity: "minor", group: "look", cooldown: 6000, snapshot: true, escalate: "REPEATED_GAZE",
                     message: "Your head turned away from the screen." },
  EYES_CLOSED:     { severity: "minor", cooldown: 15000, snapshot: true,
                     message: "Your eyes were closed or hidden for a long time." },
  NOISE:           { severity: "minor", cooldown: 15000,
                     message: "Talking or loud sound was detected." },
  MOUSE_LEFT:      { severity: "minor", cooldown: 10000,
                     message: "The mouse pointer left the examination window." },
  SHORTCUT:        { severity: "minor", cooldown: 3000,
                     message: "Keyboard shortcuts are disabled during the examination." },
  RIGHT_CLICK:     { severity: "minor", cooldown: 3000,
                     message: "Right-click is disabled during the examination." },
  START_PHOTO:     { severity: "info", cooldown: 0, snapshot: true, forceSnapshot: true,
                     message: "Reference photo taken at the start of the examination." },
};

async function createLandmarker() {
  const { FaceLandmarker, FilesetResolver } = await import(`${TASKS_VISION}/vision_bundle.mjs`);
  const fileset = await FilesetResolver.forVisionTasks(`${TASKS_VISION}/wasm`);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: LANDMARK_MODEL, delegate },
    runningMode: "VIDEO",
    numFaces: 2,
    minFaceDetectionConfidence: 0.6,
    minFacePresenceConfidence: 0.6,
    minTrackingConfidence: 0.5,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  try {
    return await FaceLandmarker.createFromOptions(fileset, options("GPU"));
  } catch {
    return await FaceLandmarker.createFromOptions(fileset, options("CPU"));
  }
}

const median = (arr) => {
  const s = arr.slice().sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Proctor {
  constructor({ video, onViolation, onFaceStatus, onLevel }) {
    this.video = video;
    this.onViolation = onViolation || (() => {});
    this.onFaceStatus = onFaceStatus || (() => {});
    this.onLevel = onLevel || (() => {});
    this.active = false;
    this.since = {};
    this.lastRaised = {};
    this.snapshots = 0;
    this.escalations = 0;
    this.handlers = [];
    this.lastTs = 0;
    this.lastTick = 0;
    this.baseline = { h: 0, v: 0, yaw: 0, pitch: 0 };
    this.stats = { examSec: 0, noFaceSec: 0, multiFaceSec: 0, gazeAwaySec: 0, headAwaySec: 0, eyesClosedSec: 0 };
  }

  async init() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    const track = this.stream.getVideoTracks()[0];
    if (track && VIRTUAL_CAMERA.test(track.label)) {
      this.stream.getTracks().forEach((t) => t.stop());
      const err = new Error(`Virtual camera software is not allowed ("${track.label}"). Use your laptop's built-in or a USB webcam.`);
      err.name = "VirtualCamera";
      throw err;
    }
    this.cameraLabel = track?.label || "";
    this.video.srcObject = this.stream;
    await this.video.play().catch(() => {});
    track?.addEventListener("ended", () => this.raise("CAMERA_OFF"));
    this.setupAudio();
    this.landmarker = await createLandmarker();
    this.faceTimer = setInterval(() => this.tickFace(), CFG.tickMs);
  }

  setupAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new Ctx();
      const src = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 1024;
      src.connect(this.analyser);
      this.buf = new Float32Array(this.analyser.fftSize);
      this.audioTimer = setInterval(() => this.tickAudio(), 250);
    } catch (e) {
      console.warn("Audio monitoring unavailable", e);
    }
  }

  tickAudio() {
    if (!this.analyser) return;
    if (this.audioCtx.state === "suspended") this.audioCtx.resume().catch(() => {});
    this.analyser.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
    const rms = Math.sqrt(sum / this.buf.length);
    this.onLevel(Math.min(1, rms * 8));
    this.hold("noise", rms > CFG.noiseRms, 1500, "NOISE");
  }

  // Turn a FaceLandmarker result into faces / gaze / head-pose numbers.
  analyse(result) {
    const faces = result.faceLandmarks?.length || 0;
    if (faces !== 1) return { faces };
    const b = {};
    for (const c of result.faceBlendshapes?.[0]?.categories || []) b[c.categoryName] = c.score;
    const g = (k) => b[k] || 0;
    const blink = (g("eyeBlinkLeft") + g("eyeBlinkRight")) / 2;
    const h = (g("eyeLookOutLeft") + g("eyeLookInRight") - g("eyeLookInLeft") - g("eyeLookOutRight")) / 2;
    const v = (g("eyeLookUpLeft") + g("eyeLookUpRight") - g("eyeLookDownLeft") - g("eyeLookDownRight")) / 2;
    let yaw = 0, pitch = 0;
    const m = result.facialTransformationMatrixes?.[0]?.data;
    if (m) {
      const R = (r, c) => m[c * 4 + r]; // column-major 4x4
      yaw = (Math.atan2(R(0, 2), R(2, 2)) * 180) / Math.PI;
      pitch = (Math.asin(Math.max(-1, Math.min(1, -R(1, 2)))) * 180) / Math.PI;
    }
    return { faces, blink, h, v, yaw, pitch };
  }

  classify(a) {
    if (!a.faces) return { state: "none" };
    if (a.faces > 1) return { state: "multiple" };
    const b = this.baseline;
    const dh = a.h - b.h, dv = a.v - b.v, dyaw = a.yaw - b.yaw, dpitch = a.pitch - b.pitch;
    const head = Math.abs(dyaw) > CFG.headYaw || Math.abs(dpitch) > CFG.headPitch;
    const closed = a.blink > CFG.blink;
    const gaze = !closed && (Math.abs(dh) > CFG.gazeSide || dv < -CFG.gazeDown || dv > CFG.gazeUp);
    let dir = "";
    if (gaze) dir = dv < -CFG.gazeDown ? "down" : dv > CFG.gazeUp ? "up" : "sideways";
    const detail =
      `eyes ${dir || "centre"} (h ${dh.toFixed(2)}, v ${dv.toFixed(2)}), ` +
      `head yaw ${dyaw.toFixed(0)}°, pitch ${dpitch.toFixed(0)}°`;
    const state = head ? "head" : closed ? "eyes" : gaze ? "gaze" : "ok";
    return { state, detail };
  }

  tickFace() {
    const now = Date.now();
    const dt = this.lastTick ? Math.min(now - this.lastTick, 1000) / 1000 : 0;
    this.lastTick = now;

    const track = this.stream?.getVideoTracks()[0];
    if (!track || track.readyState !== "live" || track.muted) {
      this.onFaceStatus({ state: "camera", faces: 0 });
      this.hold("cam", true, 2000, "CAMERA_OFF");
      return;
    }
    this.hold("cam", false);
    if (!this.landmarker || this.video.readyState < 2) return;

    let ts = performance.now();
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    this.lastTs = ts;
    let result;
    try {
      result = this.landmarker.detectForVideo(this.video, ts);
    } catch {
      return;
    }
    const a = this.analyse(result);
    if (this.calSamples && a.faces === 1) this.calSamples.push(a);
    const { state, detail } = this.classify(a);

    if (this.active) {
      const s = this.stats;
      s.examSec += dt;
      if (state === "none") s.noFaceSec += dt;
      if (state === "multiple") s.multiFaceSec += dt;
      if (state === "gaze") s.gazeAwaySec += dt;
      if (state === "head") s.headAwaySec += dt;
      if (state === "eyes") s.eyesClosedSec += dt;
    }

    this.onFaceStatus({ state, faces: a.faces });
    this.hold("none", state === "none", CFG.noFaceMs, "NO_FACE");
    this.hold("multi", state === "multiple", CFG.multiFaceMs, "MULTIPLE_FACES");
    this.hold("head", state === "head", CFG.headMs, "HEAD_TURNED", detail);
    this.hold("gaze", state === "gaze", CFG.gazeMs, "GAZE_AWAY", detail);
    this.hold("eyes", state === "eyes", CFG.eyesClosedMs, "EYES_CLOSED");
  }

  // Record where the candidate looks while facing the screen centre.
  async calibrate(ms = 3000) {
    this.calSamples = [];
    await sleep(ms);
    const s = this.calSamples;
    this.calSamples = null;
    if (s.length < 5) throw new Error("Your face was not clearly visible during calibration. Sit facing the camera and try again.");
    const base = {
      h: median(s.map((x) => x.h)),
      v: median(s.map((x) => x.v)),
      yaw: median(s.map((x) => x.yaw)),
      pitch: median(s.map((x) => x.pitch)),
    };
    if (Math.abs(base.yaw) > 30 || Math.abs(base.pitch) > 30) {
      throw new Error("Please sit straight, facing the screen and camera, then calibrate again.");
    }
    this.baseline = base;
    return base;
  }

  hold(key, cond, ms, type, detail) {
    if (!cond) {
      delete this.since[key];
      return;
    }
    const now = Date.now();
    this.since[key] ??= now;
    if (now - this.since[key] >= ms) this.raise(type, detail);
  }

  raise(type, detail = "") {
    if (!this.active) return;
    const rule = RULES[type];
    if (!rule) return;
    const group = rule.group || type;
    const now = Date.now();
    if (now - (this.lastRaised[group] || 0) < rule.cooldown) return;
    this.lastRaised[group] = now;

    let snapshot = null;
    if (rule.snapshot && (rule.forceSnapshot || this.snapshots < CFG.maxSnapshots)) {
      snapshot = this.snapshot(rule.forceSnapshot ? 320 : 192);
      if (snapshot && !rule.forceSnapshot) this.snapshots++;
    }
    this.onViolation({ type, severity: rule.severity, message: rule.message, snapshot, detail: String(detail).slice(0, 280) });

    if (rule.escalate) {
      this.escalations++;
      if (this.escalations % CFG.escalateAfter === 0) {
        this.raise(rule.escalate, `${CFG.escalateAfter} look-away flags`);
      }
    }
  }

  snapshot(width = 192) {
    try {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = Math.round((width * 3) / 4);
      c.getContext("2d").drawImage(this.video, 0, 0, c.width, c.height);
      return c.toDataURL("image/jpeg", 0.65);
    } catch {
      return null;
    }
  }

  getStats() {
    const out = {};
    for (const [k, v] of Object.entries(this.stats)) out[k] = Math.round(v);
    return out;
  }

  start() {
    this.active = true;
    const on = (target, ev, fn, opts) => {
      target.addEventListener(ev, fn, opts);
      this.handlers.push([target, ev, fn, opts]);
    };

    on(document, "visibilitychange", () => { if (document.hidden) this.raise("FOCUS_LOST"); });
    on(window, "blur", () => this.raise("FOCUS_LOST"));
    on(document, "fullscreenchange", () => { if (!document.fullscreenElement) this.raise("FULLSCREEN_EXIT"); });
    for (const ev of ["copy", "cut", "paste"]) {
      on(document, ev, (e) => { e.preventDefault(); this.raise("COPY_PASTE"); });
    }
    on(document, "contextmenu", (e) => { e.preventDefault(); this.raise("RIGHT_CLICK"); });
    on(document, "dragstart", (e) => e.preventDefault());
    on(document, "selectstart", (e) => e.preventDefault());
    on(document.documentElement, "mouseleave", () => this.raise("MOUSE_LEFT"));
    on(window, "wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
    on(document, "keydown", (e) => this.onKey(e), true);
    on(document, "keyup", (e) => {
      if (e.key === "PrintScreen") {
        this.raise("SCREENSHOT");
        navigator.clipboard?.writeText?.("").catch(() => {});
      }
    }, true);

    // Block the browser Back button.
    history.pushState(null, "", location.href);
    on(window, "popstate", () => history.pushState(null, "", location.href));

    // Developer tools (docked) and second screen.
    const measure = () => ({
      w: window.outerWidth - window.innerWidth,
      h: window.outerHeight - window.innerHeight,
      dpr: window.devicePixelRatio,
    });
    this.frame = measure();
    this.envTimer = setInterval(() => {
      const m = measure();
      if (m.dpr !== this.frame.dpr) { this.frame = m; return; }
      const dw = m.w - this.frame.w, dh = m.h - this.frame.h;
      if (document.fullscreenElement && (dw > CFG.devtoolsPx || dh > CFG.devtoolsPx)) {
        this.raise("DEVTOOLS", `window shrank by ${dw}x${dh}px`);
      }
      if (window.screen.isExtended === true) this.raise("SECOND_SCREEN");
    }, 1500);

    // Another tab of the portal open at the same time.
    if ("BroadcastChannel" in window) {
      this.tabId = Math.random().toString(36).slice(2);
      this.bc = new BroadcastChannel("irt-exam");
      this.bc.onmessage = (e) => {
        if (e.data?.tab === this.tabId) return;
        this.raise("DUPLICATE_TAB");
        if (e.data?.type === "hello") this.bc.postMessage({ type: "here", tab: this.tabId });
      };
      this.bc.postMessage({ type: "hello", tab: this.tabId });
    }
    navigator.clipboard?.writeText?.("").catch(() => {});
  }

  onKey(e) {
    const k = (e.key || "").toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && ["+", "-", "=", "0"].includes(k)) { e.preventDefault(); return; } // zoom
    if (mod && ["c", "v", "x"].includes(k)) {
      e.preventDefault();
      this.raise("COPY_PASTE");
      return;
    }
    const blocked =
      (mod && k.length === 1 && "apsufgrtnjiokhldbe".includes(k)) ||
      ["f1", "f3", "f5", "f6", "f7", "f11", "f12", "printscreen", "contextmenu"].includes(k) ||
      (e.altKey && ["arrowleft", "arrowright", "home"].includes(k));
    if (blocked) {
      e.preventDefault();
      e.stopPropagation();
      this.raise(k === "printscreen" ? "SCREENSHOT" : "SHORTCUT");
    }
  }

  stop() {
    this.active = false;
    for (const [t, ev, fn, opts] of this.handlers) t.removeEventListener(ev, fn, opts);
    this.handlers = [];
    clearInterval(this.faceTimer);
    clearInterval(this.audioTimer);
    clearInterval(this.envTimer);
    this.bc?.close();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.audioCtx?.close().catch(() => {});
    try { this.landmarker?.close(); } catch {}
  }
}
