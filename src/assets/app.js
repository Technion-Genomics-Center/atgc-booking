// ATGC Booking - the page (the app's name: Nitsan, 2026-09-22).
//
// Everything this page sends is sealed to the server's key before it leaves the
// browser (seal.js), dropped in the letterbox, and answered by the lab's server,
// which alone decides what is allowed. The page only asks and shows.
//
// Server data is always put on the page as text, never as HTML.

(() => {
  "use strict";

  const C = BOOKING_CONFIG;
  const app = document.getElementById("app");
  const who = document.getElementById("who");
  const busyBox = document.getElementById("busy");
  const busyText = document.getElementById("busy-text");

  // ---------------------------------------------------------------- helpers

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "value") node.value = v;
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) {
      if (typeof kid === "string" || typeof kid === "number") {
        node.appendChild(document.createTextNode(String(kid)));
      } else if (kid instanceof Node) {
        node.appendChild(kid);
      }
      // Anything else - null, false, an event object - is dropped rather than
      // shown as "null" or allowed to throw.
    }
    return node;
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function randomId() {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // replaceChildren turns a null into the text "null", so empty slots go first.
  function show(...nodes) {
    app.replaceChildren(...nodes.flat().filter(n => n instanceof Node));
    markRequired(app);
  }

  // Required fields carry a star, as they did in Bookitlab (the bench,
  // 2026-12-14). Every label gets one; the stylesheet shows it only while
  // the field inside is required, so a field that stops being required
  // loses it by itself.
  function markRequired(root) {
    for (const label of root.querySelectorAll("label")) {
      if (label.querySelector(".star") || !label.querySelector("input, select, textarea")) continue;
      // Text and star in one span: a label lays its parts out as a column.
      const text = [...label.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
      if (text) text.replaceWith(el("span", { class: "label-text" }, text.textContent, star()));
    }
  }

  function star() {
    return el("span", { class: "star", "aria-hidden": "true" }, "*");
  }

  function errorLine(text) {
    return typeof text === "string" && text
      ? el("p", { class: "error", role: "alert" }, text) : null;
  }

  // ------------------------------------------------------ browser storage
  //
  // IndexedDB, because a CryptoKey can be stored there as itself - its private
  // half never becomes readable data, not even here.

  const DB = (() => {
    let db;
    function open() {
      if (db) return Promise.resolve(db);
      return new Promise((resolve, reject) => {
        const req = indexedDB.open("atgc-booking", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("kv");
        req.onsuccess = () => { db = req.result; resolve(db); };
        req.onerror = () => reject(req.error);
      });
    }
    async function op(mode, fn) {
      const d = await open();
      return new Promise((resolve, reject) => {
        const tx = d.transaction("kv", mode);
        const req = fn(tx.objectStore("kv"));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
      });
    }
    return {
      get: k => op("readonly", s => s.get(k)),
      set: (k, v) => op("readwrite", s => s.put(v, k)),
      clear: () => op("readwrite", s => s.clear()),
    };
  })();

  const cache = {
    get(k) { try { return JSON.parse(localStorage.getItem("booking." + k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem("booking." + k, JSON.stringify(v)); } catch (e) { /* ok */ } },
    clear() {
      try {
        Object.keys(localStorage).filter(k => k.startsWith("booking.")).forEach(k => localStorage.removeItem(k));
      } catch (e) { /* ok */ }
    },
  };

  // -------------------------------------------------------------- transport

  const state = { keyPair: null, session: null, email: null, me: null, orders: null, tubes: null };

  async function send(envelope, keyPair) {
    keyPair = keyPair || state.keyPair;
    const rid = randomId();
    const sealed = await Seal.seal(C.serverPublicKey, Object.assign({}, envelope, {
      v: 1, rid, at: Date.now(), reply_key: await Seal.publicRaw(keyPair),
    }));
    const put = await fetch(C.letterboxUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ op: "put_in", blob: JSON.stringify(sealed) }),
    });
    const accepted = await put.json();
    if (!accepted.ok) throw new Error("The message was not accepted.");

    // The letterbox holds this call open until the answer is there (letterbox
    // v2), so the page asks again only when a wait runs out.
    const sep = C.letterboxUrl.includes("?") ? "&" : "?";
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const asked = Date.now();
      const res = await fetch(C.letterboxUrl + sep + "op=get_out&wait=20000&id=" + rid);
      const got = await res.json();
      if (got.ok && got.found) {
        const reply = await Seal.open(keyPair.privateKey, JSON.parse(got.blob));
        if (reply.rid !== rid) throw new Error("An answer to another request arrived.");
        return reply;
      }
      // An older letterbox answers at once; do not hammer it.
      if (Date.now() - asked < 1500) await sleep(1500);
      // Letterbox v4 knows whether the server is collecting at all.
      const ping = await fetch(C.letterboxUrl + sep + "op=ping").then(r => r.json()).catch(() => ({}));
      if (ping.awake === false) {
        throw new Error("The booking service is down at the moment. ATGC has been told - please try again later.");
      }
    }
    throw new Error("No answer yet. Please try again in a minute.");
  }

  // Every request goes through here: one at a time, with a visible wait.
  let working = false;
  async function request(envelope, label) {
    if (working) return null;
    working = true;
    const started = Date.now();
    busyText.textContent = label || "";
    busyBox.hidden = false;
    const tick = setInterval(() => {
      busyText.textContent = (label ? label + " " : "") + Math.round((Date.now() - started) / 1000) + " s";
    }, 1000);
    document.querySelectorAll("button").forEach(b => { b.dataset.was = b.disabled; b.disabled = true; });
    try {
      const reply = await send(envelope);
      if (!reply.ok && reply.error === "Please sign in.") {
        await signOutLocally();
        renderSignIn("Please sign in again.");
        return null;
      }
      return reply;
    } catch (e) {
      return { ok: false, error: e.message || "Something went wrong." };
    } finally {
      clearInterval(tick);
      busyBox.hidden = true;
      working = false;
      document.querySelectorAll("button").forEach(b => { b.disabled = b.dataset.was === "true"; });
    }
  }

  const call = (op, args, label) =>
    request({ type: "call", session: state.session, op, args: args || {} }, label);

  // ----------------------------------------------------------------- start

  async function boot() {
    if (!C.serverPublicKey || !window.crypto || !crypto.subtle) {
      show(errorLine("This browser cannot be used for booking."));
      return;
    }
    try {
      state.keyPair = await DB.get("keyPair");
      state.session = await DB.get("session");
      state.email = await DB.get("email");
    } catch (e) {
      state.session = null;
    }
    if (!state.session || !state.keyPair) return renderSignIn();
    // A shared computer's session ends after 30 minutes, page closed or not.
    const until = await DB.get("until").catch(() => null);
    if (until && Date.now() >= until) {
      await signOutLocally();
      return renderSignIn();
    }
    if (until) armSignOut(until);

    state.me = cache.get("me");
    state.orders = cache.get("orders");
    state.tubes = state.orders && state.orders.tubes;
    showWho();
    if (state.me) renderHome();
    const reply = await call("home");
    if (reply && reply.ok) {
      setMe(reply.data);
      renderHome();
    } else if (reply && !state.me) {
      renderSignIn(reply.error);
    }
  }

  function showWho() {
    who.replaceChildren();
    if (!state.session) return;
    who.append(el("span", {}, state.email || ""),
      el("button", { class: "link", onclick: () => renderProfile() }, "Profile"),
      el("button", { class: "link", onclick: () => signOut() }, "Sign out"));
  }

  // ------------------------------------------------------------------ tabs
  //
  // Mock A's tabs across the top (design/booking, chosen 2026-09-22). Each
  // screen names its tab; screens before sign-in have none.
  const tabsBox = document.getElementById("tabs");

  function setTab(on) {
    const me = state.me;
    if (!on || !state.session || !me || !me.person) {
      tabsBox.hidden = true;
      return;
    }
    const canOrder = me.groups.some(g => g.status === "approved" && isOpen(g));
    const invited = (me.invitations || []).length;
    const tab = (name, fn, badge) => el("button", { class: name === on ? "on" : "", onclick: fn },
      name, badge ? el("span", { class: "badge" }, String(badge)) : null);
    // .filter BEFORE replaceChildren, not after. replaceChildren is a DOM
    // call, not el(): a null argument becomes a TEXT NODE reading "null", and
    // filtering the children afterwards keeps it, because a text node is
    // truthy. Both ternaries below are truthy for staff, so the only people
    // who ever saw "My orders null Groups null" were non-staff users with no
    // approved group yet - every researcher, on their first sign-in.
    tabsBox.replaceChildren(...[
      tab("My orders", () => { renderHome(); refreshOrders(); }),
      canOrder ? tab("New order", () => renderNewOrder()) : null,
      tab("Groups", () => renderGroups(), invited),
      me.staff ? tab("Admin", () => renderBench()) : null,
    ].filter(Boolean));
    tabsBox.hidden = false;
  }

  // A PO-approved group: its results are sent once the purchase order is in.
  // It is uploaded to the order, by whoever placed it or a lab manager.
  function poBox(order) {
    const file = el("input", { type: "file", accept: ".pdf,.png,.jpg,.jpeg", "aria-label": "Purchase order" });
    const problem = el("div", { class: "small", style: "color:var(--bad)" });
    const button = el("button", { onclick: async () => {
      if (!file.files[0]) { problem.textContent = "Choose the purchase order file."; return; }
      button.disabled = true;
      problem.textContent = "";
      const sent = await sendFile("upload_po", file.files[0], "purchase order", { order_id: order.order_id });
      button.disabled = false;
      if (sent.error) { problem.textContent = sent.error; return; }
      setOrders(sent.data);
      renderHome();
    } }, "Upload PO");
    return el("div", { class: "card plain", style: "margin:12px 0" },
      el("div", { class: "small" }, order.po_uploaded_at
        ? "Purchase order uploaded " + order.po_uploaded_at.replace("T", " ").slice(0, 16) + ", pending ATGC approval. Results are sent once it is approved."
        : "Results are sent after the purchase order is uploaded and approved by the ATGC."),
      el("div", { class: "row" }, file, button), problem);
  }

  // A file sent in pieces. The answer to the last piece, or what went wrong.
  async function sendFile(op, chosen, what, more) {
    if (chosen.size > QUOTE_MAX) return { error: "The " + what + " is too large: at most 5 MB." };
    const piece = state.me.qc_piece || 150000;
    const bytes = new Uint8Array(await chosen.arrayBuffer());
    const upload = randomId().replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
    for (let at = 0; ; at += piece) {
      const part = bytes.subarray(at, at + piece);
      let binary = "";
      for (let i = 0; i < part.length; i += 8192) binary += String.fromCharCode(...part.subarray(i, i + 8192));
      const last = at + piece >= bytes.length;
      const reply = await call(op, { ...more, upload, name: chosen.name, offset: at, last, data: btoa(binary) }, "");
      if (!reply) return { error: "The " + what + " did not arrive. Please try again." };
      if (!reply.ok) return { error: reply.error };
      if (last) return { data: reply.data };
    }
  }

  function steps(status, service) {
    // Where an order is: placed, labels printed, at the bench, results sent.
    // A QC order has no labels: placed, measured, results sent.
    const qc = service === QC;
    const order = qc ? ["new", "submitted", "completed"] : ["new", "started", "in process", "completed"];
    const held = status === "waiting for PO";       // done, and held for the purchase order
    const at = held ? order.length - 1 : order.indexOf(status);
    if (at < 0) return null;
    const names = qc
      ? [["Placed", "bring the samples"], ["Submitted", "at the lab"], ["Completed", "results in your folder"]]
      : [["Placed", ""], ["Labels printed", "bring the tubes"], ["In process", "at the bench"],
        ["Completed", "results in your folder"]];
    const last = names.length - 1;
    if (held) names[last] = ["Waiting for PO", "results are held"];
    return el("div", { class: "steps" }, names.map(([name, hint], i) => el("div", {
      class: "step" + (i < at || (i === at && at === last && !held) ? " done" : i === at ? " now" : ""),
    }, name, hint ? el("div", { class: "muted small", style: "font-weight:400" }, hint) : null)));
  }

  // A "home" reply carries the orders too; they are kept apart from the rest.
  function setMe(data) {
    const { orders, session_minutes, ...me } = data;   // eslint-disable-line no-unused-vars
    state.me = me;
    cache.set("me", me);
    if (orders) setOrders(orders);
  }

  // On a shared computer - the label station among them - the page signs out
  // by itself when the session ends (Nitsan, 2026-12-06).
  let signOutTimer = null;
  function armSignOut(until) {
    clearTimeout(signOutTimer);
    signOutTimer = setTimeout(() => { if (state.session) signOut(); }, Math.max(0, until - Date.now()));
  }
  // A timer in a sleeping tab may be late: look again whenever the page is seen.
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || !state.session) return;
    const until = await DB.get("until").catch(() => null);
    if (until && Date.now() >= until) signOut();
  });

  async function signOutLocally() {
    clearTimeout(signOutTimer);
    state.session = null;
    state.me = state.orders = state.tubes = null;
    cache.clear();
    try { await DB.clear(); } catch (e) { /* ok */ }
    showWho();
  }

  async function signOut() {
    // Tell the server in the background, outside the one-at-a-time gate: a
    // sign-out still travelling must not block the next person's sign-in.
    if (state.session && state.keyPair) {
      send({ type: "signout", session: state.session }).catch(() => null);
    }
    await signOutLocally();
    renderSignIn();
  }

  // --------------------------------------------------------------- sign in

  function renderSignIn(message) {
    setTab(null);
    const email = el("input", { type: "email", autocomplete: "email", required: true, value: state.email || "" });
    const go = el("button", { class: "primary", type: "submit" }, "Send code");
    // A shared computer gets a code every time and a 30-minute session; a
    // personal one stays signed in for 30 days (Nitsan, 2026-12-06). The label
    // station - the computer with the label printer - is always shared.
    const shared = el("input", { type: "checkbox" });
    Dymo.printer().then(found => { if (found) { shared.checked = true; shared.disabled = true; } }).catch(() => null);
    const board = el("div");
    fillBoard(board, cache.get("board"));
    refreshBoard(board);
    show(board, el("div", { class: "signin" }, el("form", {
      class: "card stack", onsubmit: async e => {
        e.preventDefault();
        const address = email.value.trim().toLowerCase();
        if (!address) return;
        state.keyPair = await Seal.newBrowserKey();
        state.email = address;
        state.shared = shared.checked;
        const reply = await request({ type: "signin_start", email: address }, "");
        if (!reply) return;
        if (!reply.ok) return renderSignIn(reply.error);
        renderCode();
      },
    }, el("h2", {}, "Sign in"), el("label", {}, "Email", email),
      el("label", { class: "tick" }, shared, "Shared computer — sign out after 30 minutes"), go,
      message ? errorLine(message) : null), signInGuide()));
    email.focus();
  }

  // ---------------------------------------------- notices and suspensions
  //
  // Set in the Admin app's Settings (Nitsan, 2026-12-08). Their times are the
  // lab's wall clock, and this page decides what is on by its own clock.

  const wallTime = stamp => stamp ? new Date(stamp) : null;
  const isOn = x => (!x.from || wallTime(x.from) <= new Date()) && (!x.until || new Date() < wallTime(x.until));

  function fillBoard(slot, notices) {
    const on = (notices || []).filter(isOn);
    // Always there, empty or not (Nitsan, 2026-12-08): people learn where to look.
    slot.replaceChildren(el("div", { class: "card board" + (on.length ? " on" : ""), role: "status" },
      el("h2", {}, "Notices"),
      on.length ? on.map(n => el("p", {}, n.text)) : el("p", { class: "muted" }, "—")));
  }

  // Before sign-in the notices come by a call of their own - in the
  // background, with a key of its own, at most every five minutes.
  let boardAsked = 0;
  async function refreshBoard(slot) {
    if (Date.now() - boardAsked < 300000) return;
    boardAsked = Date.now();
    try {
      const reply = await send({ type: "notices" }, await Seal.newBrowserKey());
      if (!reply.ok) return;
      cache.set("board", reply.data.notices);
      if (slot.isConnected) fillBoard(slot, reply.data.notices);
    } catch (e) {
      boardAsked = 0;                 // the board is not worth an error on the page
    }
  }

  // A suspended service never stops an order: it is said once, when the order
  // is opened. `service` is a key or several - an instrument is suspended by
  // its kind or by itself (2026-12-08). `lab` narrows it to one lab; without,
  // any lab's is said.
  const warned = new Set();
  const SOON = 7 * 86400000;
  function warnSuspended(service, lab) {
    const list = ((state.me || {}).suspensions || []).filter(s =>
      (s.service === "all" || [].concat(service).includes(s.service)) && (!lab || !s.lab || s.lab === lab)
      && !warned.has(s.id) && (!s.until || new Date() < wallTime(s.until))
      && (!s.from || wallTime(s.from) - new Date() < SOON));
    if (!list.length) return;
    list.forEach(s => warned.add(s.id));
    // Only Nitsan's own words, as written in Settings (2026-12-08).
    const dlg = el("dialog", { class: "popup", role: "alertdialog" },
      list.map(s => el("p", { class: "msg" }, s.message)),
      el("form", { method: "dialog" }, el("button", { class: "primary" }, "OK")));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }

  // The short user guide beside the sign-in box (Nitsan, 2026-12-07); the full
  // one is docs/Booking_User_Manual_DRAFT.md. Public: no staff contacts but the
  // system's own.
  const SANGER_URL = "https://atgc.net.technion.ac.il/applications/sanger-sequencing/";
  const QC_URL = "https://atgc.net.technion.ac.il/applications/dna-rna-quality-and-quantity/";
  function signInGuide() {
    const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener" }, text);
    const part = (title, ...body) => el("div", {}, el("h3", {}, title), ...body);
    const p = (...body) => el("p", {}, ...body);
    // In every service: people go straight to the one they want (Nitsan, 2026-12-29).
    const outside = text => p(el("b", {}, "Non-Technion users: "), text);
    return el("div", { class: "card plain guide" },
      el("h2", {}, "Welcome to ATGC Booking"),
      part("Signing in",
        p("Enter your email address and select ", el("b", {}, "Send code"), ". A one-time code is sent to you ",
          "(please check your spam folder). Bookitlab users should use the address registered there. ",
          "On a shared computer, tick ", el("b", {}, "Shared computer"), ".")),
      part("First-time use",
        p("Complete your profile. Users join a group by invitation: if your group does not appear, ",
          "please ask your lab manager to invite you. If your laboratory is not registered, open it under ",
          el("b", {}, "Groups → Open a group"), ".")),
      part("Non-Technion users",
        p("A valid quote is uploaded with each order and booking; please contact ",
          el("a", { href: "mailto:nitsanf@technion.ac.il" }, "nitsanf@technion.ac.il"),
          " before ordering. Results are sent after your purchase order is uploaded to the order and approved. ",
          "Users of Technion-affiliated hospitals are considered Technion users.")),
      part("Sanger sequencing",
        p(el("b", {}, "New order → Sanger sequencing"), ", one row per reaction. ",
          link(SANGER_URL, "Sample requirements ↗")),
        outside("a quote is uploaded with the order; results are sent after your purchase order is approved."),
        el("ul", {},
          el("li", {}, el("b", {}, "Faculty of Medicine: "), "print the tube labels at the ATGC label station in the ",
            "students' room next to the ATGC lab, and place the samples in the students' fridge."),
          el("li", {}, el("b", {}, "All other users: "), "place the samples in the ATGC drop-off box in the ",
            "administrators' offices of the Faculty of Biology / Biotechnology, in a bag marked with your name ",
            "and the order number."))),
      part("Sample QC",
        p(el("b", {}, "New order → Sample QC"), ". Deliver the samples to Emerson building, room 2-2, or the ",
          "Faculty of Medicine, M1 floor, Sun–Thu 8:30–15:30. Samples are consumed. ",
          link(QC_URL, "Sample requirements ↗")),
        outside("a quote is uploaded with the order; results are sent after your purchase order is approved.")),
      part("Instrument booking",
        p(el("b", {}, "New order → Book an instrument"), " and choose a free period. All instruments ",
          "except the Nanodrop require prior training. ", el("b", {}, "A booking that is not cancelled is charged"),
          ": cancel in the app up to 10 minutes before (30 minutes for qPCR and digital PCR)."),
        outside("a quote is uploaded with the booking.")),
      part("Results",
        p("Results are uploaded to a shared OneDrive folder; the link is on your home page. No email is sent: ",
          "the order status shows when results are ready.")),
      p(el("span", { class: "muted" }, "Questions about the booking system: "),
        el("a", { href: "mailto:nitsanf@technion.ac.il" }, "nitsanf@technion.ac.il")));
  }

  function renderCode(message) {
    setTab(null);
    const code = el("input", { inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", pattern: "[0-9]{6}", required: true });
    show(el("form", {
      class: "card stack", onsubmit: async e => {
        e.preventDefault();
        const secret = Seal.randomB64(32);
        const reply = await request({
          type: "signin_confirm", email: state.email, code: code.value.trim(), session: secret,
          shared: !!state.shared,
        }, "");
        if (!reply) return;
        if (!reply.ok) return renderCode(reply.error);
        state.session = secret;
        await DB.set("keyPair", state.keyPair);
        await DB.set("session", secret);
        await DB.set("email", state.email);
        if (reply.data.session_minutes) {
          const until = Date.now() + reply.data.session_minutes * 60000;
          await DB.set("until", until);
          armSignOut(until);
        }
        setMe(reply.data);
        showWho();
        renderHome();
      },
    }, el("h2", {}, "Code"), el("p", { class: "muted small" }, state.email),
      el("label", {}, "6 digits", code),
      el("div", { class: "row" },
        el("button", { class: "primary", type: "submit" }, "Sign in"),
        el("button", { type: "button", class: "link", onclick: () => renderSignIn() }, "Another address")),
      message ? errorLine(message) : null));
    code.focus();
  }

  // ------------------------------------------------------------------ home

  const isOpen = g => g.group_status === "active";

  function groupLabel(g) {
    if (g.group_status === "pending") return "waiting";
    if (g.group_status === "refused") return "refused";
    return g.manager ? "manager" : "member";
  }

  function groupClass(g) {
    if (g.group_status === "pending") return "pending";
    if (g.group_status === "refused") return "refused";
    return "approved";
  }

  function renderHome(message) {
    const me = state.me;
    if (!me) return;
    if (!me.person) return renderProfile();
    setTab("My orders");

    // A group opened on the page waits for ATGC staff before anything works.
    const approved = me.groups.filter(g => g.status === "approved" && isOpen(g));
    const invitations = me.invitations || [];

    const board = el("div");
    fillBoard(board, me.notices);
    show(
      message ? errorLine(message) : null,
      // Always there, above the notices staff set (Nitsan, 2026-12-28).
      el("p", { class: "notice plain", style: "cursor:default" }, el("span", {}, el("b", {}, "Warning: "),
        "data is saved on the Drive for one year. Please back up your files.")),
      expiredBudgets(approved),
      board,
      el("div", { class: "grid" },
        el("div", {},
          approved.length ? orderTiles() : null,
          bookingList(),
          // The results folder beside the orders it holds - in the side column
          // it fell below every order on a narrow window (2026-10-19).
          el("div", { class: "orders-head" }, el("h2", {}, "Orders"),
            me.folder ? el("a", { class: "button", href: me.folder, target: "_blank", rel: "noopener" },
              "Results folder ↗") : null),
          renderOrderList()),
        el("aside", {},
          el("h2", {}, "Groups"),
          el("div", { class: "card" },
            invitations.map(i => el("div", { class: "group-row" },
              el("div", {}, el("b", {}, i.name), el("div", { class: "muted small" }, "Invitation from " + (i.by || ""))),
              el("button", { class: "primary", onclick: () => answerInvite(i, true) }, "Accept"))),
            me.groups.map(g => el("div", { class: "group-row" },
              el("div", {}, el("b", {}, g.name), el("div", { class: "muted small" }, "PI " + (g.pi_name || ""))),
              el("span", { class: "status " + groupClass(g) }, groupLabel(g)))),
            !me.groups.length && !invitations.length ? el("p", { class: "muted small" }, "—") : null,
            el("div", { class: "row", style: "margin-top:10px" },
              el("button", { class: "link", onclick: () => renderGroups() }, "All groups"))),
          el("div", { class: "card plain" },
            el("div", { class: "small" }, el("b", { style: "color:var(--navy)" }, "Sample requirements"),
              el("div", { class: "muted" }, "Concentrations, volumes and primers")),
            me.core_primers_url ? el("a", { href: me.core_primers_url, target: "_blank", rel: "noopener" }, "Core primers ↗") : null))),
    );
  }

  // A budget past its expiration date, told to everybody in the group (Nitsan,
  // 2026-12-28). Whoever keeps the group's budgets gets the way to them.
  function expiredBudgets(groups) {
    return groups.flatMap(g => (g.budgets || []).filter(b => b.expired).map(b =>
      el("p", { class: "notice plain", style: "cursor:default" }, el("span", {}, el("b", {}, "Warning: "),
        "budget " + b.code + " (" + g.name + ") has expired. ",
        g.edit_budgets ? "Please " : "Please ask your lab manager to update the budget.",
        g.edit_budgets ? el("button", { class: "link", type: "button", onclick: () => renderBudgets(g.group_id) }, "update the budget") : null,
        g.edit_budgets ? "." : null))));
  }

  // Today by this computer's own calendar, as a date field wants it.
  function isoToday() {
    const d = new Date(), two = n => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
  }

  // A budget's expiration date is required wherever one is entered.
  function expiryField(value) {
    return el("input", { type: "date", required: true, min: isoToday(), value: value || "", "aria-label": "Expiration date" });
  }

  // What whoever enters a budget confirms about it (Nitsan, 2026-12-30).
  function budgetStatements() {
    return el("div", { style: "margin:8px 0" }, ["The Technion Genomics Center has billing permission on this budget",
      "The budget is not expired", "The budget has enough money"].map(x =>
      el("label", { class: "tick" }, el("input", { type: "checkbox", required: true, style: "flex:none" }), x)));
  }

  // Groups: invitations, your groups, and opening a new one.
  function renderGroups(message) {
    const me = state.me;
    if (!me) return;
    setTab("Groups");
    const invitations = me.invitations || [];
    const groupRows = me.groups.map(g => el("tr", {},
      el("td", {}, el("b", {}, g.name)), el("td", {}, g.pi_name),
      el("td", {}, el("span", { class: "status " + groupClass(g) }, groupLabel(g))),
      el("td", {}, g.manager && isOpen(g) ? el("button", { class: "link", onclick: () => renderMembers(g) }, "Members") : ""),
      el("td", {}, g.edit_budgets ? el("button", { class: "link", onclick: () => renderBudgets(g.group_id) }, "Budgets") : ""),
      el("td", {}, g.folder ? el("a", { href: g.folder, target: "_blank", rel: "noopener" }, "Group folder") : "")));
    show(
      message ? errorLine(message) : null,
      invitations.length ? el("h2", {}, "Invitations") : null,
      invitations.length ? el("div", { class: "card invite" },
        el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {}, invitations.map(i => el("tr", {},
          el("td", {}, el("b", {}, i.name)), el("td", {}, i.pi_name), el("td", { class: "muted small" }, "from " + (i.by || "")),
          el("td", {}, el("div", { class: "row" },
            el("button", { class: "primary", onclick: () => answerInvite(i, true) }, "Accept"),
            el("button", { onclick: () => answerInvite(i, false) }, "Decline"))))))))) : null,
      el("h2", {}, "Your groups"),
      el("div", { class: "card" },
        me.groups.length ? el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {}, groupRows))) : el("p", { class: "muted" }, "—"),
        el("div", { class: "row", style: "margin-top:12px" },
          el("button", { onclick: () => renderOpenGroup() }, "Open a group"))),
    );
  }

  // A group's budget numbers, kept by its lab managers - by its members in a
  // group with none (Nitsan, 2026-10-22). They change, sometimes yearly.
  function renderBudgets(groupId, message) {
    setTab("Groups");
    const g = (state.me.groups || []).find(x => x.group_id === groupId);
    if (!g) return renderGroups();
    const act = async (what, code, expires) => {
      const reply = await call("budget", { do: what, group_id: groupId, code, expires, declared: what === "add" }, "");
      if (!reply) return;
      if (!reply.ok) return renderBudgets(groupId, reply.error);
      setMe(reply.data);
      renderBudgets(groupId);
    };
    const code = el("input", { required: true, maxlength: "40", placeholder: "Budget number" });
    const expires = expiryField();
    const dateForm = b => {
      const day = expiryField(b.expires);
      day.style.width = "auto";
      return el("form", { class: "row", onsubmit: e => { e.preventDefault(); act("expires", b.code, day.value); } },
        day, el("button", { class: "link", type: "submit" }, "Save"),
        b.expired ? el("span", { class: "status refused" }, "expired") : null);
    };
    show(el("h2", {}, "Budgets · " + g.name),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        g.budgets.length ? el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {}, el("tr", {}, ["Budget", "Expires", "", ""].map(h => el("th", {}, h)))),
          el("tbody", {}, g.budgets.map(b => el("tr", {},
            el("td", {}, el("b", {}, b.code)),
            el("td", {}, dateForm(b)),
            el("td", {}, b.default ? el("span", { class: "status approved" }, "default")
              : el("button", { class: "link", onclick: () => act("default", b.code) }, "Make default")),
            el("td", {}, el("button", {
              class: "link", onclick: () => { if (confirm("Retire " + b.code + "?")) act("retire", b.code); },
            }, "Retire"))))))) : el("p", { class: "muted" }, "—"),
        el("form", {
          style: "margin-top:12px",
          onsubmit: e => { e.preventDefault(); if (code.value.trim()) act("add", code.value.trim(), expires.value); },
        }, el("div", { class: "row" }, code, el("label", { class: "row" }, "Expires", expires)), budgetStatements(),
          el("div", { class: "row" }, el("button", { class: "primary", type: "submit" }, "Add"),
            el("button", { type: "button", class: "link", onclick: () => renderGroups() }, "Back")))));
  }

  async function answerInvite(invitation, accept) {
    const reply = await call("answer", { group_id: invitation.group_id, accept }, "");
    if (!reply) return;
    if (!reply.ok) return renderHome(reply.error);
    setMe(reply.data);
    renderHome();
    if (accept) refreshOrders();
  }

  function setOrders(data) {
    state.orders = data;
    state.tubes = data.tubes || state.tubes;
    cache.set("orders", data);
  }

  // The orders as the server has them now. The bench moves orders on while the
  // page stays open, so "My orders" and coming back to the tab ask again
  // (2026-10-19: an order completed by the bench still read "new").
  let ordersAsked = 0;
  async function refreshOrders() {
    ordersAsked = Date.now();
    const reply = await call("orders", {}, "");
    if (reply && reply.ok) {
      setOrders(reply.data);
      if (document.getElementById("orders")) renderHome();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.session && state.me
        && document.getElementById("orders") && Date.now() - ordersAsked > 30000) {
      refreshOrders();
    }
  });

  // The order table follows Bookitlab's request-lines table, column for column.
  // The Service column stays although the order now has one service: the bench
  // reads it line by line, as Bookitlab's table did.
  const LINE_HEADS = ["ID", "Status", "Service", "Template source", "Template name", "Template label",
    "Size", "Conc ng/ul", "Primer source", "Primer name", "Primer label", "Comment"];

  const lineHeads = service => LINE_HEADS.map(h => h === "Size" ? sizeLabel(service) : h);

  // The size column says what it measures, which is not the same thing for a
  // PCR product and a plasmid (the bench, 2026-09-23).
  const SIZE = "\u0000size";
  const sizeLabel = service => (service || "").includes("pcr")
    ? "Amplicon size (bps)" : "Seq length (bps)";

  // The template's concentration is required for PCR and plasmid, not ready2go
  // (Nitsan, 2026-12-22).
  const CONC = "Conc ng/ul";
  const needsConc = service => service === "sanger_pcr" || service === "sanger_plasmid";
  // A hard rule from this minute on: an order placed before it is edited as
  // it was (the server's CONC_RULE_FROM).
  const CONC_RULE_FROM = "2026-12-22T10:15";
  const isBlank = v => v == null || v === "";

  // The new-order table: no id, status or service - the service is the
  // order's, and the rest belongs to a placed order.
  const FORM_HEADS = ["Template source", "Template name", "Template label", SIZE, CONC,
    "Primer source", "Primer name", "Primer label", ""];
  const REQUIRED_HEADS = ["Template name", "Primer name"];

  // Sample QC: DNA/RNA quality and quantity on the Qubit, the TapeStation or
  // both, ordered like Sanger (Nitsan, 2026-10-18). Its choices are the public
  // submission form's own, and come from the server (state.me.qc).
  const QC = "sample_qc";
  const QC_FIELDS = [["name", "Sample name"], ["ngul", "ng/ul"], ["quantified_by", "Quantified by"],
    ["instrument", "Instrument requested"], ["remarks", "Remarks"]];

  // The sample table's columns, by the form's rules: no concentration when the
  // Qubit is all that is ordered (it measures every sample), and a column for
  // the instrument only when both are.
  // A concentration is asked only of a sample on the TapeStation alone: the
  // Qubit measures every other one (Nitsan, 2026-10-19). With both ordered, the
  // columns are there only when some sample is TapeStation-only.
  function qcColumns(qc, instruments) {
    const q = qc || {};
    const both = !!(q.qubit && q.tapestation);
    const measured = both ? (instruments || []).includes("TapeStation") : !q.qubit;
    return QC_FIELDS.filter(([key]) =>
      key === "instrument" ? both
        : key === "ngul" || key === "quantified_by" ? measured
          : true);
  }

  // A placed QC order's samples; `extra(line)` adds the cells after them.
  function sampleTable(order, extra, extraHeads) {
    const cols = qcColumns(order.qc, order.lines.map(l => (l.sample || {}).instrument));
    return el("div", { class: "table-wrap" }, el("table", { class: "lines" },
      el("thead", {}, el("tr", {}, ["ID", "Status", ...cols.map(c => c[1]), ...extraHeads].map(h => el("th", {}, h)))),
      el("tbody", {}, order.lines.map(l => el("tr", {},
        el("td", {}, l.line_id), el("td", {}, l.status),
        cols.map(([key]) => el("td", {}, (l.sample || {})[key] == null ? "" : String(l.sample[key]))),
        extra(l))))));
  }

  // What was ordered, in one line: the lab and the kits.
  function qcSummary(order) {
    const q = order.qc || {};
    const parts = [q.lab,
      q.qubit ? "Qubit · " + q.qubit_kit : null,
      q.tapestation ? "TapeStation · " + q.ts_type + " · " + q.ts_kit + (q.ts_kit_other ? " (" + q.ts_kit_other + ")" : "") : null];
    return el("p", { class: "muted small" }, parts.filter(Boolean).join("  ·  "),
      (order.results || []).length ? " · results: " + order.results.join(", ") : "");
  }

  // Where a tube comes from. A template was never the core's to give.
  const TEMPLATE_SOURCES = [["User", "User"], ["Previous", "Previous submission"]];
  const PRIMER_SOURCES = TEMPLATE_SOURCES.concat([["Core", "Core"]]);

  function dateOf(stamp) {
    const d = (stamp || "").slice(0, 10).split("-");
    return d.length === 3 ? d[2] + "/" + d[1] + "/" + d[0] : "";
  }

  // The researcher's remark on their order: one per order, dated, and theirs
  // to change or take back (the bench, 2026-09-23).
  function orderRemark(order) {
    const box = el("div", { class: "remark" });
    const show = () => box.replaceChildren(
      el("p", { class: "muted small" }, order.remarks || "—",
        order.remarks_at ? el("span", { class: "muted small" }, " · " + dateOf(order.remarks_at)) : null),
      el("button", { class: "link", onclick: () => edit() }, order.remarks ? "Edit comment" : "Add a comment"));
    const edit = () => {
      const text = el("textarea", { rows: "2", maxlength: "1000" });
      text.value = order.remarks || "";
      const save = async () => {
        const reply = await call("order_remarks", { order_id: order.order_id, remarks: text.value }, "");
        if (!reply || !reply.ok) return;
        setOrders(reply.data);
        renderHome();
      };
      box.replaceChildren(text, el("div", { class: "row" },
        el("button", { onclick: save }, "Save"),
        order.remarks ? el("button", { class: "link", onclick: () => { text.value = ""; save(); } }, "Delete") : null,
        el("button", { class: "link", onclick: show }, "Cancel")));
      text.focus();
    };
    show();
    return box;
  }

  // Orders open to their lines, one at a time or several; which are open is
  // kept while the page is (the bench, 2026-12-14: a big order took a page).
  const openOrders = new Set();

  // One row an order, newest first: its number, where it is and what can be
  // done with it. The lines open under the number, as Bookitlab showed them.
  function renderOrderList() {
    const data = state.orders;
    const box = el("div", { id: "orders" });
    if (!data) {
      box.append(el("p", { class: "muted small" }, "…"));
      return box;
    }
    const all = [...data.mine.map(o => [o, true]), ...data.group.map(o => [o, false])]
      .sort((x, y) => Number(y[0].order_id) - Number(x[0].order_id));
    if (!all.length) {
      box.append(el("p", { class: "muted small" }, "—"));
      return box;
    }
    const list = el("div", { class: "card order-list" });
    for (const [order, mine] of all) {
      const qc = order.service === QC;
      const printable = !qc && (order.status === "new" || order.status === "started");
      const id = order.order_id;
      const detail = el("div", { class: "order-detail", hidden: !openOrders.has(id) },
        steps(order.status, order.service),
        order.needs_po && order.status !== "cancelled" ? poBox(order) : null,
        qc ? sampleTable(order, l => [el("td", { class: "comment" }, l.remarks || "")], ["Comment"]) :
        el("div", { class: "table-wrap" }, el("table", { class: "lines" },
          el("thead", {}, el("tr", {}, lineHeads(order.service).map(h => el("th", {}, h)))),
          el("tbody", {}, order.lines.map(l => el("tr", {},
            el("td", {}, l.line_id), el("td", {}, l.status), el("td", {}, l.service_name),
            el("td", {}, l.template.source), el("td", {}, l.template.name || ""), el("td", {}, l.template.label || ""),
            el("td", {}, l.template.size == null ? "" : String(l.template.size)),
            el("td", {}, l.template.concentration == null ? "" : String(l.template.concentration)),
            el("td", {}, l.primer.source), el("td", {}, l.primer.name || ""), el("td", {}, l.primer.label || ""),
            el("td", { class: "comment" }, l.remarks || "")))))),
        order.staff_remarks ? el("p", { class: "small" }, el("b", {}, "Lab: "), order.staff_remarks) : null,
        mine ? orderRemark(order) : (order.remarks
          ? el("p", { class: "muted small" }, order.remarks) : null));
      const toggle = el("button", {
        class: "order-no" + (detail.hidden ? "" : " open"), "aria-expanded": String(!detail.hidden),
        onclick: () => {
          detail.hidden = !detail.hidden;
          toggle.classList.toggle("open", !detail.hidden);
          toggle.setAttribute("aria-expanded", String(!detail.hidden));
          if (detail.hidden) openOrders.delete(id); else openOrders.add(id);
        },
      }, "#" + id);
      const count = order.lines.length;
      list.append(el("div", { class: "order-row" },
        el("div", { class: "order-head" },
          toggle,
          el("span", { class: "status " + order.status.replace(/ /g, "-") }, order.status),
          el("span", { class: "small" }, qc ? "Sample QC" + (order.qc ? " · " + order.qc.lab : "") : order.service_name),
          el("span", { class: "muted small" }, count + (count === 1 ? " sample" : " samples")),
          el("span", { class: "muted small" }, order.group_name + (mine ? "" : " · " + order.by)),
          el("span", { class: "muted small" }, (order.created_at || "").replace("T", " ").slice(0, 16)),
          el("span", { class: "grow" }),
          printable ? el("button", { onclick: () => renderLabels(order) }, "Print labels") : null,
          // Until its labels are printed the order is still the researcher's
          // to change (the bench, 2026-12-14).
          mine && !qc && order.status === "new"
            ? el("button", { class: "link", onclick: () => renderOrderForm(null, null, null, order) }, "Edit")
            : null,
          mine ? el("button", { class: "link", onclick: () => renderOrderForm(null, order) }, "Repeat") : null,
          mine && order.status === "new"
            ? el("button", { class: "link", onclick: () => cancelOrder(id) }, "Cancel")
            : null),
        detail));
    }
    box.append(list);
    return box;
  }

  async function cancelOrder(orderId) {
    const reply = await call("cancel", { order_id: orderId }, "");
    if (!reply) return;
    if (!reply.ok) return renderHome(reply.error);
    setOrders(reply.data);
    renderHome();
  }

  // ---------------------------------------------------------------- labels
  //
  // Printed in the browser, one 38 x 12 mm CRYO-TAG per page, laid out like the
  // lab's own stickers: the date up the left edge, then the label in bold, the
  // tube's name and the PI. Printing starts the order.

  // The labels an order needs: its own new templates and primers, each once.
  // A template or primer from an earlier order is already at the centre, like
  // a core primer, so it gets none (Nitsan, 2026-09-17). Nothing to tick.
  async function renderLabels(order, message) {
    setTab("My orders");
    const tubes = labelsOf(order);
    const go = el("button", { class: "primary" }, tubes.length ? "Print " + tubes.length : "No labels needed");
    if (!tubes.length && order.status !== "new") go.disabled = true;
    // Labels are printed at the centre's own printer, on the one computer that
    // has it (the bench, 2026-09-23). Elsewhere the button waits.
    const here = tubes.length ? await Dymo.printer().catch(() => null) : "no labels";
    if (!here) {
      go.disabled = true;
      go.textContent = "Print at the ATGC label station";
    }
    go.addEventListener("click", async () => {
      // The server numbers the labels as they are printed (Nitsan,
      // 2026-12-03), so it is asked first and the stickers carry its numbers.
      const printed = await markPrinted(order, tubes);
      if (!printed) return;
      if (printed.error) return renderLabels(order, printed.error);
      if (printed.tubes.length) await printStickers(printed.order, printed.tubes);
      renderHome();
    });

    show(el("h2", {}, "Labels · #" + order.order_id),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        tubes.length ? el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {}, tubes.map(t => el("tr", {},
          el("td", {}, el("strong", {}, t.label || "")), el("td", {}, t.name || ""))))))
          : null,
        el("div", { class: "row", style: "margin-top:10px" }, go,
          el("button", { class: "link", onclick: () => renderHome() }, "Back"),
          // The bench may still need a sheet of labels from another machine.
          !here && state.me.staff ? el("button", {
            class: "link",
            onclick: async () => {
              const printed = await markPrinted(order, tubes);
              if (!printed) return;
              if (printed.error) return renderLabels(order, printed.error);
              printSheet(printed.tubes.map(t => [printed.order, t]));
              renderHome();
            },
          }, "Print here instead") : null)));
  }

  // Tell the server these labels are being printed: it numbers any tube that
  // has no number yet and starts the order. Gives back the order as it is now,
  // with its labels, or the error to show.
  async function markPrinted(order, tubes) {
    const reply = await call("labels_printed", { order_id: order.order_id, tube_ids: tubes.map(t => t.tube_id) }, "");
    if (!reply) return null;
    if (!reply.ok) return { error: reply.error };
    setOrders(reply.data);
    const now = [...reply.data.mine, ...reply.data.group].find(o => o.order_id === order.order_id) || order;
    const wanted = new Set(tubes.map(t => t.tube_id));
    return { order: now, tubes: labelsOf(now).filter(t => wanted.has(t.tube_id)) };
  }

  // An order's own new tubes, each once - what its labels are.
  function labelsOf(order) {
    const seen = new Map();
    for (const l of order.lines) {
      for (const t of [l.template, l.primer]) {
        if (t.new && t.tube_id && !seen.has(t.tube_id)) seen.set(t.tube_id, t);
      }
    }
    return [...seen.values()];
  }

  // On the computer with the lab's label printer, straight to it; anywhere
  // else, the browser's own printing (Nitsan, 2026-09-23).
  async function printStickers(order, tubes) {
    await printPairs(tubes.map(t => [order, t]));
  }

  async function printPairs(pairs) {
    const done = await Dymo.print(pairs.map(([order, t]) => ({
      label: t.label || "", name: t.name || "", pi: order.pi_name || "",
      date: dateOf(order.created_at),
    }))).catch(e => e);
    if (done === true) return;
    // A DYMO that answered but refused the label: say why. The browser's own
    // printing goes to the DYMO's default label size and prints badly
    // (2026-12-22, order 900030 at the label station).
    if (done instanceof Error) {
      window.alert("The label printer did not print:\n" + (done.name === "AbortError" ? "no answer" : done.message));
      return;
    }
    printSheet(pairs);
  }

  // One sticker per page, for any mix of orders: [[order, tube], ...].
  function printSheet(pairs) {
    let sheet = document.getElementById("print-sheet");
    if (!sheet) {
      sheet = el("div", { id: "print-sheet" });
      document.body.append(sheet);
    }
    sheet.replaceChildren(...pairs.map(([order, t]) => el("div", { class: "sticker" },
      el("div", { class: "sticker-date" }, dateOf(order.created_at)),
      el("div", { class: "sticker-text" },
        el("b", {}, t.label || ""), el("span", {}, t.name || ""), el("span", {}, order.pi_name || "")))));
    window.print();
  }

  // ----------------------------------------------------------------- staff
  //
  // ATGC staff on the page: the bench's labels, plates, orders and waiting
  // groups - the same rules as the staff app, from any PC (Nitsan, 2026-09-17).
  // Managing people and billing stay in the staff app.

  function staffTabs(on) {
    const tab = (name, fn) => el("button", { class: name === on ? "tab on" : "tab", onclick: fn }, name);
    return el("div", { class: "row tabs" },
      tab("Labels", () => renderBench()), tab("Sanger Prep", () => renderPlates()),
      tab("Sanger Orders", () => renderStaffOrders()),
      state.me.qc ? tab("Sample QC", () => renderStaffQc()) : null,
      tab("Groups", () => renderStaffGroups()),
      el("span", { class: "grow" }),
      el("button", { class: "link", onclick: () => renderHome() }, "Back"));
  }

  function download(name, base64) {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const a = el("a", { href: URL.createObjectURL(blob), download: name + ".xlsx" });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function downloadPlate(name) {
    const reply = await call("bench_plate_file", { name }, "");
    if (!reply) return;
    if (!reply.ok) return renderPlates(reply.error);
    download(reply.data.name, reply.data.data);
  }

  async function renderPlates(message, data) {
    setTab("Admin");
    let view = data;
    if (!view) {
      const reply = await call("bench_plates", {}, "");
      if (!reply) return;
      if (!reply.ok) return renderHome(reply.error);
      view = reply.data;
    }
    const exportNow = async () => {
      const reply = await call("bench_export", {}, "");
      if (!reply) return;
      if (!reply.ok) return renderPlates(reply.error, view);
      for (const f of reply.data.made) {
        if (f.data) download(f.name, f.data); else await downloadPlate(f.name);
      }
      renderPlates(reply.data.made.length ? null : "Nothing to export: no started order.", reply.data);
    };
    show(staffTabs("Sanger Prep"),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        el("div", { class: "row" }, el("button", { class: "primary", onclick: exportNow }, "Export")),
        view.plates.length ? el("div", { class: "table-wrap", style: "margin-top:12px" }, el("table", {},
          el("thead", {}, el("tr", {}, ["Plate", "Kind", "Wells", "Made", ""].map(h => el("th", {}, h)))),
          el("tbody", {}, view.plates.map(p => el("tr", {},
            el("td", {}, el("strong", {}, p.name)), el("td", {}, (p.family || "").toUpperCase()),
            el("td", {}, String(p.wells)), el("td", {}, (p.created_at || "").replace("T", " ").slice(0, 16)),
            el("td", {}, p.file ? el("button", { class: "link", onclick: () => downloadPlate(p.name) }, "Download") : "")))))) : null));
  }

  async function renderStaffOrders(message, filters) {
    setTab("Admin");
    const f = filters || { status: [], group_id: "", q: "" };
    const chosen = Array.isArray(f.status) ? f.status : (f.status ? [f.status] : []);
    const reply = await call("staff_orders", Object.assign({}, f, { status: chosen, kind: "sanger" }), "");
    if (!reply) return;
    if (!reply.ok) return renderHome(reply.error);
    const view = reply.data;
    // Several statuses at once (the bench, 2026-09-23).
    const status = el("select", { multiple: true, size: "5" },
      ["new", "started", "in process", "submitted", "waiting for PO", "completed", "cancelled"].map(x =>
        el("option", { value: x, selected: chosen.includes(x) }, x)));
    const group = el("select", {}, el("option", { value: "" }, ""),
      view.groups.map(g => el("option", { value: g.group_id, selected: f.group_id === g.group_id }, g.name)));
    const q = el("input", { value: f.q, placeholder: "Order, name or email", list: "people", autocomplete: "off" });
    const people = el("datalist", { id: "people" }, (view.people || []).map(p => el("option", { value: p })));
    show(staffTabs("Sanger Orders"),
      message ? errorLine(message) : null,
      el("form", {
        class: "card row", onsubmit: e => {
          e.preventDefault();
          renderStaffOrders(null, {
            status: [...status.selectedOptions].map(o => o.value),
            group_id: group.value, q: q.value.trim(),
          });
        },
      }, el("label", {}, "Status", status), el("label", {}, "Group", group),
        el("label", { class: "grow" }, "Find", q, people),
        el("button", { class: "primary", type: "submit" }, "Show")),
      el("div", { class: "card" },
        view.orders.length ? el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {}, el("tr", {}, ["Order", "Placed", "Status", "Group", "By", "New lines", "Comment"].map(h => el("th", {}, h)))),
          el("tbody", {}, view.orders.map(o => el("tr", {},
            el("td", {}, el("button", { class: "link", onclick: () => renderStaffOrder(o.order_id, null, f) }, "#" + o.order_id)),
            el("td", {}, (o.created_at || "").replace("T", " ").slice(0, 16)),
            el("td", {}, el("span", { class: "status " + o.status.replace(/ /g, "-") }, o.status)),
            el("td", {}, o.group_name || ""), el("td", {}, o.by || ""), el("td", {}, String(o.lines)),
            el("td", { class: "comment" }, o.remarks || "")))))) : el("p", { class: "muted" }, "—"),
        view.more ? el("p", { class: "muted small" }, "Newest " + view.orders.length + " shown.") : null));
  }

  // Staff's note on one line, saved when the box is left. Researchers write on
  // the order, staff on the line (the bench, 2026-09-23).
  function staffRemark(line, act) {
    const box = el("input", { class: "comment-input", maxlength: "200", value: line.remarks || "",
      title: line.remarks_at ? "Written " + dateOf(line.remarks_at) : "" });
    box.addEventListener("change", () => {
      if (box.value.trim() === (line.remarks || "").trim()) return;
      act("staff_line_remarks", { line_id: line.line_id, remarks: box.value });
    });
    return box;
  }

  async function renderStaffOrder(orderId, message, filters, data) {
    setTab("Admin");
    let order = data;
    if (!order) {
      const reply = await call("staff_order", { order_id: orderId }, "");
      if (!reply) return;
      if (!reply.ok) return renderStaffOrders(reply.error, filters);
      order = reply.data.order;
    }
    const act = async (op, args) => {
      const reply = await call(op, Object.assign({ order_id: orderId }, args), "");
      if (!reply) return;
      if (!reply.ok) return renderStaffOrder(orderId, reply.error, filters, order);
      renderStaffOrder(orderId, null, filters, reply.data.order);
    };
    const open = order.status !== "completed" && order.status !== "cancelled";
    const skip = l => open && l.status !== "Done"
      ? el("button", { class: "link", onclick: () => act("staff_line", { line_id: l.line_id, skip: l.status !== "Skip" }) },
        l.status === "Skip" ? "Unskip" : "Skip")
      : null;
    const qcTable = order.service === QC ? sampleTable(order, l => [
      el("td", { class: "comment" }, staffRemark(l, act)), el("td", {}, skip(l))], ["Comment", ""]) : null;
    show(staffTabs("Sanger Orders"),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        el("div", { class: "row" },
          el("strong", {}, "#" + order.order_id),
          el("span", { class: "status " + order.status.replace(/ /g, "-") }, order.status),
          el("span", { class: "muted small" }, order.group_name + " · " + (order.by || "") + " · " + (order.by_email || "")),
          el("span", { class: "muted small" }, "Budget " + (order.budget || "")),
          el("span", { class: "grow" }),
          order.status === "new" && order.service !== QC
            ? el("button", { onclick: () => renderStaffEdit(order, filters) }, "Edit") : null,
          open ? el("button", {
            onclick: () => { if (confirm("Cancel order #" + order.order_id + "?")) act("staff_cancel", {}); },
          }, "Cancel order") : null,
          el("button", { class: "link", onclick: () => renderStaffOrders(null, filters) }, "All orders")),
        qcTable ? qcSummary(order) : null,
        qcTable ||
        el("div", { class: "table-wrap", style: "margin-top:10px" }, el("table", { class: "lines" },
          el("thead", {}, el("tr", {}, lineHeads(order.service).map(h => el("th", {}, h)), el("th", {}, ""))),
          el("tbody", {}, order.lines.map(l => el("tr", {},
            el("td", {}, l.line_id), el("td", {}, l.status), el("td", {}, l.service_name),
            el("td", {}, l.template.source), el("td", {}, l.template.name || ""), el("td", {}, l.template.label || ""),
            el("td", {}, l.template.size == null ? "" : String(l.template.size)),
            el("td", {}, l.template.concentration == null ? "" : String(l.template.concentration)),
            el("td", {}, l.primer.source), el("td", {}, l.primer.name || ""), el("td", {}, l.primer.label || ""),
            el("td", { class: "comment" }, staffRemark(l, act),
              l.repeats ? el("span", { class: "status started" }, " repeat " + l.repeats) : null),
            el("td", {}, el("div", { class: "row nowrap" },
              (l.status === "In Work" || l.status === "Done") && order.status !== "cancelled"
                ? el("button", {
                  class: "link", onclick: () => { if (confirm("Run line " + l.line_id + " again?")) act("staff_line", { line_id: l.line_id, repeat: true }); },
                }, "Repeat") : null,
              open && l.status !== "Done"
                ? el("button", { class: "link", onclick: () => act("staff_line", { line_id: l.line_id, skip: l.status !== "Skip" }) },
                  l.status === "Skip" ? "Unskip" : "Skip")
                : null))))))),
        order.remarks ? el("p", { class: "muted small" }, order.remarks) : null));
  }

  // Staff change a new order for the researcher, before its labels are
  // printed (Nitsan, 2026-12-17): names, sizes, primers, lines in or out. A
  // tube nothing was changed on is kept; one changed is a new tube with what
  // the old one had. The bench's note and Skip stay on a line it keeps.
  function renderStaffEdit(order, filters, message, typed) {
    setTab("Admin");
    const plain = v => (v === null || v === undefined) ? "" : String(v);
    const old = {};
    order.lines.forEach(l => { old[l.line_id] = l; });
    const rows = typed || order.lines.map(l => ({
      from: l.line_id, service: l.service, template: l.template.name || "",
      size: plain(l.template.size), conc: plain(l.template.concentration),
      core: l.primer.label === "N/A" ? (l.primer.name || "") : "",
      primer: l.primer.label === "N/A" ? "" : (l.primer.name || ""), remove: false,
    }));
    const sanger = state.me.services.filter(x => x.id !== QC);
    const blank = () => ({ from: "", service: rows.length ? rows[rows.length - 1].service : sanger[0].id,
      template: "", size: "", conc: "", primer: "", core: "", remove: false });
    if (!typed) rows.push(blank());
    const input = (row, key, attrs) => {
      const box = el("input", Object.assign({ value: row[key] }, attrs || {}));
      box.addEventListener("input", () => { row[key] = box.value.trim(); });
      return box;
    };
    const select = (row, key, options) => {
      const box = el("select", {}, options.map(([value, name]) => el("option", { value, selected: value === row[key] }, name)));
      box.addEventListener("change", () => { row[key] = box.value; });
      return box;
    };
    const tube = (was, name, attrs) => {
      if (was && was.tube_id && name === (was.name || "")
          && Object.keys(attrs).every(k => plain((was.attrs || {})[k]) === attrs[k])) return { tube_id: was.tube_id };
      return { name, attrs: Object.assign({}, (was && was.attrs) || {}, attrs), new: true };
    };
    const save = async () => {
      const lines = rows.filter(r => !r.remove && (r.from || r.template || r.primer || r.core)).map(r => {
        const was = old[r.from] || {};
        const primer = was.primer && was.primer.label !== "N/A" ? was.primer : null;
        return {
          from: r.from, service: r.service,
          template: tube(was.template, r.template, { insert_length: r.size, concentration: r.conc }),
          primer: r.core ? { core: r.core } : tube(primer, r.primer, {}),
        };
      });
      const reply = await call("staff_edit_order", { order_id: order.order_id, lines }, "");
      if (!reply) return;
      if (!reply.ok) return renderStaffEdit(order, filters, reply.error, rows);
      renderStaffOrder(order.order_id, null, filters, reply.data.order);
    };
    const cores = [["", ""]].concat((state.me.core_primers || []).map(c => [c, c]));
    const body = el("tbody", {});
    const draw = () => {
      body.replaceChildren(...rows.map(r => {
        const gone = el("input", { type: "checkbox", checked: r.remove });
        gone.addEventListener("change", () => { r.remove = gone.checked; });
        return el("tr", {},
          el("td", {}, r.from),
          el("td", {}, select(r, "service", sanger.map(x => [x.id, x.name]))),
          el("td", {}, input(r, "template", { maxlength: "120" })),
          el("td", {}, input(r, "size", { inputmode: "decimal", size: "6" })),
          el("td", {}, input(r, "conc", { inputmode: "decimal", size: "6" })),
          el("td", {}, input(r, "primer", { maxlength: "120" })),
          el("td", {}, select(r, "core", cores)),
          el("td", {}, r.from ? gone : null));
      }));
    };
    draw();
    show(staffTabs("Sanger Orders"),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        el("div", { class: "row" },
          el("strong", {}, "#" + order.order_id),
          el("span", { class: "status " + order.status.replace(/ /g, "-") }, order.status),
          el("span", { class: "muted small" }, order.group_name + " · " + (order.by || ""))),
        el("div", { class: "table-wrap", style: "margin-top:10px" }, el("table", { class: "lines" },
          el("thead", {}, el("tr", {}, ["Line", "Service", "Template", "Size (bps)", "Conc", "Primer", "Core primer", "Remove"]
            .map(h => el("th", {}, h)))),
          body)),
        el("div", { class: "row", style: "margin-top:10px" },
          el("button", { class: "primary", onclick: save }, "Save"),
          el("button", { onclick: () => { rows.push(blank()); draw(); } }, "Add line"),
          el("button", { class: "link", onclick: () => renderStaffOrder(order.order_id, null, filters) }, "Back"))));
  }

  // ------------------------------------------------------------ Sample QC
  //
  // The bench's Sample QC on the page, as in the admin app (Nitsan,
  // 2026-10-18): one lab's orders at a time, remembered in this browser;
  // new, submitted, completed; the lab's remarks on the order and on each
  // sample; result files sent up in pieces through the letterbox, and on to the
  // researcher's folder when the order is completed.
  const QC_LAB_KEY = "atgc-qc-lab";

  function qcLab() {
    const labs = (state.me.qc || {}).labs || [];
    let lab = "";
    try { lab = localStorage.getItem(QC_LAB_KEY) || ""; } catch (e) { /* not remembered */ }
    return labs.includes(lab) ? lab : (labs[0] || "");
  }

  async function renderStaffQc(message, filters) {
    setTab("Admin");
    const f = filters || { status: [], q: "" };
    const lab = qcLab();
    const reply = await call("staff_orders", { kind: "qc", lab, status: f.status, q: f.q }, "");
    if (!reply) return;
    if (!reply.ok) return renderHome(reply.error);
    const view = reply.data;
    const labs = (state.me.qc || {}).labs || [];
    const status = el("select", { multiple: true, size: "4" },
      ["new", "submitted", "waiting for PO", "completed", "cancelled"].map(x =>
        el("option", { value: x, selected: f.status.includes(x) }, x)));
    const q = el("input", { value: f.q, placeholder: "Order, name or email", list: "people", autocomplete: "off" });
    const people = el("datalist", { id: "people" }, (view.people || []).map(p => el("option", { value: p })));
    const measure = o => [o.qc && o.qc.qubit ? "Qubit" : null, o.qc && o.qc.tapestation ? "TapeStation" : null]
      .filter(Boolean).join(" + ");
    show(staffTabs("Sample QC"),
      message ? errorLine(message) : null,
      el("div", { class: "row tabs" }, labs.map(x => el("button", {
        class: x === lab ? "tab on" : "tab",
        onclick: () => {
          try { localStorage.setItem(QC_LAB_KEY, x); } catch (e) { /* not remembered */ }
          renderStaffQc(null, f);
        },
      }, x))),
      el("form", {
        class: "card row", onsubmit: e => {
          e.preventDefault();
          renderStaffQc(null, { status: [...status.selectedOptions].map(o => o.value), q: q.value.trim() });
        },
      }, el("label", {}, "Status", status), el("label", { class: "grow" }, "Find", q, people),
        el("button", { class: "primary", type: "submit" }, "Show")),
      el("div", { class: "card" },
        view.orders.length ? el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {}, el("tr", {}, ["Order", "Placed", "Status", "Group", "By", "Measure", "Samples", "Comment"]
            .map(h => el("th", {}, h)))),
          el("tbody", {}, view.orders.map(o => el("tr", {},
            el("td", {}, el("button", { class: "link", onclick: () => renderStaffQcOrder(o.order_id, null, f) }, "#" + o.order_id)),
            el("td", {}, (o.created_at || "").replace("T", " ").slice(0, 16)),
            el("td", {}, el("span", { class: "status " + o.status.replace(/ /g, "-") }, o.status)),
            el("td", {}, o.group_name || ""), el("td", {}, o.by || ""), el("td", {}, measure(o)),
            el("td", {}, String(o.samples || 0)), el("td", { class: "comment" }, o.remarks || "")))))) : el("p", { class: "muted" }, "—"),
        view.more ? el("p", { class: "muted small" }, "Newest " + view.orders.length + " shown.") : null));
  }

  // One result file, up in pieces; false if it did not arrive whole.
  async function uploadQcFile(orderId, file, progress) {
    const piece = state.me.qc_piece || 150000;
    const bytes = new Uint8Array(await file.arrayBuffer());
    for (let at = 0; ; at += piece) {
      const part = bytes.subarray(at, at + piece);
      let binary = "";
      for (let i = 0; i < part.length; i += 8192) binary += String.fromCharCode(...part.subarray(i, i + 8192));
      const last = at + piece >= bytes.length;
      progress.textContent = file.name + " · " + Math.round(100 * at / Math.max(bytes.length, 1)) + "%";
      const reply = await call("staff_qc_upload", {
        order_id: orderId, name: file.name, offset: at, last, data: btoa(binary),
      }, "");
      if (!reply || !reply.ok) {
        progress.textContent = reply ? reply.error : "";
        return false;
      }
      if (last) return true;
    }
  }

  async function renderStaffQcOrder(orderId, message, filters, data) {
    setTab("Admin");
    let view = data;
    if (!view) {
      const reply = await call("staff_qc_order", { order_id: orderId }, "");
      if (!reply) return;
      if (!reply.ok) return renderStaffQc(reply.error, filters);
      view = reply.data;
    }
    const order = view.order;
    const act = async (op, args) => {
      const reply = await call(op, Object.assign({ order_id: orderId }, args), "");
      if (!reply) return;
      if (!reply.ok) return renderStaffQcOrder(orderId, reply.error, filters, view);
      renderStaffQcOrder(orderId, null, filters, reply.data);
    };
    const cancelled = order.status === "cancelled";
    const status = el("select", { disabled: cancelled },
      (cancelled ? ["cancelled"] : view.statuses).map(x => el("option", { value: x, selected: x === order.status }, x)));
    const general = el("input", { maxlength: "1000", value: order.staff_remarks || "", disabled: cancelled });
    const boxes = {};
    const remarkBox = l => {
      boxes[l.line_id] = el("input", { class: "comment-input", maxlength: "200", value: l.remarks || "", disabled: cancelled });
      return [el("td", { class: "comment" }, boxes[l.line_id])];
    };

    // Files dropped here, or chosen, go up one after another.
    const progress = el("span", { class: "muted small" });
    const picker = el("input", { type: "file", multiple: true, hidden: true });
    const send = async list => {
      for (const file of list) {
        if (!await uploadQcFile(orderId, file, progress)) return;
      }
      renderStaffQcOrder(orderId, null, filters);
    };
    picker.addEventListener("change", () => send([...picker.files]));
    const drop = el("div", { class: "dropzone", onclick: () => picker.click() }, "Results — drop files here, or click", picker);
    drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); send([...e.dataTransfer.files]); });

    const fileRows = [
      ...view.order.waiting.map(name => el("tr", {}, el("td", {}, name),
        el("td", { class: "muted small" }, order.status === "completed" ? "sending" : "waiting"),
        el("td", {}, el("button", { class: "link", onclick: () => act("staff_qc_unstage", { name }) }, "Remove")))),
      ...view.order.sent.map(name => el("tr", {}, el("td", {}, name), el("td", { class: "muted small" }, "sent"), el("td", {}))),
    ];

    // One Save of everything on the screen; `to` is the status to save.
    const save = to => {
      const remarks = {};
      Object.keys(boxes).forEach(id => { remarks[id] = boxes[id].value; });
      act("staff_qc_save", { status: to, staff_remarks: general.value, remarks });
    };
    // Sending the results completes the order, the remarks saved with it
    // (Nitsan, 2026-12-03).
    const sendButton = view.order.waiting.length && order.status !== "completed"
      ? el("div", { class: "row", style: "margin-top:10px" },
        el("button", { class: "primary", onclick: () => save("completed") }, "Send"))
      : null;

    show(staffTabs("Sample QC"),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        el("div", { class: "row" },
          el("strong", {}, "#" + order.order_id),
          el("span", { class: "status " + order.status.replace(/ /g, "-") }, order.status),
          el("span", { class: "muted small" }, order.group_name + " · " + (order.by || "") + " · " + (order.by_email || "")),
          el("span", { class: "muted small" }, "Budget " + (order.budget || "")),
          el("span", { class: "grow" }),
          el("button", {
            onclick: async () => {
              const reply = await call("staff_qc_form", { order_id: orderId }, "");
              if (reply && reply.ok) download(reply.data.name, reply.data.data);
              else if (reply) renderStaffQcOrder(orderId, reply.error, filters, view);
            },
          }, "Download form"),
          !cancelled && order.status !== "completed" ? el("button", {
            onclick: async () => {
              if (!confirm("Cancel order #" + order.order_id + "?")) return;
              const reply = await call("staff_cancel", { order_id: orderId }, "");
              if (reply && !reply.ok) return renderStaffQcOrder(orderId, reply.error, filters, view);
              renderStaffQcOrder(orderId, null, filters);
            },
          }, "Cancel order") : null,
          el("button", { class: "link", onclick: () => renderStaffQc(null, filters) }, "All QC orders")),
        qcSummary(order),
        order.remarks ? el("p", { class: "muted small" }, "“" + order.remarks + "”") : null),
      cancelled ? null : el("div", { class: "card" }, drop, progress,
        fileRows.length ? el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {}, fileRows))) : null,
        sendButton),
      el("div", { class: "card" },
        el("div", { class: "row" }, el("label", {}, "Status", status),
          el("label", { class: "grow" }, "Lab's remark", general)),
        el("div", { style: "margin-top:10px" }, sampleTable(order, remarkBox, ["Lab's remark"])),
        cancelled ? null : el("div", { class: "row", style: "margin-top:10px" },
          el("button", { class: "primary", onclick: () => save(status.value) }, "Save"))));
  }

  async function renderStaffGroups(message, data) {
    setTab("Admin");
    let view = data;
    if (!view) {
      const reply = await call("staff_groups", {}, "");
      if (!reply) return;
      if (!reply.ok) return renderHome(reply.error);
      view = reply.data;
    }
    const decide = async (g, approve) => {
      if (!approve && !confirm("Turn down " + g.name + "?")) return;
      const reply = await call("staff_group_decide", { group_id: g.group_id, approve }, "");
      if (!reply) return;
      if (!reply.ok) return renderStaffGroups(reply.error, view);
      renderStaffGroups(null, reply.data);
    };
    show(staffTabs("Groups"),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        view.waiting.length ? el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {}, el("tr", {}, ["Group", "PI", "Faculty", "Institute", "Budget", "Manager", "Opened", ""].map(h => el("th", {}, h)))),
          el("tbody", {}, view.waiting.map(g => el("tr", {},
            el("td", {}, g.name), el("td", {}, g.pi_name || ""), el("td", {}, g.faculty || ""), el("td", {}, g.institute || ""),
            el("td", {}, g.budgets.join(", ")), el("td", {}, g.managers.join(", ")),
            el("td", {}, (g.created_at || "").replace("T", " ").slice(0, 16)),
            el("td", {}, el("div", { class: "row" },
              el("button", { class: "primary", onclick: () => decide(g, true) }, "Approve"),
              el("button", { onclick: () => decide(g, false) }, "Turn down")))))))) : el("p", { class: "muted" }, "—")));
  }

  // ----------------------------------------------------------------- bench
  //
  // At the printer, for ATGC staff: every order whose labels are not printed.
  // Not everything placed is brought in on the day, so the bench ticks the
  // orders that arrived and prints theirs (Nitsan, 2026-09-17).

  async function renderBench(message, data) {
    setTab("Admin");
    let orders = data;
    if (!orders) {
      const reply = await call("bench_orders", {}, "");
      if (!reply) return;
      if (!reply.ok) return renderHome(reply.error);
      orders = reply.data.orders;
    }
    const picked = new Set();
    const go = el("button", { class: "primary", disabled: true }, "Print");
    const count = () => {
      const labels = orders.filter(o => picked.has(o.order_id)).reduce((n, o) => n + labelsOf(o).length, 0);
      go.textContent = picked.size ? "Print " + labels + " · " + picked.size + " order" + (picked.size > 1 ? "s" : "") : "Print";
      go.disabled = !picked.size;
    };
    const all = el("input", { type: "checkbox", title: "All" });
    const boxes = orders.map(o => {
      const box = el("input", { type: "checkbox" });
      box.addEventListener("change", () => {
        if (box.checked) picked.add(o.order_id); else picked.delete(o.order_id);
        all.checked = picked.size === orders.length;
        count();
      });
      return box;
    });
    all.addEventListener("change", () => {
      boxes.forEach((b, i) => { b.checked = all.checked; if (all.checked) picked.add(orders[i].order_id); });
      if (!all.checked) picked.clear();
      count();
    });

    go.addEventListener("click", async () => {
      const chosen = orders.filter(o => picked.has(o.order_id));
      // Numbered by the server first, in this order, then printed with its
      // numbers (Nitsan, 2026-12-03).
      const reply = await call("bench_labels_printed", { order_ids: chosen.map(o => o.order_id) }, "");
      if (!reply) return;
      if (!reply.ok) return renderBench(reply.error, orders);
      const pairs = [];
      (reply.data.printed || []).forEach(o => labelsOf(o).forEach(t => pairs.push([o, t])));
      if (pairs.length) await printPairs(pairs);
      renderBench(null, reply.data.orders);
    });

    const rows = [];
    orders.forEach((o, i) => {
      const detail = el("tr", { class: "detail", hidden: true },
        el("td", {}), el("td", { colspan: "6" }, el("div", { class: "table-wrap" }, el("table", { class: "lines" },
          el("tbody", {}, o.lines.map(l => el("tr", {},
            el("td", {}, l.line_id), el("td", {}, l.service_name),
            el("td", {}, l.template.name || ""), el("td", {}, l.template.label || ""),
            el("td", {}, l.primer.name || ""), el("td", {}, l.primer.source === "Core" ? "Core" : (l.primer.label || "")))))))));
      rows.push(el("tr", {},
        el("td", {}, boxes[i]),
        el("td", {}, el("button", { class: "link", onclick: () => { detail.hidden = !detail.hidden; } }, "#" + o.order_id)),
        el("td", {}, (o.created_at || "").replace("T", " ").slice(0, 16)),
        el("td", {}, o.by || ""), el("td", {}, o.group_name || ""),
        el("td", {}, String(o.lines.length)), el("td", {}, String(labelsOf(o).length))));
      rows.push(detail);
    });

    show(staffTabs("Labels"),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        orders.length ? el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {}, el("tr", {}, el("th", {}, all), ["Order", "Placed", "By", "Group", "Lines", "Labels"].map(h => el("th", {}, h)))),
          el("tbody", {}, rows))) : el("p", { class: "muted" }, "—"),
        el("div", { class: "row", style: "margin-top:10px" }, go,
          el("button", { class: "link", onclick: () => renderBench() }, "Refresh"))));
  }

  // --------------------------------------------------------------- profile

  function renderProfile(message) {
    setTab("-");
    const p = (state.me && state.me.person) || {};
    const name = el("input", { required: true, value: p.name || "", autocomplete: "name", placeholder: "Full name, in English" });
    const lab = el("input", { value: p.phone_lab || "", autocomplete: "tel" });
    const mobile = el("input", { value: p.phone_personal || "", autocomplete: "tel" });
    show(el("form", {
      class: "card stack", onsubmit: async e => {
        e.preventDefault();
        const reply = await call("save_profile", { name: name.value, phone_lab: lab.value, phone_personal: mobile.value }, "");
        if (!reply) return;
        if (!reply.ok) return renderProfile(reply.error);
        setMe(reply.data);
        renderHome();
      },
    }, el("h2", {}, "Profile"),
      el("label", {}, "Name", name), el("label", {}, "Lab phone", lab), el("label", {}, "Mobile", mobile),
      el("div", { class: "row" }, el("button", { class: "primary", type: "submit" }, "Save"),
        state.me && state.me.person ? el("button", { type: "button", class: "link", onclick: () => renderHome() }, "Back") : null),
      message ? errorLine(message) : null));
    name.focus();
  }

  // ---------------------------------------------------------------- groups

  function renderOpenGroup(message) {
    setTab("Groups");
    const f = {
      name: el("input", { required: true }),
      pi_name: el("input", { required: true, placeholder: "Surname Name" }),
      institute_kind: el("select", {}, el("option", { value: "technion" }, "Technion"),
        el("option", { value: "other" }, "Another institute")),
      faculty: el("select", { required: true }, el("option", { value: "" }, ""),
        ((state.me && state.me.faculties) || []).map(x => el("option", { value: x }, x))),
      institute: el("input", { placeholder: "Institute or company" }),
      budget: el("input", { required: true }),
      budget_expires: expiryField(),
    };
    // Technion groups have a faculty; other institutes only a name.
    const facultyLabel = el("label", {}, "Faculty", f.faculty);
    const instituteLabel = el("label", { hidden: true }, "Institute", f.institute);
    f.institute_kind.addEventListener("change", () => {
      const technion = f.institute_kind.value === "technion";
      facultyLabel.hidden = !technion; f.faculty.required = technion;
      instituteLabel.hidden = technion; f.institute.required = !technion;
    });
    const statements = budgetStatements();
    const noBudget = el("input", { type: "checkbox" });
    noBudget.addEventListener("change", () => {
      for (const x of [f.budget, f.budget_expires]) { x.required = !noBudget.checked; x.disabled = noBudget.checked; }
      statements.hidden = noBudget.checked;
      for (const x of statements.querySelectorAll("input")) x.required = !noBudget.checked;
    });
    show(el("form", {
      class: "card stack", onsubmit: async e => {
        e.preventDefault();
        const args = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value]));
        args.no_technion_budget = noBudget.checked;
        args.declared = !noBudget.checked;
        const reply = await call("open_group", args, "");
        if (!reply) return;
        if (!reply.ok) return renderOpenGroup(reply.error);
        setMe(reply.data);
        renderHome();
      },
    }, el("h2", {}, "Open a group"),
      el("label", {}, "Group", f.name), el("label", {}, "PI", f.pi_name),
      el("label", {}, "Institute", f.institute_kind), facultyLabel, instituteLabel,
      el("label", {}, "Technion budget", f.budget),
      el("label", {}, "Budget expiration date", f.budget_expires), statements,
      el("label", { class: "tick" }, noBudget, "No Technion budget"),
      el("div", { class: "row" }, el("button", { class: "primary", type: "submit" }, "Open"),
        el("button", { type: "button", class: "link", onclick: () => renderHome() }, "Back")),
      message ? errorLine(message) : null));
    f.name.focus();
  }

  // Groups are never listed: a manager invites people by address.
  async function renderMembers(group, message, data) {
    setTab("Groups");
    let view = data;
    if (!view) {
      const reply = await call("members", { group_id: group.group_id }, "");
      if (!reply) return;
      if (!reply.ok) return renderHome(reply.error);
      view = reply.data;
    }
    const again = async (op, args) => {
      const reply = await call(op, Object.assign({ group_id: group.group_id }, args), "");
      if (!reply) return;
      if (!reply.ok) return renderMembers(group, reply.error, view);
      if (reply.data.left) return refreshMe();          // handed the group over
      renderMembers(group, null, reply.data);
    };
    const address = el("input", { type: "email", required: true, autocomplete: "off" });
    show(el("h2", {}, view.name),
      message ? errorLine(message) : null,
      el("div", { class: "card" },
        el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {},
          view.members.map(m => el("tr", {},
            el("td", {}, m.name), el("td", {}, m.email), el("td", {}, m.phone_lab),
            el("td", {}, m.manager ? el("span", { class: "status approved" }, "manager") : ""),
            el("td", {}, m.manager
              ? el("button", { class: "link", onclick: () => again("set_manager", { email: m.email, manager: false }) }, "Not manager")
              : el("div", { class: "row" },
                  el("button", { class: "link", onclick: () => again("set_manager", { email: m.email, manager: true }) }, "Make manager"),
                  el("button", { class: "link", onclick: () => {
                    if (confirm("Remove " + (m.name || m.email) + " from " + view.name + "?")) again("remove_member", { email: m.email });
                  } }, "Remove"))))),
          view.invited.map(i => el("tr", {},
            el("td", { class: "muted" }, "—"), el("td", {}, i.email), el("td", {}, ""),
            el("td", {}, el("div", { class: "row" },
              el("span", { class: "status pending" }, "invited"),
              el("button", { class: "link", onclick: () => again("withdraw", { email: i.email }) }, "Withdraw"))), el("td", {})))))),
        el("form", {
          class: "row", style: "margin-top:12px", onsubmit: e => {
            e.preventDefault();
            again("invite", { email: address.value.trim() });
          },
        }, address, el("button", { class: "primary", type: "submit" }, "Invite"),
          el("button", { type: "button", class: "link", onclick: () => renderHome() }, "Back"))));
    address.focus();
  }

  // ----------------------------------------------------------------- order

  async function renderOrderForm(message, from, pick, editing) {
    // An order being changed fills the form as a repeat does - but the tubes
    // it brought are still the researcher's own to rename and re-measure, so
    // they come back as typed, not picked (the bench, 2026-12-14).
    if (editing) {
      // `brought`, not `new`: a ready2go tube has no label but is the order's own.
      const typed = t => (t.brought || t.new) ? { name: t.name, size: t.size, concentration: t.concentration } : t;
      from = Object.assign({}, editing, {
        lines: editing.lines.map(l => Object.assign({}, l, {
          template: typed(l.template),
          primer: l.primer.source === "Core" ? l.primer : typed(l.primer),
        })),
      });
    }
    // Sample QC has a form of its own; switching service switches form.
    if ((from && from.service === QC) || (pick && pick.service === QC)) {
      if (state.me.qc) return renderQcForm(message, from, pick);
      from = pick = null;
    }
    setTab("New order");
    warnSuspended("sanger");
    if (!state.tubes) {
      const reply = await call("tubes", {}, "");
      if (!reply) return;
      state.tubes = reply.ok ? reply.data.tubes : [];
    }
    const { groups, group, budget, fillBudgets } = groupAndBudget(from || pick);
    const quote = quoteField(groups, group);

    // One service to an order (the bench, 2026-09-23): chosen here, once, and
    // every line of the order runs it.
    const service = serviceSelect((from || pick || {}).service);   // Sanger's own
    if (editing && (editing.created_at || "") < CONC_RULE_FROM) service.dataset.editing = "1";
    const sizeHead = el("th", {});
    const setSizeHead = () => { sizeHead.replaceChildren(sizeLabel(service.value), star()); };
    service.addEventListener("change", setSizeHead);
    setSizeHead();
    const concHead = el("th", {});
    const setConcHead = () => {
      concHead.replaceChildren(CONC, needsConc(service.value) && !editing ? star() : "");
    };
    service.addEventListener("change", setConcHead);
    setConcHead();

    const body = el("tbody");
    const addRow = from => body.append(lineRow(from, service));
    if (from) from.lines.forEach(l => addRow(l));
    else addRow();
    const remarks = el("textarea", { rows: "3", maxlength: "1000" });
    if (editing) remarks.value = editing.remarks || "";

    // An order being typed is kept in this browser as it is written (the
    // bench, 2026-09-23), so a closed tab or a stray click costs nothing. It
    // never leaves the computer, and it is dropped once the order is placed.
    const draft = {
      key: "atgc-order-draft",
      read: () => { try { return JSON.parse(localStorage.getItem(draft.key) || "null"); } catch (e) { return null; } },
      save: () => {
        if (editing) return;            // a placed order is not a draft
        try {
          localStorage.setItem(draft.key, JSON.stringify({
            service: service.value, group_id: group.value, budget: budget.value,
            remarks: remarks.value, rows: [...body.children].map(tr => tr.toCsv()),
          }));
        } catch (e) { /* a browser that refuses to remember is no reason to stop */ }
      },
      clear: () => { try { localStorage.removeItem(draft.key); } catch (e) { /* as above */ } },
    };

    // What was being typed before, if this is a fresh form.
    const saved = from || pick ? null : draft.read();
    if (saved && (saved.rows || []).length) {
      if (state.me.services.some(s => s.id === saved.service)) service.value = saved.service;
      if (groups.some(g => g.group_id === saved.group_id)) group.value = saved.group_id;
      fillBudgets();
      if ([...budget.options].some(o => o.value === saved.budget)) budget.value = saved.budget;
      setSizeHead();
      remarks.value = saved.remarks || "";
      body.replaceChildren();
      saved.rows.forEach(record => {
        const row = lineRow(null, service);
        body.append(row);
        row.fromCsv(record);
      });
    }

    // The table out to Excel and back (the bench, 2026-09-23).
    const exportCsv = () => downloadCsv("atgc_order.csv",
      csvText([...body.children].map(tr => tr.toCsv()),
        CSV_HEADS.map(h => h === "Size" ? sizeLabel(service.value) : h)));
    const file = el("input", { type: "file", accept: ".csv,text/csv", hidden: true });
    file.addEventListener("change", async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      const records = csvRecords(parseCsv(await chosen.text()));
      file.value = "";
      if (!records.length) return renderOrderForm("That file has no rows.", from);
      body.replaceChildren();
      records.forEach(record => {
        const row = lineRow(null, service);
        body.append(row);
        row.fromCsv(record);
      });
    });

    show(el("form", {
      class: "card", onsubmit: async e => {
        e.preventDefault();
        const lines = [...body.children].map(tr => tr.readLine(service.value));
        const args = { group_id: group.value, budget: budget.value, lines, remarks: remarks.value };
        if (!editing) {
          const sent = await quote.send();
          if (sent.error) {
            document.getElementById("form-error").replaceChildren(document.createTextNode(sent.error));
            return;
          }
          args.quote = sent.quote;
        }
        const reply = editing
          ? await call("edit_order", Object.assign({ order_id: editing.order_id }, args), "")
          : await call("place_order", args, "");
        if (!reply) return;
        if (!reply.ok) {
          const err = document.getElementById("form-error");
          err.replaceChildren(document.createTextNode(reply.error));
          return;
        }
        if (!editing) draft.clear();
        setOrders(reply.data);
        if (editing) openOrders.add(editing.order_id);
        renderHome();
      },
      oninput: () => draft.save(),
      onchange: () => draft.save(),
    }, el("h2", {}, editing ? "Order #" + editing.order_id : "New Sanger order"),
      el("div", { class: "row" }, el("label", {}, "Service", service),
        el("label", {}, "Group", group), el("label", {}, "Budget", budget),
        el("span", { class: "grow" }),
        state.me.core_primers_url
          ? el("a", { class: "button", href: state.me.core_primers_url, target: "_blank", rel: "noopener" }, "Core primers")
          : null),
      editing ? null : quote.box,
      el("div", { class: "table-wrap", style: "margin-top:12px" }, el("table", { class: "lines form" },
        el("thead", {}, el("tr", {}, FORM_HEADS.map(h => h === SIZE ? sizeHead : h === CONC ? concHead
          : el("th", {}, h, REQUIRED_HEADS.includes(h) ? star() : null)))),
        body)),
      el("div", { class: "row", style: "margin-top:8px" },
        el("button", { type: "button", onclick: () => addRow() }, "Add a row"),
        el("span", { class: "grow" }),
        el("button", { type: "button", class: "link", onclick: exportCsv }, "Save as CSV"),
        el("button", { type: "button", class: "link", onclick: () => file.click() }, "Open a CSV"),
        file),
      el("label", { style: "margin-top:12px" }, "Comments", remarks),
      el("div", { class: "row", style: "margin-top:10px" },
        el("button", { class: "primary", type: "submit" }, editing ? "Save" : "Place order"),
        el("button", { type: "button", class: "link", onclick: () => renderHome() }, "Back"),
        saved ? el("button", {
          type: "button", class: "link",
          onclick: () => { draft.clear(); renderOrderForm(); },
        }, "Start again") : null),
      el("p", { class: "error", id: "form-error", role: "alert" }, message || "")));
  }

  // A new budget number and its expiration date, asked over the order form.
  // Resolves to nothing when it is closed.
  function askBudget() {
    return new Promise(done => {
      const code = el("input", { required: true, maxlength: "40" });
      const expires = expiryField();
      // Answered here and not on the dialog's "close" event, which a browser may
      // hold back; that one is only for Esc.
      const finish = given => { if (dlg.open) dlg.close(); dlg.remove(); done(given); };
      const dlg = el("dialog", { class: "popup" }, el("form", {
        class: "stack", style: "text-align:left",
        onsubmit: e => {
          e.preventDefault();
          if (!code.value.trim()) return;
          finish({ code: code.value.trim(), expires: expires.value });
        },
      }, el("label", {}, "Budget number", code), el("label", {}, "Expiration date", expires), budgetStatements(),
        el("div", { class: "row" }, el("button", { class: "primary", type: "submit" }, "Add"),
          el("button", { class: "link", type: "button", onclick: () => finish(null) }, "Cancel"))));
      dlg.addEventListener("close", () => finish(null));
      document.body.append(dlg);
      dlg.showModal();
    });
  }

  // The order's group and budget, as every order form asks them.
  function groupAndBudget(from) {
    const groups = state.me.groups.filter(g => g.status === "approved" && isOpen(g));
    const group = el("select", { required: true }, groups.map(g =>
      el("option", { value: g.group_id, selected: from && from.group_id === g.group_id }, g.name)));
    const budget = el("select", {});
    const ADD = "\u0000add";
    const fillBudgets = () => {
      const g = groups.find(x => x.group_id === group.value) || groups[0];
      if (g && g.not_billed) {                     // ATGC's own group
        budget.replaceChildren(el("option", { value: "" }, "Not billed"));
        return;
      }
      if (g && !g.budgets.length && (g.quote_first || g.no_technion_budget)) {
        budget.replaceChildren(el("option", { value: "" }, g.quote_first ? "By quote" : "Quote at month end"));
        return;
      }
      budget.replaceChildren(...(g ? g.budgets : []).map(b =>
        el("option", { value: b.code, selected: from && from.budget ? from.budget === b.code : b.default },
          b.code + (b.expired ? " — expired" : ""))),
        // Budgets change, sometimes yearly: whoever keeps the group's adds one
        // here, without leaving the order (Nitsan, 2026-10-22).
        g && g.edit_budgets ? el("option", { value: ADD }, "Add a budget…") : null);
    };
    group.addEventListener("change", fillBudgets);
    budget.addEventListener("change", async () => {
      if (budget.value !== ADD) return;
      const added = await askBudget();
      if (added) {
        const code = added.code;
        const reply = await call("budget", { do: "add", group_id: group.value, code, expires: added.expires, declared: true }, "");
        if (reply && reply.ok) {
          setMe(reply.data);
          groups.splice(0, groups.length, ...state.me.groups.filter(x => x.status === "approved" && isOpen(x)));
          fillBudgets();
          budget.value = code;
          return;
        }
        if (reply) alert(reply.error);
      }
      fillBudgets();
    });
    fillBudgets();
    return { groups, group, budget, fillBudgets };
  }

  // The quote a group outside the Technion uploads with its order or booking
  // (Nitsan, 2026-12-29). Hidden for every other group. `send` puts the file up
  // and answers with the name the order takes it by, or why it could not.
  const QUOTE_MAX = 5 * 1024 * 1024;
  function quoteField(groups, group, kept, booking) {
    const po = el("div", { class: "small", hidden: true },
      "The purchase order is uploaded to the order after it is placed. Results are sent once the ATGC approves it.");
    const file = kept || el("input", { type: "file", accept: ".pdf,.png,.jpg,.jpeg", "aria-label": "Quote" });
    const contact = () => el("a", { href: "mailto:nitsanf@technion.ac.il" }, "nitsanf@technion.ac.il");
    const box = el("div", { class: "card plain", style: "margin:12px 0" },
      el("label", {}, "Quote", star(), file),
      el("div", { class: "small" }, "Orders can be placed only with a valid quote. Please contact ", contact(), "."),
      booking ? null : po);
    const chosenGroup = () => groups.find(g => g.group_id === group.value) || {};
    const needed = () => !!chosenGroup().quote_first;
    const show = () => { box.hidden = !needed(); po.hidden = chosenGroup().billing_rule !== "po"; };
    group.addEventListener("change", show);
    show();
    const send = async () => {
      if (!needed()) return { quote: "" };
      const chosen = file.files[0];
      if (!chosen) return { error: "Orders can be placed only with a valid quote. Please contact nitsanf@technion.ac.il." };
      const sent = await sendFile("upload_quote", chosen, "quote");
      return sent.error ? sent : { quote: sent.data.quote };
    };
    return { box, file, send };
  }

  // Every service that can be ordered now - Sample QC only while the server
  // has its form's rules.
  // The Sanger services. Sample QC and the instruments are ordered on their
  // own pages, chosen from "New order" (Nitsan, 2026-10-18).
  function serviceSelect(chosen) {
    return el("select", { required: true }, state.me.services
      .filter(s => s.id !== QC)
      .map(s => el("option", { value: s.id, selected: chosen === s.id }, s.name)));
  }

  // ------------------------------------------------------------- new order
  //
  // Three ways in, each to a page of its own: Sanger sequencing, Sample QC,
  // and booking an instrument (Nitsan, 2026-10-18).
  function orderTiles() {
    warned.clear();
    const instruments = [...new Set((state.me.instruments || []).map(i => i.kind || i.short))].join(" · ");
    // Nothing is ordered here before the launch day; the server refuses it too
    // (Nitsan, 2026-12-29).
    const opens = state.me.opens && new Date(state.me.opens + "T00:00").toLocaleDateString("en-GB",
      { day: "numeric", month: "long", year: "numeric" });
    const tile = (title, what, fn, until) => el("button", { class: "tile", onclick: fn, disabled: !!opens },
      el("b", {}, title), el("span", { class: "muted small" }, opens ? "Opens " + opens + " · until then, " + until : what));
    return el("div", { class: "tiles" },
      tile("Sanger sequencing", "PCR · Plasmid · Ready2go", () => renderOrderForm(), "Bookitlab"),
      state.me.qc ? tile("Sample QC", "Qubit · TapeStation", () => renderQcForm(), "the submission form") : null,
      instruments ? tile("Book an instrument", instruments, () => renderBooking(), "Bookitlab") : null);
  }

  function renderNewOrder() {
    setTab("New order");
    show(el("h2", {}, "New order"), orderTiles());
  }

  function renderQcForm(message, from, pick) {
    setTab("New order");
    warnSuspended("sample_qc");
    const rules = state.me.qc;
    const L = rules.labels;
    const { groups, group, budget, fillBudgets } = groupAndBudget(from || pick);
    const quote = quoteField(groups, group);

    const choice = (options, value) => el("select", {},
      options.map(o => el("option", { value: o, selected: o === value }, o)));
    const was = (from && from.qc) || {};
    const lab = el("select", { required: true },
      rules.labs.map(x => el("option", { value: x, selected: was.lab === x }, x)));
    lab.addEventListener("change", () => warnSuspended("sample_qc", lab.value));
    const qubit = choice(["No", "Yes"], was.qubit ? "Yes" : "No");
    const qubitKit = choice([""].concat(rules.qubit_kits), was.qubit_kit || "");
    const ts = choice(["No", "Yes"], was.tapestation ? "Yes" : "No");
    const tsType = choice([""].concat(Object.keys(rules.tapestation_kits)), was.ts_type || "");
    const tsKit = el("select", {});
    const tsOther = el("input", { maxlength: "200", value: was.ts_kit_other || "" });
    const field = (label, control) => el("label", {}, label, control);
    const qubitKitBox = field(L.qubit_kit, qubitKit);
    const tsTypeBox = field(L.ts_type, tsType);
    const tsKitBox = field(L.ts_kit, tsKit);
    const tsOtherBox = el("label", { class: "grow" }, L.ts_other, tsOther);
    const fillKits = keep => {
      const kits = rules.tapestation_kits[tsType.value] || [];
      tsKit.replaceChildren(...[""].concat(kits).map(k => el("option", { value: k, selected: k === keep }, k)));
    };
    fillKits(was.ts_kit);

    const body = el("tbody");
    const head = el("tr");
    const ordered = () => ({ qubit: qubit.value === "Yes", tapestation: ts.value === "Yes" });

    // A sample row keeps every field, shown or not, so switching an instrument
    // on and off loses nothing typed.
    const sampleRow = data => {
      const d = data || {};
      const inputs = {
        name: el("input", { required: true, autocomplete: "off", spellcheck: "false", value: d.name || "" }),
        ngul: el("input", { inputmode: "decimal", value: d.ngul == null ? "" : String(d.ngul) }),
        quantified_by: choice([""].concat(rules.quantified_by), d.quantified_by || ""),
        instrument: choice(["Both", "Qubit", "TapeStation"], d.instrument || "Both"),
        remarks: el("input", { maxlength: "200", value: d.remarks || "" }),
      };
      const cells = {};
      QC_FIELDS.forEach(([key]) => {
        cells[key] = el("td", { class: key === "ngul" ? "narrow" : "" }, inputs[key]);
      });
      const tr = el("tr", {}, QC_FIELDS.map(([key]) => cells[key]),
        el("td", {}, el("div", { class: "row nowrap" },
          el("button", {
            type: "button", class: "danger", title: "Remove",
            onclick: () => { if (body.children.length > 1) tr.remove(); },
          }, "×"),
          el("button", { type: "button", title: "Copy", onclick: () => tr.after(sampleRow(tr.read())) }, "+"))));
      tr.read = () => {
        const out = {};
        QC_FIELDS.forEach(([key]) => { out[key] = inputs[key].value.trim(); });
        return out;
      };
      tr.instrument = () => inputs.instrument.value;
      tr.reshape = (keys, on) => {
        QC_FIELDS.forEach(([key]) => { cells[key].hidden = !keys.includes(key); });
        // A sample the Qubit measures is not asked its concentration.
        const ours = on.qubit && on.tapestation && inputs.instrument.value !== "TapeStation";
        [inputs.ngul, inputs.quantified_by].forEach(box => {
          box.disabled = ours;
          box.title = ours ? "Measured by the lab" : "";
        });
      };
      inputs.instrument.addEventListener("change", () => reshape());
      // Several lines pasted from Excel fill several rows, column for column.
      inputs.name.addEventListener("paste", e => {
        const text = (e.clipboardData || window.clipboardData).getData("text");
        if (!/[\r\n]/.test(text.trim())) return;
        e.preventDefault();
        const keys = qcColumns(ordered(), [...body.children].map(r => r.instrument())).map(c => c[0]);
        let at = tr;
        text.replace(/\r/g, "").split("\n").filter(r => r.trim()).forEach((r, i) => {
          // A pasted line is the whole row: a column it leaves out is emptied.
          const cells = r.split("\t");
          const values = {};
          keys.forEach((key, n) => { values[key] = (cells[n] || "").trim(); });
          const row = i === 0 ? tr : sampleRow({});
          if (i) { at.after(row); at = row; }
          row.fill(values);
        });
        reshape();
      });
      tr.fill = values => Object.keys(values).forEach(key => {
        const v = values[key];
        const box = inputs[key];
        if (box.tagName === "SELECT") {
          // An instrument left blank is Both, the form's default.
          const found = [...box.options].find(o => o.value.toLowerCase() === v.toLowerCase());
          box.value = found ? found.value : key === "instrument" ? "Both" : "";
        } else box.value = v;
      });
      return tr;
    };

    const reshape = () => {
      const on = ordered();
      qubitKitBox.hidden = !on.qubit;
      tsTypeBox.hidden = !on.tapestation;
      tsKitBox.hidden = !on.tapestation || !tsType.value;
      tsOtherBox.hidden = !on.tapestation || tsKit.value !== "Other";
      qubitKit.required = on.qubit;
      tsType.required = tsKit.required = on.tapestation;
      tsOther.required = !tsOtherBox.hidden;
      const keys = qcColumns(on, [...body.children].map(tr => tr.instrument())).map(c => c[0]);
      head.replaceChildren(...QC_FIELDS.filter(([k]) => keys.includes(k)).map(([, h]) => el("th", {}, h)), el("th", {}, ""));
      [...body.children].forEach(tr => tr.reshape(keys, on));
    };
    [qubit, ts, tsKit].forEach(x => x.addEventListener("change", reshape));
    tsType.addEventListener("change", () => { fillKits(""); reshape(); });

    const remarks = el("textarea", { rows: "3", maxlength: "1000" });
    remarks.value = (from && from.remarks) || "";
    const addRow = data => { const tr = sampleRow(data); body.append(tr); return tr; };
    if (from) from.lines.forEach(l => addRow(l.sample));
    else addRow();

    // What is being typed is kept in this browser, as on the Sanger form.
    const draft = {
      key: "atgc-qc-draft",
      read: () => { try { return JSON.parse(localStorage.getItem(draft.key) || "null"); } catch (e) { return null; } },
      save: () => {
        try {
          localStorage.setItem(draft.key, JSON.stringify({
            group_id: group.value, budget: budget.value, remarks: remarks.value, qc: readQc(),
            rows: [...body.children].map(tr => tr.read()),
          }));
        } catch (e) { /* a browser that refuses to remember is no reason to stop */ }
      },
      clear: () => { try { localStorage.removeItem(draft.key); } catch (e) { /* as above */ } },
    };
    const readQc = () => {
      const on = ordered();
      return {
        lab: lab.value, qubit: on.qubit, tapestation: on.tapestation,
        qubit_kit: on.qubit ? qubitKit.value : "",
        ts_type: on.tapestation ? tsType.value : "", ts_kit: on.tapestation ? tsKit.value : "",
        ts_kit_other: on.tapestation && tsKit.value === "Other" ? tsOther.value.trim() : "",
      };
    };
    const saved = from ? null : draft.read();
    if (saved && (saved.rows || []).length) {
      if (groups.some(g => g.group_id === saved.group_id)) group.value = saved.group_id;
      fillBudgets();
      if ([...budget.options].some(o => o.value === saved.budget)) budget.value = saved.budget;
      const q = saved.qc || {};
      if (rules.labs.includes(q.lab)) lab.value = q.lab;
      qubit.value = q.qubit ? "Yes" : "No";
      qubitKit.value = q.qubit_kit || "";
      ts.value = q.tapestation ? "Yes" : "No";
      tsType.value = q.ts_type || "";
      fillKits(q.ts_kit || "");
      tsOther.value = q.ts_kit_other || "";
      remarks.value = saved.remarks || "";
      body.replaceChildren();
      saved.rows.forEach(r => addRow(r));
    }
    reshape();

    // Ticked before the order can go - the server asks for it too (Nitsan, 2026-10-18).
    const discarded = el("input", { type: "checkbox", required: true });
    // The sample table out to Excel and back, as on the Sanger form: the
    // template is the table as it stands, every column, filled in or not.
    const qcTemplate = () => downloadCsv("atgc_sample_qc.csv", csvText(
      [...body.children].map(tr => { const r = tr.read(); return QC_FIELDS.map(([k]) => r[k]); }),
      QC_FIELDS.map(([, h]) => h)));
    const QC_HEADINGS = {
      name: ["sample name", "sample", "name"], ngul: ["ng/ul", "ng/µl", "concentration", "conc", "conc ng/ul"],
      quantified_by: ["quantified by", "quantified"], instrument: ["instrument requested", "instrument"],
      remarks: ["remarks", "remark", "comment", "comments"],
    };
    const qcFile = el("input", { type: "file", accept: ".csv,text/csv", hidden: true });
    qcFile.addEventListener("change", async () => {
      const chosen = qcFile.files[0];
      qcFile.value = "";
      if (!chosen) return;
      const rows = parseCsv(await chosen.text());
      const heads = (rows[0] || []).map(h => h.trim().toLowerCase());
      const at = {};
      Object.keys(QC_HEADINGS).forEach(key => {
        at[key] = heads.findIndex(h => QC_HEADINGS[key].includes(h));
      });
      const error = document.getElementById("form-error");
      if (at.name < 0) {
        error.textContent = "That file has no Sample name column.";
        return;
      }
      const records = rows.slice(1).filter(r => (r[at.name] || "").trim());
      if (!records.length) {
        error.textContent = "That file has no samples.";
        return;
      }
      body.replaceChildren();
      records.forEach(r => {
        const values = {};
        Object.keys(at).forEach(key => { if (at[key] >= 0) values[key] = (r[at[key]] || "").trim(); });
        addRow({}).fill(values);
      });
      error.textContent = "";
      reshape();
      draft.save();
    });

    const formsLink = state.me.submission_forms_url
      ? el("a", { href: state.me.submission_forms_url, target: "_blank", rel: "noopener" }, "submission form")
      : "submission form";

    show(el("form", {
      class: "card", onsubmit: async e => {
        e.preventDefault();
        const qc = readQc();
        if (!qc.qubit && !qc.tapestation) {
          document.getElementById("form-error").textContent = "Choose at least one measurement - Qubit or TapeStation.";
          return;
        }
        const samples = [...body.children].map(tr => tr.read());
        const sent = await quote.send();
        if (sent.error) {
          document.getElementById("form-error").replaceChildren(document.createTextNode(sent.error));
          return;
        }
        const reply = await call("place_qc_order", {
          quote: sent.quote,
          group_id: group.value, budget: budget.value, qc, samples, remarks: remarks.value,
          discarded_ok: discarded.checked,
        }, "");
        if (!reply) return;
        if (!reply.ok) {
          document.getElementById("form-error").replaceChildren(document.createTextNode(reply.error));
          return;
        }
        draft.clear();
        setOrders(reply.data);
        renderHome();
      },
      oninput: () => draft.save(),
      onchange: () => draft.save(),
    }, el("h2", {}, "New Sample QC order"),
      // Said first and plainly: what is sent for QC does not come back
      // (Nitsan, 2026-10-18).
      el("label", { class: "notice" }, discarded,
        el("span", {}, el("b", {}, "I understand that samples sent for QC are discarded after measurement."),
          " Samples going on to library preparation should come with that application's ", formsLink, " instead.")),
      el("div", { class: "row" },
        el("label", {}, "Group", group), el("label", {}, "Budget", budget),
        el("label", {}, "Lab", lab),
        el("span", { class: "grow" }),
        el("a", { class: "button", href: rules.guide_url, target: "_blank", rel: "noopener" }, "Kit options")),
      quote.box,
      el("p", { class: "muted small" }, rules.note),
      el("div", { class: "row" }, field(L.qubit, qubit), qubitKitBox),
      el("div", { class: "row" }, field(L.tapestation, ts), tsTypeBox, tsKitBox, tsOtherBox),
      el("div", { class: "table-wrap", style: "margin-top:12px" }, el("table", { class: "lines form" },
        el("thead", {}, head), body)),
      el("div", { class: "row", style: "margin-top:8px" },
        el("button", { type: "button", onclick: () => { addRow(); reshape(); } }, "Add a row"),
        el("span", { class: "grow" }),
        el("button", { type: "button", class: "link", onclick: qcTemplate }, "Download template"),
        el("button", { type: "button", class: "link", onclick: () => qcFile.click() }, "Upload CSV"),
        qcFile),
      el("label", { style: "margin-top:12px" }, "Comments", remarks),
      el("div", { class: "row", style: "margin-top:10px" },
        el("button", { class: "primary", type: "submit" }, "Place order"),
        el("button", { type: "button", class: "link", onclick: () => renderHome() }, "Back"),
        saved ? el("button", {
          type: "button", class: "link",
          onclick: () => { draft.clear(); renderQcForm(); },
        }, "Start again") : null),
      el("p", { class: "error", id: "form-error", role: "alert" }, message || "")));
  }

  // ----------------------------------------------------------- instruments
  //
  // Book an instrument: a week of it, a time in it, and your own bookings.
  // Somebody else's time shows only as taken. Times are the lab's local time.
  const pad2 = n => String(n).padStart(2, "0");
  const ymd = d => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  const dayOf = iso => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
  const addDays = (iso, n) => { const d = dayOf(iso); d.setDate(d.getDate() + n); return ymd(d); };
  const weekStart = iso => addDays(iso, -dayOf(iso).getDay());       // the week starts on Sunday
  const timeOf = stamp => (stamp || "").slice(11, 16);
  const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  function whenText(b) {
    return dateOf(b.from) + " " + timeOf(b.from) + "–" +
      (b.until.slice(0, 10) === b.from.slice(0, 10) ? "" : dateOf(b.until) + " ") + timeOf(b.until);
  }

  // Your bookings still to come, on the home page.
  function bookingList() {
    const list = (state.orders && state.orders.bookings) || [];
    if (!list.length) return null;
    return el("div", {}, el("h2", {}, "Bookings"),
      el("div", { class: "card" }, el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {},
        list.map(b => el("tr", {},
          el("td", {}, el("b", {}, b.instrument_name)), el("td", {}, whenText(b)),
          el("td", { class: "muted small" }, b.hours + " h"),
          el("td", {}, el("button", { class: "link", onclick: () => cancelBooking(b) }, "Cancel")))))))));
  }

  async function cancelBooking(b, pick) {
    if (!confirm("Cancel " + b.instrument_name + ", " + whenText(b) + "?")) return;
    const reply = await call("cancel_booking", {
      booking_id: b.booking_id, instrument: b.instrument, start: weekStart(b.from.slice(0, 10)),
    }, "");
    if (!reply) return;
    if (state.orders && reply.ok) state.orders.bookings = reply.data.mine;
    if (pick) return renderBooking(reply.ok ? null : reply.error, pick, reply.ok ? reply.data : null);
    renderHome(reply.ok ? null : reply.error);
  }

  async function renderBooking(message, pick, week) {
    setTab("New order");
    const all = state.me.instruments || [];
    if (!all.length) return renderNewOrder();
    const p = pick || {};
    const chosen = all.find(i => i.id === p.instrument) || all[0];
    warnSuspended([chosen.kind || chosen.short, chosen.id], chosen.where);
    const start = weekStart(p.start || ymd(new Date()));
    if (!week || week.instrument !== chosen.id || week.start !== start) {
      const reply = await call("instrument_week", { instrument: chosen.id, start }, "");
      if (!reply) return;
      if (!reply.ok) return renderHome(reply.error);
      week = reply.data;
    }
    if (state.orders) state.orders.bookings = week.mine;
    const again = (changes, msg, data) => renderBooking(msg || null, Object.assign({}, p, {
      instrument: chosen.id, start, group_id: group.value, budget: budget.value, quote: quote.file,
      date: date.value, from: from.value, length: length.value }, changes), data);

    const instrument = el("select", {}, all.map(i =>
      el("option", { value: i.id, selected: i.id === chosen.id },
        i.name.includes(i.where) ? i.name : i.name + " · " + i.where)));
    instrument.addEventListener("change", () => again({ instrument: instrument.value }));
    const { groups, group, budget } = groupAndBudget(p);
    const quote = quoteField(groups, group, p.quote, true);        // the file chosen stays as the week is browsed

    // The form: a day, a start in quarter hours, and how long.
    const date = el("input", { type: "date", required: true, value: p.date || ymd(new Date()) });
    const quarter = [];
    for (let m = 0; m < 24 * 60; m += 15) quarter.push(pad2(Math.floor(m / 60)) + ":" + pad2(m % 60));
    const from = el("select", {}, quarter.map(t => el("option", { value: t, selected: t === (p.from || "09:00") }, t)));
    const lengths = [];
    for (let m = 15; m <= 12 * 60; m += 15) lengths.push(m);
    const length = el("select", {}, lengths.map(m => el("option", {
      value: String(m), selected: String(m) === String(p.length || 60),
    }, Math.floor(m / 60) + ":" + pad2(m % 60))));
    const samples = chosen.booked === "samples" ? el("input", { inputmode: "numeric", required: true }) : null;

    // The week: each day's bookings, yours marked. A day clicked is the day booked.
    const days = [...Array(7).keys()].map(n => addDays(start, n));
    const onDay = day => week.bookings.filter(b => b.from.slice(0, 10) <= day && b.until.slice(0, 10) >= day
      && !(b.until.slice(0, 10) === day && timeOf(b.until) === "00:00"));
    const grid = el("table", { class: "week" },
      el("thead", {}, el("tr", {}, days.map(d => el("th", { class: d === date.value ? "on" : "" },
        DAY_NAMES[dayOf(d).getDay()] + " " + dateOf(d).slice(0, 5))))),
      el("tbody", {}, el("tr", {}, days.map(d => el("td", {
        class: d === date.value ? "on" : "",
        onclick: () => again({ date: d }),
      }, onDay(d).map(b => el("div", { class: "slot " + (b.mine ? "mine" : "taken") },
        (b.from.slice(0, 10) < d ? "00:00" : timeOf(b.from)) + "–" +
        (b.until.slice(0, 10) > d ? "24:00" : timeOf(b.until)),
        b.mine ? el("span", {}, " yours") : null)))))));

    const book = async e => {
      e.preventDefault();
      const [h, m] = from.value.split(":").map(Number);
      const begin = dayOf(date.value);
      begin.setHours(h, m, 0, 0);
      const end = new Date(begin.getTime() + Number(length.value) * 60000);
      const stamp = d => ymd(d) + "T" + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":00";
      const sent = await quote.send();
      if (sent.error) return again({}, sent.error, week);
      const reply = await call("book_instrument", {
        quote: sent.quote,
        instrument: chosen.id, group_id: group.value, budget: budget.value,
        from: stamp(begin), until: stamp(end), samples: samples ? samples.value : null,
        start: weekStart(date.value),
      }, "");
      if (!reply) return;
      if (!reply.ok) return again({}, reply.error, week);
      again({ start: reply.data.start }, null, reply.data);
    };

    const mine = week.mine || [];
    show(el("form", { class: "card", onsubmit: book },
      el("h2", {}, "Book an instrument"),
      el("div", { class: "row" }, el("label", {}, "Instrument", instrument),
        el("label", {}, "Group", group), el("label", {}, "Budget", budget)),
      quote.box,
      chosen.trained ? null : el("p", { class: "notice plain" }, chosen.notice),
      el("div", { class: "row week-nav" },
        el("button", { type: "button", onclick: () => again({ start: addDays(start, -7) }) }, "‹"),
        el("b", {}, dateOf(days[0]) + " – " + dateOf(days[6])),
        el("button", { type: "button", onclick: () => again({ start: addDays(start, 7) }) }, "›")),
      el("div", { class: "table-wrap" }, grid),
      el("div", { class: "row", style: "margin-top:12px" },
        el("label", {}, "Day", date), el("label", {}, "From", from), el("label", {}, "Hours", length),
        samples ? el("label", {}, "Samples", samples) : null,
        el("button", { class: "primary", type: "submit", disabled: !chosen.trained }, "Book")),
      chosen.cancel_minutes ? el("p", { class: "muted small" },
        "Can be cancelled until " + chosen.cancel_minutes + " minutes before.") : null,
      el("p", { class: "error", role: "alert" }, message || "")),
      mine.length ? el("h2", {}, "Your bookings") : null,
      mine.length ? el("div", { class: "card" }, el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {},
        mine.map(b => el("tr", {},
          el("td", {}, el("b", {}, b.instrument_name)), el("td", {}, whenText(b)),
          el("td", { class: "muted small" }, b.hours + " h"),
          el("td", {}, el("button", { class: "link", onclick: () => cancelBooking(b, Object.assign({}, p, { instrument: chosen.id, start })) }, "Cancel")))))))) : null);
  }

  // ------------------------------------------------------------- the CSV
  //
  // The order table leaves and comes back as a spreadsheet (the bench,
  // 2026-09-23). Only what the researcher fills in travels: no row id, no
  // status, no label - those are the app's to give.
  const CSV_HEADS = ["Template source", "Template name", "Size", "Conc ng/ul",
    "Primer source", "Primer name"];

  function csvText(records, heads) {
    const quote = v => {
      const text = v == null ? "" : String(v);
      return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    };
    // With a BOM, so Excel opens it as UTF-8 (CLAUDE.md).
    return "﻿" + [heads, ...records].map(r => r.map(quote).join(",")).join("\r\n") + "\r\n";
  }

  function parseCsv(text) {
    const rows = [];
    let row = [], field = "", quoted = false;
    const body = text.replace(/^﻿/, "");
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (quoted) {
        if (c === '"' && body[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else if (c !== "\r") field += c;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(v => v.trim()));
  }

  // The file's columns, in the order this page writes them - a heading that is
  // one of ours is matched by name, so a reordered spreadsheet still reads.
  function csvRecords(rows) {
    const head = rows[0].map(h => h.trim().toLowerCase());
    const known = CSV_HEADS.map(h => h.toLowerCase());
    const sizeAt = head.findIndex(h => h.includes("size") || h.includes("length"));
    const at = CSV_HEADS.map((h, n) => {
      if (h === "Size") return sizeAt;
      const found = head.indexOf(known[n]);
      return found < 0 ? n : found;
    });
    const looksLikeHeading = head.some(h => known.includes(h) || h.includes("size") || h.includes("length"));
    return (looksLikeHeading ? rows.slice(1) : rows)
      .map(r => at.map(n => (n >= 0 && r[n] != null ? r[n].trim() : "")));
  }

  function downloadCsv(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
    const a = el("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // One box for a tube: type a name for a new one, or find one of yours by name
  // or label - hundreds of them - and pick it. Typing a name or label that is
  // exactly one of yours picks it too, which is what the server would do anyway.
  //
  // A template's source chooses the mode (Nitsan, 2026-09-22): "new" is a tube
  // the user brings - typed, no list, a new label even under a name used
  // before; "old" is one already at the core - found
  // by name or label and picked from the list, never typed free.
  function tubePicker(kind, labelCell, onPick) {
    const own = () => (state.tubes || []).filter(t => t.kind === kind);
    const input = el("input", { required: true, autocomplete: "off", spellcheck: "false" });
    const list = el("div", { class: "suggest", hidden: true });
    const wrap = el("div", { class: "picker" }, input, list);
    let picked = null;
    let active = -1;
    let mode = "any";
    let trouble = "";                  // "", "unknown" or "ambiguous" (from a CSV)
    const sameAs = typed => own().find(t => t.name === typed) ||
      (typed ? own().find(t => t.label && t.label.toLowerCase() === typed.toLowerCase()) : null) || null;

    // After a CSV is read in, a name that matches nothing of the researcher's
    // goes red and one that matches several goes amber, to be settled by date
    // before the order can be placed (the bench, 2026-09-23).
    const check = () => {
      const typed = input.value.trim();
      const unresolved = mode === "old" && typed && !picked;
      input.classList.toggle("unknown", unresolved && trouble === "unknown");
      input.classList.toggle("ambiguous", unresolved && trouble === "ambiguous");
      input.setCustomValidity(!unresolved ? ""
        : trouble === "unknown" ? "You have not sent a " + kind + " by that name."
          : "Several of yours have that name: pick one by its date.");
    };
    const set = tube => {
      picked = mode === "new" ? null : tube;
      if (picked) input.value = picked.name;
      input.classList.toggle("linked", !!picked);
      labelCell.textContent = picked ? picked.label : (input.value.trim() && mode !== "old" ? "new" : "");
      labelCell.classList.toggle("muted", !picked);
      check();
      onPick(picked);
    };
    const matches = () => {
      if (mode === "new") return [];
      const q = input.value.trim().toLowerCase();
      return own().filter(t => !q || t.name.toLowerCase().includes(q) || t.label.toLowerCase().includes(q)).slice(0, 8);
    };
    const draw = () => {
      const found = matches();
      active = Math.min(active, found.length - 1);
      list.replaceChildren(...found.map((t, i) => el("div", {
        class: "option" + (i === active ? " active" : ""),
        onmousedown: e => { e.preventDefault(); set(t); list.hidden = true; },
      }, el("strong", {}, t.label), " ", t.name, el("span", { class: "muted small" }, " " + dateOf(t.date)))));
      list.hidden = !found.length || document.activeElement !== input;
      if (!list.hidden) {
        // Fixed, not absolute: the table scrolls sideways and would cut it off.
        const r = input.getBoundingClientRect();
        list.style.left = r.left + "px";
        list.style.top = r.bottom + 2 + "px";
      }
    };
    window.addEventListener("scroll", () => { list.hidden = true; }, { passive: true });
    input.addEventListener("focus", draw);
    input.addEventListener("blur", () => { list.hidden = true; });
    input.addEventListener("input", () => {
      set(sameAs(input.value.trim()));
      active = -1;
      draw();
    });
    input.addEventListener("keydown", e => {
      const found = matches();
      if (list.hidden || !found.length) return;
      if (e.key === "ArrowDown") { active = (active + 1) % found.length; draw(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { active = (active - 1 + found.length) % found.length; draw(); e.preventDefault(); }
      else if (e.key === "Enter" && active >= 0) { set(found[active]); list.hidden = true; e.preventDefault(); }
      else if (e.key === "Escape") { list.hidden = true; }
    });
    return {
      node: wrap,
      input,
      pick: set,
      setMode: m => {
        if (m === mode) return;
        mode = m;
        trouble = "";
        input.value = "";
        set(null);
        input.setCustomValidity("");
        input.placeholder = m === "old" ? "name or label" : "";
      },
      // A name read from a CSV: settled here if it can be, flagged if not.
      fromText: text => {
        const typed = (text || "").trim();
        input.value = typed;
        trouble = "";
        if (mode !== "old" || !typed) { set(null); input.value = typed; return; }
        const found = own().filter(t => t.name.toLowerCase() === typed.toLowerCase()
          || t.label.toLowerCase() === typed.toLowerCase());
        if (found.length === 1) { set(found[0]); return; }
        trouble = found.length ? "ambiguous" : "unknown";
        set(null);
        input.value = typed;
        check();
      },
      read: extra => picked
        ? Object.assign({ tube_id: picked.tube_id },
          extra && !isBlank(extra.concentration) && isBlank(picked.concentration)
            ? { attrs: { concentration: extra.concentration } } : {})
        : Object.assign({ name: input.value, attrs: extra }, mode === "new" ? { new: true } : {}),
    };
  }

  function lineRow(from, service) {
    const templateLabel = el("td", { class: "muted" });
    // Required (the bench, 2026-12-14): disabled - and so not asked - when
    // the template is one of the researcher's own, its length on record.
    const size = el("input", { inputmode: "numeric", required: true });
    // Not asked when an order is changed - one placed before the rule is
    // edited as it was (Nitsan, 2026-12-22): the form flags its service select.
    const concNeeded = () => needsConc(service.value) && !service.dataset.editing;
    const conc = el("input", { inputmode: "decimal", required: concNeeded() });
    service.addEventListener("change", () => { conc.required = concNeeded(); });
    let wasPicked = false;
    const template = tubePicker("template", templateLabel, tube => {
      // A tube of yours already has its size and concentration on record -
      // one that has no concentration is asked for it.
      size.disabled = !!tube;
      conc.disabled = !!tube && !isBlank(tube.concentration);
      if (tube) {
        size.value = tube.size == null ? "" : tube.size;
        conc.value = tube.concentration == null ? "" : tube.concentration;
      } else if (wasPicked) {
        size.value = conc.value = "";
      }
      wasPicked = !!tube;
    });
    const sourceSelect = options => el("select", {},
      options.map(([value, text]) => el("option", { value }, text)));
    const templateSource = sourceSelect(TEMPLATE_SOURCES);
    const setTemplateSource = () => template.setMode(templateSource.value === "Previous" ? "old" : "new");
    templateSource.addEventListener("change", setTemplateSource);

    const primerLabel = el("td", { class: "muted" });
    const primerSource = sourceSelect(PRIMER_SOURCES);
    const primer = tubePicker("primer", primerLabel, () => {});
    const coreName = el("select", { required: true, hidden: true },
      el("option", { value: "" }, ""),
      (state.me.core_primers || []).map(name => el("option", { value: name }, name)));
    const primerCell = el("td", {}, primer.node, coreName);
    const setSource = () => {
      const core = primerSource.value === "Core";
      primer.node.hidden = core; primer.input.required = !core;
      coreName.hidden = !core; coreName.required = core;
      primerLabel.textContent = core ? "" : (primerLabel.textContent || "");
      // "User" is a primer they are sending: a typed name, no list to pick from
      // (Nitsan, 2026-09-23). The list belongs to the other two.
      if (!core) primer.setMode(primerSource.value === "Previous" ? "old" : "new");
    };
    primerSource.addEventListener("change", setSource);

    if (from) {
      const find = t => t.tube_id && (state.tubes || []).find(x => x.tube_id === t.tube_id);
      const t = find(from.template);
      templateSource.value = t ? "Previous" : "User";
      setTemplateSource();
      if (t) template.pick(t);
      else {
        template.input.value = from.template.name || "";
        template.pick(null);
        if (from.template.size != null) size.value = from.template.size;
        if (from.template.concentration != null) conc.value = from.template.concentration;
      }
      if (from.primer.source === "Core") { primerSource.value = "Core"; coreName.value = from.primer.name || ""; }
      else {
        const p = find(from.primer);
        primerSource.value = p ? "Previous" : "User";
        setSource();
        if (p) primer.pick(p); else { primer.input.value = from.primer.name || ""; primer.pick(null); }
      }
    } else {
      setTemplateSource();
    }
    setSource();

    const tr = el("tr", {},
      el("td", {}, templateSource), el("td", {}, template.node), templateLabel,
      el("td", { class: "narrow" }, size), el("td", { class: "narrow" }, conc),
      el("td", {}, primerSource), primerCell, primerLabel,
      el("td", {}, el("div", { class: "row nowrap" },
        el("button", {
          type: "button", class: "danger", title: "Remove line",
          onclick: () => { if (tr.parentNode.children.length > 1) tr.remove(); },
        }, "×"),
        el("button", {
          type: "button", title: "Copy this line", onclick: () => tr.after(lineRow(tr.readView(), service)),
        }, "+"))));
    // The row as a spreadsheet sees it, and back again. Researchers fill their
    // samples in in Excel and bring the file here (the bench, 2026-09-23).
    tr.toCsv = () => [templateSource.value, template.input.value, size.value, conc.value,
      primerSource.value, primerSource.value === "Core" ? coreName.value : primer.input.value];
    tr.fromCsv = record => {
      templateSource.value = record[0] === "Previous" ? "Previous" : "User";
      setTemplateSource();
      template.fromText(record[1]);
      if (!template.read({}).tube_id) { size.value = record[2] || ""; conc.value = record[3] || ""; }
      primerSource.value = ["User", "Previous", "Core"].includes(record[4]) ? record[4] : "User";
      setSource();
      if (primerSource.value === "Core") {
        const name = (record[5] || "").trim();
        const known = (state.me.core_primers || []).find(p => p.toLowerCase() === name.toLowerCase());
        coreName.value = known || "";
        coreName.classList.toggle("unknown", !!name && !known);
        coreName.setCustomValidity(name && !known ? "That is not one of the core's primers." : "");
      } else {
        primer.fromText(record[5]);
      }
    };
    tr.readLine = chosen => ({
      service: chosen,
      template: template.read({ insert_length: size.value, concentration: conc.value }),
      primer: primerSource.value === "Core" ? { core: coreName.value } : primer.read({}),
    });
    // The same shape as a line of a placed order, so "+" copies this line.
    tr.readView = () => {
      const l = tr.readLine(service ? service.value : "");
      return {
        service: l.service,
        template: { tube_id: l.template.tube_id, name: template.input.value,
          size: size.value || null, concentration: conc.value || null },
        primer: primerSource.value === "Core" ? { source: "Core", name: coreName.value }
          : { tube_id: l.primer.tube_id, name: primer.input.value },
      };
    };
    return tr;
  }

  boot();
})();
