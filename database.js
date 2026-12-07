/* =====================================================================
   database.js  -  TEST DATABASE (JSON)
   ---------------------------------------------------------------------
   The app only talks to the global object  Backend.  This file implements
   Backend on top of test_data.json + browser storage so you can test the
   whole login / referral / access-code flow with no server.

   To go live: replace this file with database.supabase.js (same interface,
   renamed to database.js) and run supabase_setup.sql in your Supabase project.

   DATA POLICY: this layer stores AUTH DETAILS ONLY (Google name and email,
   referral code, trial dates, access codes and their Not Used / Used state).
   Book records, backups and CSV files never pass through Backend and are never
   sent to or stored on any server. Keep it that way: do not add book data here.

   PLANS: "Premium" = the free first month or any active access code; otherwise the user is on the Free plan
   (the app never locks the book). The limits themselves live in the app, not here.

   Interface (all async, return Promises; errors carry error.code):
     Backend.mode                         'test' | 'supabase'
     Backend.init()
     Backend.getConfig()                  {trial_days, access_hours, referral_required}
     Backend.auth.signInWithGoogle()      -> user {id,email,name,avatar}
     Backend.auth.getUser()               -> user | null
     Backend.auth.signOut()
     Backend.getAccount()                 -> {server_time, profile, codes[], referrals[]}
     Backend.completeFirstLogin(refCode)  -> account   (starts the free trial)
     Backend.redeemAccessCode(code)       -> account   (24 hours of access)
     Backend.test                         (test mode only) panel + helpers
   Error codes: not_authenticated, referral_required, invalid_referral_code,
     already_registered, no_profile, invalid_code, code_already_used,
     code_not_yours, access_still_active, network, cancelled
   ===================================================================== */
(function () {
  'use strict';
  var KEY = 'ffr_testdb_v1', SES = 'ffr_testsession_v1', ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  /* Embedded copy of test_data.json, used when the file cannot be fetched (opening the page from file://). */
  var SEED = {"_readme":"Test database. Dates like -45d / +25d / -3h are relative to when the test DB is created or reset. A code's hours = the Premium time it adds (24 = referral reward, 720 = 30 days, 8760 = 1 year). Replace database.js with the Supabase version to go live.","config":{"trial_days":30,"access_hours":24,"referral_required":false,"app_url":""},"campaign_codes":["LAUNCH2026"],"users":[{"id":"u-asha","email":"asha.mehta@example.com","name":"Asha Mehta"},{"id":"u-rohit","email":"rohit.verma@example.com","name":"Rohit Verma"},{"id":"u-neha","email":"neha.kapoor@example.com","name":"Neha Kapoor"}],"profiles":[{"id":"u-asha","email":"asha.mehta@example.com","full_name":"Asha Mehta","referral_code":"FFR-ASHA01","referred_by":null,"first_login_at":"-45d","trial_ends_at":"-15d","access_until":"-9d"},{"id":"u-neha","email":"neha.kapoor@example.com","full_name":"Neha Kapoor","referral_code":"FFR-NEHA02","referred_by":"u-asha","first_login_at":"-5d","trial_ends_at":"+25d","access_until":null}],"access_codes":[{"code":"AC-7K3M-92QX-41ZD","owner_id":"u-asha","state":"Not Used","source":"referral","referred_user_id":"u-neha","created_at":"-5d","used_at":null,"used_by":null,"hours":24},{"code":"AC-5H8P-11WN-00BC","owner_id":"u-asha","state":"Used","source":"referral","referred_user_id":null,"created_at":"-12d","used_at":"-10d","used_by":"u-asha","hours":24},{"code":"AC-FREE-0000-0001","owner_id":null,"state":"Not Used","source":"admin","referred_user_id":null,"created_at":"-1d","used_at":null,"used_by":null,"hours":24},{"code":"AC-PREM-30D0-0001","owner_id":null,"state":"Not Used","source":"purchase","hours":720,"referred_user_id":null,"created_at":"-1d","used_at":null,"used_by":null},{"code":"AC-PREM-1YR0-0001","owner_id":null,"state":"Not Used","source":"purchase","hours":8760,"referred_user_id":null,"created_at":"-1d","used_at":null,"used_by":null}]};
  var db = null;

  function E(code, msg) { var e = new Error(msg || code); e.code = code; return e; }
  function rnd(n) { var a = new Uint8Array(n), s = '', i; (window.crypto || window.msCrypto).getRandomValues(a); for (i = 0; i < n; i++) s += ALPHA.charAt(a[i] % ALPHA.length); return s; }
  function iso(ms) { return new Date(ms).toISOString(); }
  function ts(v) { return v ? (Date.parse(v) || 0) : 0; }
  function now() { return Date.now() + (db.time_offset_ms || 0); }

  /* Seed dates may be relative: "-45d", "+25d", "-3h", "-30m" (resolved against the real clock). */
  function rel(v) {
    var m = /^([+-])(\d+)([dhm])$/.exec(v); if (typeof v !== 'string' || !m) return v;
    var u = { d: 864e5, h: 36e5, m: 6e4 }[m[3]];
    return iso(Date.now() + u * (+m[2]) * (m[1] === '-' ? -1 : 1));
  }
  var DATEF = ['first_login_at', 'trial_ends_at', 'access_until', 'created_at', 'used_at'];
  function resolve(seed) {
    var d = JSON.parse(JSON.stringify(seed));
    ['profiles', 'access_codes'].forEach(function (t) { (d[t] || []).forEach(function (r) { DATEF.forEach(function (f) { if (r[f] != null) r[f] = rel(r[f]); }); }); });
    d.time_offset_ms = 0; return d;
  }
  function stored() { try { var s = JSON.parse(localStorage.getItem(KEY)); if (s && s.profiles) return s; } catch (e) {} return null; }
  function save() { localStorage.setItem(KEY, JSON.stringify(db)); }
  function seedFromFile() {
    return fetch('test_data.json', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).catch(function () { return SEED; });
  }

  function uid() {
    var id = localStorage.getItem(SES);
    if (!id || !db.users.some(function (u) { return u.id === id; })) throw E('not_authenticated');
    return id;
  }
  function prof(id) { return db.profiles.filter(function (p) { return p.id === id; })[0] || null; }
  function mask(e) { var i = e.indexOf('@'); return e.slice(0, 2) + '***' + (i > -1 ? e.slice(i) : ''); }
  function mkKey() { var a = new Uint8Array(32), i, b = ''; (window.crypto || window.msCrypto).getRandomValues(a); for (i = 0; i < 32; i++) b += String.fromCharCode(a[i]); return btoa(b); }
  function AL() { db.allowed = db.allowed || []; return db.allowed; }
  function isPrem(p) { var t = now(); return t < ts(p.trial_ends_at) || t < ts(p.access_until); }
  function byId(id) { return db.profiles.filter(function (p) { return p.id === id; })[0] || null; }
  function account(id) {
    var me = prof(id); if (me && !me.backup_key) { me.backup_key = mkKey(); save(); }
    return {
      server_time: iso(now()),
      profile: prof(id),
      codes: db.access_codes.filter(function (c) { return c.owner_id === id; }).sort(function (a, b) { return ts(b.created_at) - ts(a.created_at); }),
      allowed: AL().filter(function (l) { return l.owner_id === id; }).map(function (l) { var u = byId(l.user_id) || {}; return { email: u.email, name: u.full_name, added_at: l.added_at }; }),
      shared_with_me: AL().filter(function (l) { return l.user_id === id; }).map(function (l) { var o = byId(l.owner_id) || {}; return { owner_id: l.owner_id, email: o.email, name: o.full_name }; }),
      referrals: db.profiles.filter(function (p) { return p.referred_by === id; }).map(function (p) { return { name: p.full_name, email_masked: mask(p.email), joined_at: p.first_login_at }; })
    };
  }
  function uniqueRef() { var c; do { c = 'FFR-' + rnd(6); } while (db.profiles.some(function (p) { return p.referral_code === c; })); return c; }
  function uniqueAccess() { var c; do { c = 'AC-' + rnd(4) + '-' + rnd(4) + '-' + rnd(4); } while (db.access_codes.some(function (a) { return a.code === c; })); return c; }
  function clean(s) { return String(s || '').trim().toUpperCase(); }

  /* ---------- test-only account chooser (replaced by real Google sign-in in Supabase) ---------- */
  function el(tag, txt, css) { var x = document.createElement(tag); if (txt) x.textContent = txt; if (css) x.style.cssText = css; return x; }
  function chooser() {
    return new Promise(function (res, rej) {
      var o = el('div', '', 'position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;padding:12px');
      var c = el('div', '', 'background:#fff;color:#1b2733;border-radius:12px;padding:20px;width:min(440px,100%);max-height:92vh;overflow:auto');
      function done(fn, v) { document.body.removeChild(o); fn(v); }
      c.appendChild(el('h3', 'Choose a test Google account', 'margin:0 0 4px'));
      c.appendChild(el('div', 'Test mode only: no real Google sign-in happens here.', 'font-size:12px;color:#5d6b78;margin-bottom:12px'));
      db.users.forEach(function (u) {
        var p = prof(u.id), st = !p ? 'new user (no profile yet)' : now() < ts(p.trial_ends_at) ? 'free trial active' : now() < ts(p.access_until) ? 'access code active' : 'access ended';
        var b = el('button', '', 'display:block;width:100%;text-align:left;padding:10px;margin-bottom:6px;border:1px solid #d5dce2;border-radius:8px;background:#fff;cursor:pointer;font:inherit');
        b.appendChild(el('b', u.name)); b.appendChild(el('div', u.email + '  |  ' + st, 'font-size:12px;color:#5d6b78'));
        b.onclick = function () { localStorage.setItem(SES, u.id); done(res, publicUser(u)); };
        c.appendChild(b);
      });
      c.appendChild(el('div', 'Or use a new test account', 'margin:12px 0 4px;font-size:13px;color:#5d6b78'));
      var em = el('input', '', 'width:100%;padding:8px;margin-bottom:6px;border:1px solid #d5dce2;border-radius:6px;font:inherit'); em.placeholder = 'email@example.com';
      var nm = el('input', '', 'width:100%;padding:8px;margin-bottom:6px;border:1px solid #d5dce2;border-radius:6px;font:inherit'); nm.placeholder = 'Name';
      var go = el('button', 'Use this account', 'padding:8px 14px;border-radius:6px;border:0;background:#0f6b63;color:#fff;cursor:pointer;font:inherit;margin-right:8px');
      go.onclick = function () {
        var e = em.value.trim().toLowerCase(); if (!/^[^@\s]+@[^@\s]+$/.test(e)) { em.style.borderColor = '#c0392b'; return; }
        var u = db.users.filter(function (x) { return x.email === e; })[0];
        if (!u) { u = { id: 'u-' + rnd(8).toLowerCase(), email: e, name: nm.value.trim() || e.split('@')[0] }; db.users.push(u); save(); }
        localStorage.setItem(SES, u.id); done(res, publicUser(u));
      };
      var cx = el('button', 'Cancel', 'padding:8px 14px;border-radius:6px;border:1px solid #d5dce2;background:#fff;cursor:pointer;font:inherit');
      cx.onclick = function () { done(rej, E('cancelled')); };
      c.appendChild(em); c.appendChild(nm); c.appendChild(go); c.appendChild(cx);
      o.appendChild(c); document.body.appendChild(o);
    });
  }
  function publicUser(u) { return { id: u.id, email: u.email, name: u.name, avatar: u.avatar || '' }; }
  function changed() { window.dispatchEvent(new Event('backend-changed')); }
  function download(name, text) { var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); }

  window.Backend = {
    mode: 'test',
    init: function () {
      db = stored(); if (db) return Promise.resolve();
      return seedFromFile().then(function (s) { db = resolve(s); save(); });
    },
    getConfig: function () { return db.config; },
    auth: {
      signInWithGoogle: function () { return chooser(); },
      getUser: function () { try { var id = uid(); return Promise.resolve(publicUser(db.users.filter(function (u) { return u.id === id; })[0])); } catch (e) { return Promise.resolve(null); } },
      signOut: function () { localStorage.removeItem(SES); return Promise.resolve(); }
    },
    getAccount: function () { try { return Promise.resolve(account(uid())); } catch (e) { return Promise.reject(e); } },

    /* First login: validates the referral code, starts the free trial and
       creates ONE "Not Used" access code for the person who referred this user. */
    completeFirstLogin: function (ref) {
      try {
        var id = uid(), u = db.users.filter(function (x) { return x.id === id; })[0], code = clean(ref), owner = null, campaign = false, cfg = db.config, direct = (code === 'NOREFERRAL' || code === 'DIRECT');
        if (direct) code = '';   /* NOREFERRAL / DIRECT = joining without a referral code */
        if (prof(id)) throw E('already_registered');
        if (code) {
          owner = db.profiles.filter(function (p) { return p.referral_code === code; })[0] || null;
          campaign = (db.campaign_codes || []).indexOf(code) > -1;
          if (!owner && !campaign) throw E('invalid_referral_code');
        } else if (cfg.referral_required && !direct) throw E('referral_required');
        var t = now();
        db.profiles.push({ id: id, email: u.email, full_name: u.name, referral_code: uniqueRef(), referred_by: owner ? owner.id : null,
          first_login_at: iso(t), trial_ends_at: iso(t + cfg.trial_days * 864e5), access_until: null });
        if (owner) db.access_codes.push({ code: uniqueAccess(), owner_id: owner.id, state: 'Not Used', source: 'referral', hours: cfg.access_hours, referred_user_id: id, created_at: iso(t), used_at: null, used_by: null });
        save(); return Promise.resolve(account(id));
      } catch (e) { return Promise.reject(e); }
    },

    /* Allow access (Premium): let an existing user restore this owner's backup files. */
    addAllowed: function (email) {
      try {
        var id = uid(), p = prof(id), e = String(email || '').trim().toLowerCase(), u;
        if (!p) throw E('no_profile');
        if (!isPrem(p)) throw E('premium_required');
        u = db.profiles.filter(function (x) { return String(x.email).toLowerCase() === e; })[0];
        if (!u) throw E('user_not_found');
        if (u.id === id) throw E('cannot_add_self');
        if (AL().some(function (l) { return l.owner_id === id && l.user_id === u.id; })) throw E('already_allowed');
        if (AL().filter(function (l) { return l.owner_id === id; }).length >= 5) throw E('allow_limit');
        AL().push({ owner_id: id, user_id: u.id, added_at: iso(now()) });
        save(); return Promise.resolve(account(id));
      } catch (er) { return Promise.reject(er); }
    },
    removeAllowed: function (email) {
      try {
        var id = uid(), e = String(email || '').trim().toLowerCase();
        db.allowed = AL().filter(function (l) { var u = byId(l.user_id); return !(l.owner_id === id && u && String(u.email).toLowerCase() === e); });
        save(); return Promise.resolve(account(id));
      } catch (er) { return Promise.reject(er); }
    },
    /* Key that locks/unlocks an owner's backup files: the owner, or someone the owner allowed. */
    getBackupKey: function (ownerId) {
      try {
        var id = uid(), o = byId(ownerId);
        if (!o) throw E('owner_not_found');
        if (ownerId !== id && !AL().some(function (l) { return l.owner_id === ownerId && l.user_id === id; })) throw E('access_denied');
        if (!o.backup_key) { o.backup_key = mkKey(); save(); }
        return Promise.resolve({ key: o.backup_key, owner_email: o.email });
      } catch (er) { return Promise.reject(er); }
    },

    /* Redeem: code must exist, be "Not Used" and belong to this user (or to nobody).
       Marks it "Used" and adds its Premium time (code.hours) after any Premium time already held. */
    redeemAccessCode: function (c) {
      try {
        var id = uid(), p = prof(id), cfg = db.config, t = now();
        if (!p) throw E('no_profile');
        var code = clean(c), ac = db.access_codes.filter(function (a) { return a.code === code; })[0];
        if (!ac) throw E('invalid_code');
        if (ac.state === 'Used') throw E('code_already_used');
        if (ac.owner_id && ac.owner_id !== id) throw E('code_not_yours');
        ac.state = 'Used'; ac.used_at = iso(t); ac.used_by = id;
        /* Premium time is ADDED after any Premium time the user already has (trial or earlier code). */
        var base = Math.max(t, ts(p.trial_ends_at), ts(p.access_until));
        p.access_until = iso(base + (ac.hours || cfg.access_hours) * 36e5);
        save(); return Promise.resolve(account(id));
      } catch (e) { return Promise.reject(e); }
    },

    /* ---------- test helpers ---------- */
    test: {
      reset: function () { return seedFromFile().then(function (s) { db = resolve(s); save(); localStorage.removeItem(SES); changed(); }); },
      advance: function (ms) { db.time_offset_ms = (db.time_offset_ms || 0) + ms; save(); changed(); },
      clockReset: function () { db.time_offset_ms = 0; save(); changed(); },
      exportDb: function () { download('test_data_current.json', JSON.stringify(db, null, 2)); },
      loadJson: function (text) { db = resolve(JSON.parse(text)); save(); localStorage.removeItem(SES); changed(); },
      data: function () { return db; },
      mountPanel: function () {
        if (document.getElementById('testPanel')) return;
        var p = el('div', '', 'position:fixed;left:8px;bottom:8px;z-index:200;background:#1b2733;color:#fff;border-radius:8px;padding:6px 8px;font:12px system-ui,sans-serif;display:flex;gap:5px;align-items:center;flex-wrap:wrap;max-width:96vw;opacity:.95');
        p.id = 'testPanel'; p.appendChild(el('b', 'TEST MODE', 'color:#f3b562;margin-right:4px'));
        function btn(t, fn) { var b = el('button', t, 'background:#26384a;color:#fff;border:1px solid #475a6b;border-radius:5px;padding:3px 8px;cursor:pointer;font:inherit'); b.onclick = fn; p.appendChild(b); }
        btn('+1 hour', function () { Backend.test.advance(36e5); });
        btn('+1 day', function () { Backend.test.advance(864e5); });
        btn('+31 days', function () { Backend.test.advance(31 * 864e5); });
        btn('Clock reset', function () { Backend.test.clockReset(); });
        btn('Export DB', function () { Backend.test.exportDb(); });
        btn('Reset DB', function () { if (confirm('Reset the test database from test_data.json?')) Backend.test.reset(); });
        var f = el('input'); f.type = 'file'; f.accept = '.json'; f.style.display = 'none';
        f.onchange = function () { var r = new FileReader(); r.onload = function () { try { Backend.test.loadJson(r.result); } catch (e) { alert('Invalid JSON'); } }; if (f.files[0]) r.readAsText(f.files[0]); f.value = ''; };
        btn('Load JSON', function () { f.click(); }); p.appendChild(f);
        var clk = el('span', '', 'opacity:.7;margin-left:4px'); p.appendChild(clk);
        setInterval(function () { clk.textContent = 'clock: ' + new Date(now()).toLocaleString(); }, 1000);
        document.body.appendChild(p);
      }
    }
  };
})();
