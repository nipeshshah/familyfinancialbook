/* =====================================================================
   database.supabase.js  -  LIVE DATABASE (Supabase)
   To go live: rename this file to database.js (replacing the test one) and
   fill in the two values below. Run supabase_setup.sql first.
   The page must be served over https:// (or http://localhost). Google sign-in
   does not work from a file:// page.
   DATA POLICY: only auth details are stored on the server (Google name and email,
   referral code, trial dates, access codes). Book records and CSV files are never
   sent. rpc() below enforces this by allowing only the argument names listed.
   Same interface as the test database.js.  Not yet tested against a live project.
   ===================================================================== */
(function () {
  'use strict';
  var SUPABASE_URL = 'https://YOUR-PROJECT.supabase.co';
  var SUPABASE_ANON_KEY = 'YOUR-ANON-PUBLIC-KEY';          // the public "anon" key, never the service key
  var LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js';
  /* Must match the numbers in supabase_setup.sql (the SQL functions are the real authority). */
  var CONFIG = { trial_days: 30, access_hours: 24, referral_required: false, app_url: '' };   /* app_url: your public link, used when sharing */
  var KNOWN = ['not_authenticated', 'referral_required', 'invalid_referral_code', 'already_registered', 'no_profile',
               'invalid_code', 'code_already_used', 'code_not_yours', 'access_still_active',
    'premium_required', 'user_not_found', 'cannot_add_self', 'already_allowed', 'allow_limit', 'access_denied', 'owner_not_found'];
  var sb = null;

  function E(code, msg) { var e = new Error(msg || code); e.code = code; return e; }
  function fail(error) {
    var m = String((error && error.message) || '').trim();
    if (KNOWN.indexOf(m) > -1) throw E(m);
    if (!error || /fetch|network|Failed/i.test(m)) throw E('network', m);
    throw E('server', m);
  }
  function loadLib() {
    return new Promise(function (res, rej) {
      if (window.supabase) return res();
      var s = document.createElement('script'); s.src = LIB; s.onload = res;
      s.onerror = function () { rej(E('network', 'Could not load the Supabase library')); };
      document.head.appendChild(s);
    });
  }
  function pub(u) {
    var m = u.user_metadata || {};
    return { id: u.id, email: u.email, name: m.full_name || m.name || (u.email || '').split('@')[0], avatar: m.avatar_url || '' };
  }
  var ALLOWED = { get_account: [], complete_first_login: ['ref'], redeem_access_code: ['c'], add_allowed: ['e'], remove_allowed: ['e'], get_backup_key: ['o'] };   /* nothing else may be sent */
  function rpc(name, args) {
    args = args || {};
    if (!ALLOWED[name]) throw E('blocked', 'Unknown server call');
    Object.keys(args).forEach(function (k) {
      if (ALLOWED[name].indexOf(k) < 0 || String(args[k]).length > 64) throw E('blocked', 'Only auth details may be sent to the server');
    });
    return sb.rpc(name, args).then(function (r) { if (r.error) fail(r.error); return r.data; },
      function (e) { throw E('network', e && e.message); });
  }

  window.Backend = {
    mode: 'supabase',
    init: function () {
      return loadLib().then(function () {
        sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
        return sb.auth.getSession();            // also completes the Google redirect when returning to the page
      }).then(function () {});
    },
    getConfig: function () { return CONFIG; },
    auth: {
      signInWithGoogle: function () {
        return sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } })
          .then(function (r) { if (r.error) fail(r.error); return new Promise(function () {}); });   // the page navigates away
      },
      getUser: function () { return sb.auth.getSession().then(function (r) { return r.data.session ? pub(r.data.session.user) : null; }); },
      signOut: function () { return sb.auth.signOut().then(function () {}); }
    },
    getAccount: function () { return rpc('get_account'); },
    completeFirstLogin: function (ref) { return rpc('complete_first_login', { ref: ref || '' }); },
    redeemAccessCode: function (code) { return rpc('redeem_access_code', { c: code }); },
    addAllowed: function (email) { return rpc('add_allowed', { e: email }); },
    removeAllowed: function (email) { return rpc('remove_allowed', { e: email }); },
    getBackupKey: function (ownerId) { return rpc('get_backup_key', { o: ownerId }); }
    /* no Backend.test in live mode */
  };
})();
