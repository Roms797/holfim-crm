/* HOLFIM CRM — couche « application » : relie le CRM à Supabase
   (base de données, connexion par e-mail, fichiers, téléchargements). */
(() => {
  "use strict";
  const C = window.HOLFIM_CONFIG || {};
  const configured = !!(C.SUPABASE_URL && C.SUPABASE_ANON_KEY && !/VOTRE/.test(C.SUPABASE_URL + C.SUPABASE_ANON_KEY));
  const sb = configured && window.supabase
    ? window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } })
    : null;
  window.__sb = sb;
  window.__APP__ = true;

  const OWNER = (C.OWNER_EMAIL || "").toLowerCase();
  let email = "", internal = false;

  const mkErr = e => {
    const x = new Error((e && e.message) || String(e));
    const msg = (e && e.message) || "";
    x.code = (e && e.code === "P0002") || /not_found/.test(msg) ? "not_found"
      : (e && e.code === "42501") || /row-level security|permission/i.test(msg) ? "refus"
      : (e && (e.code || e.statusCode)) || "erreur";
    return x;
  };
  const collOf = p => p.split("/").slice(0, -1).join("/");
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));

  /* ---------- base de données : même interface que dans Claude ---------- */
  const subs = new Map();          // collection -> Set({cb, err})
  const timers = new Map();
  async function fetchColl(c) {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from("docs").select("path,data").eq("collection", c).range(from, from + 999);
      if (error) throw error;
      out.push(...data);
      if (data.length < 1000) break;
    }
    return out;
  }
  async function refresh(c) {
    const set = subs.get(c); if (!set || !set.size) return;
    try {
      const rows = await fetchColl(c);
      const snap = { metadata: { fromCache: false }, docs: rows.map(r => ({ id: r.path.split("/").pop(), data: () => clone(r.data) })) };
      set.forEach(x => { try { x.cb(snap); } catch (e) { console.error(e); } });
    } catch (e) { set.forEach(x => x.err && x.err(mkErr(e))); }
  }
  function queue(c, ms = 120) { clearTimeout(timers.get(c)); timers.set(c, setTimeout(() => refresh(c), ms)); }
  let channel = null;
  function ensureChannel() {
    if (channel || !sb) return;
    channel = sb.channel("docs-changes")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, pl => {
        const c = (pl.new && pl.new.collection) || (pl.old && pl.old.collection);
        if (c && subs.has(c)) queue(c);
      })
      .subscribe(st => { if (st === "SUBSCRIBED") subs.forEach((_, c) => queue(c, 300)); });
  }
  // filet de sécurité : relecture au retour sur l'app et toutes les 60 s
  document.addEventListener("visibilitychange", () => { if (!document.hidden) subs.forEach((_, c) => queue(c)); });
  setInterval(() => { if (!document.hidden) subs.forEach((_, c) => queue(c, 0)); }, 60000);

  const db = {
    collection: c => ({
      onSnapshot(cb, err) {
        let set = subs.get(c); if (!set) { set = new Set(); subs.set(c, set); }
        const x = { cb, err }; set.add(x); ensureChannel(); queue(c, 0);
        return () => set.delete(x);
      }
    }),
    doc: p => ({
      async set(d) {
        const { error } = await sb.from("docs").upsert({ path: p, collection: collOf(p), data: d || {}, updated_at: new Date().toISOString() });
        if (error) throw mkErr(error); queue(collOf(p), 0);
      },
      async update(d) {
        const { error } = await sb.rpc("doc_merge", { p_path: p, p_patch: d || {} });
        if (error) throw mkErr(error); queue(collOf(p), 0);
      },
      async delete() {
        const { error } = await sb.from("docs").delete().eq("path", p);
        if (error) throw mkErr(error); queue(collOf(p), 0);
      },
      async get() {
        const { data, error } = await sb.from("docs").select("data").eq("path", p).maybeSingle();
        if (error) throw mkErr(error);
        return { exists: !!data, data: () => (data ? clone(data.data) : undefined) };
      }
    })
  };

  /* ---------- utilisateur ---------- */
  const user = {
    id: async () => email || null,
    me: async () => ({ id: email || null, name: "", email: email || null, avatarUrl: "", color: "#0b3a66", isOwner: !!email && email === OWNER, canEdit: internal }),
    isOwner: async () => !!email && email === OWNER,
    canEdit: async () => internal,
    can: async () => null,
    name: async () => "",
    email: async () => email || null,
    search: async () => [],
    profiles: async ids => Object.fromEntries([].concat(ids || []).map(i => [i, { id: i, name: "", email: null, avatarUrl: "", color: "#888", isMe: i === email, guest: false, roles: null }]))
  };

  /* ---------- fichiers ---------- */
  const BUCKET = "fichiers";
  const assets = {
    async upload(blob, o) {
      const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
      const type = (o && o.type) || blob.type || "application/octet-stream";
      const { error } = await sb.storage.from(BUCKET).upload(id, blob, { contentType: type, upsert: false });
      if (error) throw mkErr(error);
      return { id, url: "/_blob/" + id, sizeBytes: blob.size, contentType: type };
    },
    async uploadAs(id, blob, type) {
      const { error } = await sb.storage.from(BUCKET).upload(id, blob, { contentType: type || "application/octet-stream", upsert: true });
      if (error) throw mkErr(error);
    },
    async delete(id) { await sb.storage.from(BUCKET).remove([id]); },
    async list() { return { assets: [], usage: {} }; }
  };
  // les liens « /_blob/<id> » du CRM lisent maintenant le stockage Supabase
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    const m = u.match(/\/_blob\/([^?#]+)$/);
    if (m && sb) {
      const { data, error } = await sb.storage.from(BUCKET).download(decodeURIComponent(m[1]));
      if (error || !data) return new Response(null, { status: 404 });
      return new Response(data, { status: 200, headers: { "content-type": data.type || "application/octet-stream" } });
    }
    return nativeFetch(input, init);
  };

  /* ---------- téléchargements ---------- */
  const downloads = {
    async save({ filename, data, mimeType }) {
      const b = data instanceof Blob ? data : new Blob([data], { type: mimeType || "application/octet-stream" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b); a.download = filename || "fichier";
      document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 8000);
    }
  };

  window.claude = { use: async n => ({ db, user, assets: internal ? assets : null, downloads })[n] || null };

  /* ---------- connexion ---------- */
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const root = () => document.getElementById("root");
  const frame = inner => `<div class="login-wrap"><div class="login-card"><img src="icons/icon-192.png" alt="HOLFIM" class="login-logo"><h1>CRM HOLFIM</h1>${inner}</div></div>`;

  function showSetup() {
    root().innerHTML = frame(`<p class="muted">L'application n'est pas encore reliée à sa base de données. Renseignez l'adresse et la clé Supabase dans le fichier <code>config.js</code>, puis remettez le site en ligne.</p>`);
  }
  function showLogin(start, msg) {
    root().innerHTML = frame(`<p class="muted">Connectez-vous avec votre adresse e-mail et votre mot de passe.</p>
      <form id="lgform" class="login-form"><label class="f"><span>Adresse e-mail</span><input id="lgmail" type="email" autocomplete="username" inputmode="email" required placeholder="prenom@holfim.com"></label>
      <label class="f"><span>Mot de passe</span><input id="lgpass" type="password" autocomplete="current-password" required></label>
      <button class="btn pri" id="lgbtn">Se connecter</button></form>${msg ? `<p class="login-msg">${esc(msg)}</p>` : ""}
      <p class="small muted" style="margin:0">Pas encore de compte ou mot de passe oublié ? Demandez-le à Romain.</p>`);
    document.getElementById("lgform").onsubmit = async e => {
      e.preventDefault();
      const mail = document.getElementById("lgmail").value.trim().toLowerCase(), pass = document.getElementById("lgpass").value;
      const b = document.getElementById("lgbtn"); b.disabled = true; b.textContent = "Connexion…";
      const { data, error } = await sb.auth.signInWithPassword({ email: mail, password: pass });
      if (error || !data.session) {
        const rate = /rate|too many/i.test((error && error.message) || "");
        showLogin(start, rate ? "Trop de tentatives : patientez une minute." : "Adresse ou mot de passe incorrect.");
        const m = document.getElementById("lgmail"); if (m) m.value = mail;
        return;
      }
      enter(data.session, start);
    };
  }
  window.appChangePassword = async () => {
    const p1 = prompt("Nouveau mot de passe (8 caractères minimum) :"); if (!p1) return;
    if (p1.length < 8) { alert("Le mot de passe doit faire au moins 8 caractères."); return; }
    const p2 = prompt("Confirmez le nouveau mot de passe :"); if (p2 !== p1) { alert("Les deux mots de passe ne correspondent pas."); return; }
    const { error } = await sb.auth.updateUser({ password: p1 });
    alert(error ? "Changement impossible : " + error.message : "Mot de passe changé.");
  };
  async function enter(session, start) {
    email = ((session.user && session.user.email) || "").toLowerCase();
    try { const { data } = await sb.rpc("is_internal"); internal = !!data; } catch { internal = false; }
    start();
  }
  window.appLogout = async () => { try { await sb.auth.signOut(); } catch {} location.hash = ""; location.reload(); };
  window.appEmail = () => email;

  window.__boot = async start => {
    if (!sb) { showSetup(); return; }
    let session = null;
    try { ({ data: { session } } = await sb.auth.getSession()); } catch {}
    if (!session) { showLogin(start); return; }
    enter(session, start);
  };

  /* ---------- application installable ---------- */
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
