// Firebase project config. This is NOT a secret and is safe to commit to GitHub.
// Data is protected by the Firestore security rules in firestore.rules.
// Keep the SDK version (10.12.2) the same in every file.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export const firebaseConfig = {
  apiKey: "AIzaSyAFHcJZDa4dAgRHesEy9PLikt2opLhXVjI",
  authDomain: "invigilator-quiz.firebaseapp.com",
  projectId: "invigilator-quiz",
  storageBucket: "invigilator-quiz.firebasestorage.app",
  messagingSenderId: "1051161402607",
  appId: "1:1051161402607:web:4b795c6b09e1b8a8284f1a",
};

export const isConfigured = !firebaseConfig.apiKey.startsWith("PASTE");

// Candidate and admin pages use separate app instances so their logins never mix.
export function getFirebase(name) {
  const app = name ? initializeApp(firebaseConfig, name) : initializeApp(firebaseConfig);
  return { app, auth: getAuth(app), db: getFirestore(app) };
}
