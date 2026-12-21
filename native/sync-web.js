#!/usr/bin/env node
// Copies the web app's static assets into native/www, which Capacitor bundles
// into the APK (android/app/src/main/assets/public via `cap sync`). The PWA
// at the repo root stays the single source of truth; run this (or
// `npm run cap:sync`) after any change there, before building the native app.
// sw.js is intentionally skipped — app.js's registration call is wrapped in
// .catch(), so its absence here is harmless, and a service worker has no
// useful role inside a Capacitor WebView.

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const WWW = path.resolve(__dirname, "www");

const FILES = ["index.html", "simulate.html", "manifest.webmanifest"];
const DIRS = ["css", "icons", "js"];

function copyFile(relPath) {
  const src = path.join(ROOT, relPath);
  const dest = path.join(WWW, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`copied ${relPath}`);
}

function copyDir(relPath) {
  const src = path.join(ROOT, relPath);
  const dest = path.join(WWW, relPath);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === "sw.js") continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.cpSync(srcPath, destPath, { recursive: true });
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
  console.log(`copied ${relPath}/`);
}

fs.rmSync(WWW, { recursive: true, force: true });
fs.mkdirSync(WWW, { recursive: true });

for (const f of FILES) copyFile(f);
for (const d of DIRS) copyDir(d);

console.log("sync-web: done");
