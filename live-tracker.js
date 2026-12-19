/******************************************************************************
 * SHREE OM CONSTRUCTION — live-tracker.js
 * Loaded by the attendance index.html with ONE line, after its own <script>:
 *     <script src="live-tracker.js"></script>
 *
 * It does not change attendance. It only watches the two values your
 * attendance page already saves after every Clock In / Clock Out:
 *     localStorage "soc_tracking_active" = "1" (Clock In) / "0" (Clock Out)
 *     localStorage "soc_tracking_user"   = employee name
 *
 * After Clock In  → tells the employee, asks location permission, starts
 *                   recording every 1–2 min, turns the camera off.
 * After Clock Out → saves the last location, stops completely.
 * Page reload     → resumes only if the sheet says that employee is still
 *                   clocked in (today) for the same session.
 ******************************************************************************/
(function () {
  "use strict";

  // ======================= SETTINGS =======================
  // Uses the attendance page's WEB_APP_URL automatically (same Apps Script).
  var URL_FALLBACK = "https://script.google.com/macros/s/AKfycbx2UMkNzGlG5Os70-OJZGqGqRMbu0nAoinr8Sh-HKTEJ3vCJrGrwFTZWe8yA4Rhonpn/exec";
  var TICK_MS = 60000;        // check every 1 minute
  var HEARTBEAT_MS = 120000;  // standing still: save at least every 2 minutes
  var MOVE_M = 15;            // moved more than this → save at the next 1-minute tick
  var MAX_ACC_M = 150;        // ignore very inaccurate GPS fixes
  var TURN_CAMERA_OFF = true; // camera off while tracking (saves battery)
  // ========================================================

  var API = (typeof WEB_APP_URL !== "undefined" && WEB_APP_URL) ? WEB_APP_URL : URL_FALLBACK;
  var K_SESSION = "soc_lt_session", K_QUEUE = "soc_lt_queue", K_PENDING_OUT = "soc_lt_pending_logout";

  var session = null;          // {name, sessionId, date, clockIn, consented}
  var watchId = null, tickTimer = null, camTimer = null, wakeLock = null;
  var lastFix = null, lastQueued = null, flushing = false, savedCount = 0;
  var clockOutMode = false;    // camera allowed (employee tapped Clock Out, or ?emp= link)
  var lastPair = "", busy = false;

  // ---------------- small helpers ----------------
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function raw(k) { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } }
  function keyOf(s) { return String(s || "").replace(/\s+/g, " ").trim().toLowerCase(); }
  function nice(s) { return String(s || "").replace(/\s+/g, " ").trim(); }
  function hhmm(ts) { return new Date(ts).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true }); }
  function esc(s) { var d = document.createElement("div"); d.textContent = s == null ? "" : String(s); return d.innerHTML; }
  function distM(a, b) {
    var R = 6371000, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
    var x = Math.sin(dLa / 2) * Math.sin(dLa / 2) + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function apiGet(params) {
    params.t = Date.now();
    var qs = Object.keys(params).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); }).join("&");
    return fetch(API + "?" + qs, { cache: "no-store" }).then(function (r) { return r.json(); });
  }
  function apiPost(body) {
    return fetch(API, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); });
  }
  function getPos(opts) { return new Promise(function (res, rej) { navigator.geolocation.getCurrentPosition(res, rej, opts); }); }
  function geoErr(err) {
    if (err && err.code === 1) return "Location permission is blocked. Allow it: tap 🔒 next to the address → Permissions → Location → Allow, then reload this page. (iPhone: Settings → Privacy → Location Services → Safari Websites → While Using.)";
    if (err && err.code === 2) return "Location is unavailable. Turn ON your phone's Location / GPS.";
    if (err && err.code === 3) return "Location took too long. Move near a window or outside and try again.";
    return "Could not get your location.";
  }

  // ---------------- UI (banner + notice) ----------------
  var css = document.createElement("style");
  css.textContent =
    "#ltBar{position:fixed;left:0;right:0;bottom:0;z-index:9999;background:#14532d;color:#fff;padding:10px 12px;font:600 13px 'Segoe UI',Arial,sans-serif;display:none;box-shadow:0 -4px 14px rgba(0,0,0,.25)}" +
    "#ltBar .row{max-width:520px;margin:0 auto;display:flex;align-items:center;gap:10px}" +
    "#ltBar .dot{width:12px;height:12px;border-radius:50%;background:#4ade80;flex:0 0 auto;animation:ltp 1.4s infinite}" +
    "#ltBar.paused{background:#92400e}#ltBar.paused .dot{background:#fbbf24;animation:none}" +
    "#ltBar.off{background:#334155}#ltBar.off .dot{background:#94a3b8;animation:none}" +
    "#ltBar .txt{flex:1;text-align:left;line-height:1.35}#ltBar small{display:block;font-weight:400;opacity:.9;font-size:11px}" +
    "#ltBar button{border:none;border-radius:8px;padding:9px 12px;font-weight:800;font-size:13px;cursor:pointer;background:#fff;color:#14532d;white-space:nowrap}" +
    "@keyframes ltp{0%{box-shadow:0 0 0 0 rgba(74,222,128,.7)}70%{box-shadow:0 0 0 10px rgba(74,222,128,0)}100%{box-shadow:0 0 0 0 rgba(74,222,128,0)}}" +
    "#ltModal{position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,.6);display:none;align-items:center;justify-content:center;padding:16px}" +
    "#ltModal .box{background:#fff;border-radius:14px;max-width:400px;width:100%;padding:20px;text-align:left;font:14px 'Segoe UI',Arial,sans-serif;color:#1e293b;box-shadow:0 10px 30px rgba(0,0,0,.3)}" +
    "#ltModal h3{margin:0 0 8px;color:#1a365d;font-size:17px}#ltModal ul{padding-left:18px;margin:8px 0;line-height:1.5}" +
    "#ltModal .err{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:8px;padding:8px;margin-top:8px;display:none;font-size:13px}" +
    "#ltModal .btns{display:flex;gap:8px;margin-top:14px}#ltModal button{flex:1;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:14px;cursor:pointer}" +
    "#ltAllow{background:#16a34a;color:#fff}#ltLater{background:#e2e8f0;color:#0f172a}" +
    "#ltCamOff{position:absolute;inset:0;z-index:3;display:none;align-items:center;justify-content:center;text-align:center;padding:16px;color:#e2e8f0;font:600 13px 'Segoe UI',Arial,sans-serif;background:#0f172a}" +
    "body.lt-pad{padding-bottom:84px}";
  document.head.appendChild(css);

  var bar = document.createElement("div");
  bar.id = "ltBar";
  bar.innerHTML = '<div class="row"><span class="dot"></span><div class="txt"><span id="ltTitle"></span><small id="ltSub"></small></div><button type="button" id="ltBtn">Clock Out</button></div>';
  document.body.appendChild(bar);

  var modal = document.createElement("div");
  modal.id = "ltModal";
  modal.innerHTML = '<div class="box"><h3>📍 Work-hours location tracking</h3>' +
    '<div id="ltWho"></div><ul>' +
    '<li>Your location is recorded about every <b>1–2 minutes</b>, only from your <b>Clock In</b> until your <b>Clock Out</b>.</li>' +
    '<li>It stops automatically when you Clock Out.</li>' +
    '<li>Your route is visible to Shree Om Construction management.</li>' +
    '<li>Keep this page open during work. A green bar at the bottom shows tracking is ON.</li></ul>' +
    '<div id="ltErr" class="err"></div>' +
    '<div class="btns"><button type="button" id="ltLater">Not now</button><button type="button" id="ltAllow">Allow &amp; Start</button></div></div>';
  document.body.appendChild(modal);

  var camWrap = document.querySelector(".camera-wrapper");
  var camOff = document.createElement("div");
  camOff.id = "ltCamOff";
  camOff.innerHTML = "📷 Camera is off to save battery while location tracking runs.<br><br>Tap <b>Clock Out</b> in the green bar when your work is finished.";
  if (camWrap) camWrap.appendChild(camOff);

  var pendingStatus = null;   // status waiting for consent

  function showBar(state, title, sub, btnText) {
    bar.className = state === "on" ? "" : state;
    bar.style.display = "block";
    document.body.classList.add("lt-pad");
    document.getElementById("ltTitle").textContent = title;
    document.getElementById("ltSub").textContent = sub || "";
    var b = document.getElementById("ltBtn");
    b.style.display = btnText ? "inline-block" : "none";
    b.textContent = btnText || "";
  }
  function hideBar() { bar.style.display = "none"; document.body.classList.remove("lt-pad"); }
  function refreshBar() {
    if (!session || watchId === null) return;
    var q = lsGet(K_QUEUE, []).length;
    var sub = "Since Clock In " + session.clockIn + " · last saved " + (lastQueued ? hhmm(lastQueued.ts) : "—") +
      (q ? " · " + q + " waiting for internet" : "");
    showBar(bar.className === "paused" ? "paused" : "on", "Location tracking ON — " + nice(session.name), sub, clockOutMode ? "" : "Clock Out");
  }

  // ---------------- camera control ----------------
  function attendanceBusy() { try { return typeof isProcessing !== "undefined" && isProcessing; } catch (e) { return false; } }
  function cameraOffIfAllowed() {
    if (!TURN_CAMERA_OFF || !session || watchId === null || clockOutMode || attendanceBusy()) return;
    var v = document.getElementById("video");
    if (v && v.srcObject) {
      try { v.srcObject.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      v.srcObject = null;
    }
    camOff.style.display = "flex";
  }
  function cameraOnForClockOut(keepName) {
    clockOutMode = true;
    camOff.style.display = "none";
    var v = document.getElementById("video");
    try { if (typeof startCamera === "function" && !(v && v.srcObject)) startCamera(); } catch (e) {}
    var sel = document.getElementById("employeeName");
    if (sel && !keepName) sel.value = "";
    try { if (typeof showStatus === "function") showStatus(keepName ? "📷 Starting camera for face check..." : "📷 Camera ready. Select your name to Clock Out.", "#2563eb"); } catch (e) {}
    window.scrollTo({ top: 0, behavior: "smooth" });
    refreshBar();
  }
  function whenVideoReady(cb) {
    var t0 = Date.now();
    (function wait() {
      var v = document.getElementById("video");
      if (v && v.srcObject && v.readyState >= 2) return setTimeout(cb, 800);   // short delay for exposure
      if (Date.now() - t0 > 10000) return cb();
      setTimeout(wait, 200);
    })();
  }
  // If the employee selects a name while the camera is off, start the camera first,
  // then run the attendance page's own onEmployeeSelected() (face check unchanged).
  document.addEventListener("change", function (e) {
    var t = e.target;
    if (!t || t.id !== "employeeName" || !t.value || !session || watchId === null || clockOutMode) return;
    var v = document.getElementById("video");
    if (v && v.srcObject) return;
    e.stopPropagation();
    var chosen = t.value;
    cameraOnForClockOut(true);
    whenVideoReady(function () {
      t.value = chosen;
      try { if (typeof onEmployeeSelected === "function") onEmployeeSelected(); } catch (err) {}
    });
  }, true);
  document.getElementById("ltBtn").addEventListener("click", function () {
    if (!session) { if (pendingStatus) openConsent(pendingStatus); return; }
    cameraOnForClockOut();
  });

  // ---------------- consent / permission ----------------
  function openConsent(st) {
    pendingStatus = st;
    document.getElementById("ltWho").innerHTML = "<b>" + esc(nice(st.name)) + "</b> — Clock In " + esc(st.clockIn);
    document.getElementById("ltErr").style.display = "none";
    modal.style.display = "flex";
  }
  document.getElementById("ltLater").addEventListener("click", function () {
    modal.style.display = "none";
    showBar("off", "Location tracking is not running", "Tap Start to begin. Your manager will see Clock In only.", "Start");
  });
  document.getElementById("ltAllow").addEventListener("click", function () {
    var st = pendingStatus; if (!st) return;
    var errBox = document.getElementById("ltErr");
    if (!window.isSecureContext || !navigator.geolocation) {
      errBox.textContent = "Location needs a secure (https) page and a browser with GPS support."; errBox.style.display = "block"; return;
    }
    var btn = this; btn.disabled = true; btn.textContent = "Getting location...";
    getPos({ enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }).then(function (pos) {
      modal.style.display = "none";
      startTracking(st, true);
      onFix(pos);
      queuePoint(lastFix);
    }).catch(function (err) {
      errBox.textContent = geoErr(err); errBox.style.display = "block";
      showBar("paused", "Location tracking could not start", geoErr(err), "Start");
    }).then(function () { btn.disabled = false; btn.textContent = "Allow & Start"; });
  });

  // ---------------- tracking ----------------
  function startTracking(st, consented) {
    stopWatch();
    pendingStatus = null;
    session = { name: st.name, sessionId: st.sessionId, date: st.date, clockIn: st.clockIn, consented: !!consented };
    lsSet(K_SESSION, session);
    savedCount = 0;
    watchId = navigator.geolocation.watchPosition(onFix, onWatchErr, { enableHighAccuracy: true, maximumAge: 15000, timeout: 60000 });
    tickTimer = setInterval(tick, TICK_MS);
    camTimer = setInterval(cameraOffIfAllowed, 2000);
    requestWakeLock();
    refreshBar();
    cameraOffIfAllowed();
    flushQueue();
  }

  function stopWatch() {
    if (watchId !== null) { try { navigator.geolocation.clearWatch(watchId); } catch (e) {} watchId = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (camTimer) { clearInterval(camTimer); camTimer = null; }
    releaseWakeLock();
  }

  function onFix(pos) {
    var c = pos.coords;
    lastFix = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, ts: Date.now() };
    if (bar.className === "paused" && session) bar.className = "";
  }
  function onWatchErr(err) {
    if (!session) return;
    if (err.code === 1) showBar("paused", "Tracking paused — location permission turned off", geoErr(err), clockOutMode ? "" : "Clock Out");
    else if (err.code === 2) showBar("paused", "Tracking paused — no GPS signal", "Turn ON Location / GPS.", clockOutMode ? "" : "Clock Out");
  }

  function tick() {
    if (!session) return;
    var now = Date.now();
    if (lastFix && now - lastFix.ts < 120000 && lastFix.acc <= MAX_ACC_M) {
      var moved = lastQueued ? distM(lastQueued, lastFix) : Infinity;
      var since = lastQueued ? now - lastQueued.ts : Infinity;
      if (moved >= MOVE_M || since >= HEARTBEAT_MS) queuePoint(lastFix);
    } else if (!lastFix || now - lastFix.ts >= 180000) {
      showBar("paused", "Waiting for GPS…", "Keep this page open. Location will resume automatically.", clockOutMode ? "" : "Clock Out");
    }
    flushQueue();
    refreshBar();
  }

  function queuePoint(f) {
    if (!f || !session) return;
    var q = lsGet(K_QUEUE, []);
    q.push({ lat: +f.lat.toFixed(7), lng: +f.lng.toFixed(7), acc: Math.round(f.acc || 0), ts: f.ts });
    lsSet(K_QUEUE, q.slice(-3000));
    lastQueued = { lat: f.lat, lng: f.lng, ts: f.ts };
    flushQueue();
  }

  function flushQueue() {
    if (flushing || !session) return Promise.resolve();
    var q = lsGet(K_QUEUE, []);
    if (!q.length) return Promise.resolve();
    flushing = true;
    var batch = q.slice(0, 200), s = session;
    return apiPost({ action: "liveTracking", name: s.name, sessionId: s.sessionId, points: batch }).then(function (r) {
      if (!r || !r.ok) return;
      lsSet(K_QUEUE, lsGet(K_QUEUE, []).slice(batch.length));
      savedCount += r.saved || 0;
      if (r.stop) {
        flushing = false;
        if (r.reason === "closed") return finishClockOut();
        endLocal(r.reason === "stale" ? "Your Clock In is older than today. Please Clock Out and Clock In again." : "Tracking stopped (not clocked in).");
        return;
      }
      if (lsGet(K_QUEUE, []).length) setTimeout(flushQueue, 400);
    }).catch(function () { /* offline: kept in queue */ }).then(function () { flushing = false; refreshBar(); });
  }

  // ---------------- Clock Out ----------------
  function finishClockOut() {
    if (!session) return Promise.resolve();
    var s = session;
    stopWatch();
    showBar("off", "Saving your last location…", nice(s.name), "");
    return getPos({ enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }).then(function (p) {
      return { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, ts: Date.now() };
    }).catch(function () { return lastFix; }).then(function (fin) {
      var body = { action: "liveTracking", name: s.name, sessionId: s.sessionId, points: lsGet(K_QUEUE, []), logout: fin || { ts: Date.now() } };
      lsSet(K_PENDING_OUT, { body: body, tries: 0 });
      lsDel(K_QUEUE); lsDel(K_SESSION);
      session = null; lastFix = null; lastQueued = null; clockOutMode = false;
      camOff.style.display = "none";
      return sendPendingLogout().then(function (done) {
        showBar("off", done ? "Location tracking stopped" : "Location tracking stopped on this phone",
          done ? "Last location saved. Nothing more is recorded." : "Last location will upload when internet is back.", "");
        setTimeout(hideBar, 15000);
      });
    });
  }

  function sendPendingLogout() {
    var p = lsGet(K_PENDING_OUT, null);
    if (!p) return Promise.resolve(true);
    return apiPost(p.body).then(function (r) {
      if (r && r.ok && !r.stillOpen) { lsDel(K_PENDING_OUT); return true; }
      if (r && r.ok && r.stillOpen) {            // Clock Out not in the sheet yet: retry a few times
        p.tries = (p.tries || 0) + 1;
        if (p.tries >= 10) { lsDel(K_PENDING_OUT); return true; }
        lsSet(K_PENDING_OUT, p);
      }
      return false;
    }).catch(function () { return false; });
  }

  function endLocal(text) {
    stopWatch();
    session = null; lsDel(K_SESSION); lsDel(K_QUEUE);
    clockOutMode = false; camOff.style.display = "none";
    try { if (typeof startCamera === "function") { var v = document.getElementById("video"); if (v && !v.srcObject) startCamera(); } } catch (e) {}
    showBar("off", "Location tracking is off", text, "");
    setTimeout(hideBar, 15000);
  }

  // ---------------- react to attendance Clock In / Clock Out ----------------
  function onClockIn(name) {
    if (busy) return;
    clockOutMode = false;                      // Clock In finished: camera may switch off once tracking runs
    if (session && keyOf(session.name) === keyOf(name) && watchId !== null) return;   // already tracking
    busy = true;
    if (session) endLocal("Another employee clocked in on this device.");
    // give the attendance POST a moment, then confirm with the sheet
    setTimeout(function () {
      apiGet({ action: "getTrackStatus", name: name }).then(function (st) {
        if (st && st.ok && st.clockedIn && st.trackable) openConsent(st);
      }).catch(function () {}).then(function () { busy = false; });
    }, 1500);
  }

  function onClockOut(name) {
    if (session && keyOf(session.name) === keyOf(name)) finishClockOut();
  }

  function pollAttendance() {
    var pair = raw("soc_tracking_active") + "|" + raw("soc_tracking_user");
    if (pair === lastPair) return;
    lastPair = pair;
    var active = raw("soc_tracking_active"), user = raw("soc_tracking_user");
    if (!user) return;
    if (active === "1") onClockIn(user);
    else if (active === "0") onClockOut(user);
  }

  // ---------------- resume after reload ----------------
  function resume() {
    lastPair = raw("soc_tracking_active") + "|" + raw("soc_tracking_user");
    if (new URLSearchParams(location.search).get("emp")) clockOutMode = true;   // ?emp= link runs attendance at once: keep camera

    sendPendingLogout();
    var saved = lsGet(K_SESSION, null);
    var active = raw("soc_tracking_active"), user = raw("soc_tracking_user");
    var name = saved ? saved.name : (active === "1" ? user : "");
    if (!name) return;

    apiGet({ action: "getTrackStatus", name: name }).then(function (st) {
      if (!st || !st.ok) return;
      if (saved) {
        if (st.clockedIn && st.trackable && st.sessionId === saved.sessionId) {
          if (saved.consented) startTracking(st, true); else openConsent(st);
        } else if (!st.clockedIn && st.sessionId === saved.sessionId) {
          session = saved; finishClockOut();      // clocked out while the page was closed: save last point
        } else {
          lsDel(K_SESSION); lsDel(K_QUEUE);
          if (st.clockedIn && st.trackable) openConsent(st);   // a newer Clock In: ask again for that session
        }
      } else if (st.clockedIn && st.trackable) {
        openConsent(st);                         // clocked in before this script was installed
      }
    }).catch(function () {
      if (saved && saved.consented) startTracking(saved, true);   // offline: keep recording, upload later
    });
  }

  window.addEventListener("online", function () { sendPendingLogout(); flushQueue(); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    sendPendingLogout();
    if (session && watchId !== null) {
      requestWakeLock();
      getPos({ enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }).then(onFix).catch(function () {});
      flushQueue();
    }
  });

  // ---------------- keep screen awake (where supported) ----------------
  function requestWakeLock() {
    try { if ("wakeLock" in navigator && session) navigator.wakeLock.request("screen").then(function (w) { wakeLock = w; }).catch(function () {}); } catch (e) {}
  }
  function releaseWakeLock() { try { if (wakeLock) wakeLock.release(); } catch (e) {} wakeLock = null; }

  setInterval(pollAttendance, 1000);
  setInterval(function () { if (!session) sendPendingLogout(); }, 60000);
  resume();
})();
