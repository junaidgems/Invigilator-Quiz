# Invigilator Interview Exam: proctored MCQ test

A free, browser-based MCQ exam with live proctoring. Plain HTML, CSS and JS, hosted on **GitHub Pages**,
with **Firebase** (free Spark plan) as the database. There is no server to run.

- `index.html`: candidate side (sign in → system check → proctored exam → submit)
- `admin.html`: invigilation team (results, scores, violation evidence, questions, settings)

## What it detects

Eye and head tracking uses MediaPipe FaceLandmarker (478 face landmarks, iris position and
head pose), all running inside the candidate's browser. Before the exam, a 3-second **calibration**
records how the candidate's eyes look when facing the screen. Movement is then measured against that baseline.

| Event | Severity | Notes |
|---|---|---|
| Tab switch / other app / window loses focus | Warning | snapshot |
| Leaving full-screen | Warning | exam is blocked until full-screen is restored |
| No face in camera (3 s) | Warning | snapshot |
| More than one face (1.5 s) | Warning | snapshot |
| Camera turned off / disconnected | Warning | |
| Copy / cut / paste, PrintScreen | Warning | blocked |
| Developer tools opened | Warning | |
| Second display connected | Warning | Chrome/Edge |
| Portal opened in another tab | Warning | |
| Page reload / reopening the exam | Warning | answers and timer are kept |
| Repeated looking away (every 3 eye/head flags) | Warning | snapshot |
| Eyes off screen (2 s): sideways, down or up | Flag | snapshot plus gaze values |
| Head turned away (2 s) | Flag | snapshot plus head angle |
| Eyes closed (4 s) | Flag | snapshot |
| Talking / loud noise | Flag | |
| Mouse leaves window, shortcuts, right-click | Flag | blocked |
| Virtual camera (OBS, ManyCam, …) | Blocked at system check | |

**Warnings** count toward the limit you set (default 5). When the limit is reached, the exam ends automatically.
**Flags** are logged for review but do not end the exam on their own. Change severities and thresholds in `js/proctor.js` (`RULES`, `CFG`).

The admin report for each candidate includes the **reference photo** taken at the start, an **attention analysis**
(time with eyes off screen, head turned, eyes closed, no face, multiple faces), every violation with its snapshot,
and all of the candidate's answers. Snapshots enlarge when clicked.

Extra deterrents: the candidate's name and CNIC appear as a watermark behind every question, the Back button
and zoom are disabled, and the admin panel signs out after 30 minutes of inactivity.

Other protections:
- One attempt per CNIC. A second sign-in with the same CNIC from another browser is rejected.
- Correct answers are never sent to the candidate's browser. Scoring happens on the admin page.
- The timer is based on server time. Answers cannot be saved more than 2 minutes after the deadline.
- Candidates cannot read, edit or delete their own violation log.
- Questions (and optionally options) are shuffled per candidate.

## Setup (about 15 minutes)

### 1. Create the Firebase project
1. Open <https://console.firebase.google.com> → **Add project** (Google Analytics is not needed).
2. **Build → Firestore Database → Create database** → choose a location close to you (e.g. `asia-south1`) → *Start in production mode*.
3. **Build → Authentication → Get started → Sign-in method**, then enable:
   - **Anonymous** (used for candidates)
   - **Email/Password** (used for admins)
4. **Project settings (⚙) → General → Your apps → Web (`</>`)** → register an app (no hosting needed) → copy the `firebaseConfig` object.
5. Paste it into [`js/firebase-config.js`](js/firebase-config.js), replacing the placeholder values.

### 2. Security rules
**Firestore Database → Rules**: replace everything with the contents of [`firestore.rules`](firestore.rules) and click **Publish**.

### 3. Create an admin
1. **Authentication → Users → Add user**: enter an email and password.
2. Copy that user's **User UID**.
3. **Firestore Database → Data → Start collection** `admins` → Document ID = *the UID* → add any field (e.g. `name` = `Admin`) → Save.

### 4. Publish on GitHub Pages
1. Create a GitHub repository and upload all files in this folder (keep the folder structure).
2. Go to repo **Settings → Pages → Build and deployment → Source: Deploy from a branch**, choose `main` and `/ (root)`, then click Save.
3. After about a minute your site is live at `https://<username>.github.io/<repo>/`.
4. In Firebase: **Authentication → Settings → Authorized domains → Add domain** → `<username>.github.io`.

### 5. Prepare the exam
1. Open `https://<username>.github.io/<repo>/admin.html` and sign in.
2. **Questions** → upload `sample-questions.json` or your own file → **Replace all questions**.
3. **Settings** → set the title, duration and allowed warnings, tick **Exam is open** → Save.
4. Send candidates the main link: `https://<username>.github.io/<repo>/`.

Untick **Exam is open** when the session is over, so no new candidates can start.

## Question file formats

**JSON**:
```json
[
  { "question": "Question text?", "options": ["First", "Second", "Third", "Fourth"], "answer": "B" }
]
```
**CSV** (exported from Excel: *Save as → CSV UTF-8*). The first column is the question, the last column is the answer letter, and the columns in between are the options (2–8):
```
question,option A,option B,option C,option D,answer
"Question text?",First,Second,Third,Fourth,B
```

## Admin features
- Live results table: status, start time, time taken, score, warnings and flags; search and status filter.
- **View**: full proctoring timeline with webcam snapshots, plus every answer compared with the correct one.
- **Export CSV** of all results.
- **Delete** an attempt to let a candidate retake the exam (for example after a power cut).

## Candidate requirements
- A laptop or desktop with a webcam and microphone (phones are not supported because they lack a full-screen API).
- A current version of Chrome, Edge or Firefox.
- One monitor only. A second screen is detected in Chrome and Edge.

## Testing locally
Camera access needs `https` or `localhost`. Run this in the folder:
```
python -m http.server 8000
```
Then open <http://localhost:8000>. `localhost` is authorized in Firebase by default.

## Free-tier limits (Firebase Spark)
50,000 reads, 20,000 writes per day and 1 GiB storage. One candidate uses roughly 100–200 writes
(answers, heartbeats, violations), which is enough for **~100+ candidates per day**. Snapshots are small (~8 KB)
and capped at 40 per candidate.

## Honest limitations
Browser proctoring deters cheating and gathers evidence. It is not a locked-down computer. A technically
skilled person could use a second device out of camera view, or tamper with the page using developer tools
(the security rules still stop them from changing their identity, start time, deadline or violation log).
Review the snapshots and warnings of shortlisted candidates before final decisions. For high-stakes exams,
combine this with a live video call or an in-person invigilator.
