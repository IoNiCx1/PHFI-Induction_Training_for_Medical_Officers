// Shared client code: talks to the server, keeps live data in sync, renders safely.
(function () {
  var App = (window.App = { state: { sessions: [], participants: [], responses: [], log: [], config: [] }, loaded: false });
  App.uid = function () { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3); };

  App.h = function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    attrs = attrs || {};
    for (var k in attrs) {
      if (k === 'class') e.className = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    (function add(list) {
      (list || []).forEach(function (c) {
        if (c == null || c === false) return;
        if (Array.isArray(c)) return add(c);
        e.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
      });
    })(kids);
    return e;
  };

  function setStatus(ok, text) {
    var s = document.getElementById('status');
    if (s) { s.textContent = ''; var d = document.createElement('span'); d.className = 'dot' + (ok ? ' on' : ''); s.appendChild(d); s.appendChild(document.createTextNode(text || (ok ? 'Live' : 'Offline'))); }
  }

  function applyLocal(op) {
    var arr = App.state[op.col] || (App.state[op.col] = []);
    var i = arr.findIndex(function (r) { return r.id === op.id; });
    if (op.op === 'del') { if (i >= 0) arr.splice(i, 1); return; }
    var rec = Object.assign({ id: op.id }, i >= 0 ? arr[i] : {}, op.data);
    if (i >= 0) arr[i] = rec; else arr.push(rec);
  }

  App.send = function (ops) {
    ops.forEach(applyLocal);
    fetch('/api/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops: ops }) })
      .then(function (r) { if (!r.ok) throw new Error('save failed'); setStatus(true); })
      .catch(function () { setStatus(false, 'Could not save - check connection'); });
    App.request();
  };
  App.set = function (col, id, data) { App.send([{ op: 'set', col: col, id: id, data: data }]); };
  App.del = function (col, id) { App.send([{ op: 'del', col: col, id: id }]); };

  // ---- safe rendering: never replace the screen while a button is being pressed or a field is being typed in
  var renderFn = null, pressed = false, pending = false;
  function blocked() {
    if (pressed) return true;
    var a = document.activeElement;
    return !!(a && a.tagName === 'INPUT' && a.closest && a.closest('#app') && a.value !== a.defaultValue);
  }
  function doRender() {
    var keep = {};
    document.querySelectorAll('input[data-k]').forEach(function (i) { if (i.value) keep[i.dataset.k] = i.value; });
    var a = document.activeElement, fk = a && a.dataset ? a.dataset.k : null;
    renderFn();
    document.querySelectorAll('input[data-k]').forEach(function (i) {
      if (keep[i.dataset.k]) i.value = keep[i.dataset.k];
      if (fk && i.dataset.k === fk) { i.focus(); try { var l = i.value.length; i.setSelectionRange(l, l); } catch (e) {} }
    });
  }
  function flush() { if (pending && !blocked()) { pending = false; doRender(); } }
  App.request = function () { pending = true; flush(); };
  document.addEventListener('mousedown', function () { pressed = true; }, true);
  document.addEventListener('mouseup', function () { pressed = false; setTimeout(flush, 0); }, true);
  document.addEventListener('touchstart', function () { pressed = true; }, true);
  document.addEventListener('touchend', function () { setTimeout(function () { pressed = false; flush(); }, 120); }, true);
  document.addEventListener('touchcancel', function () { pressed = false; flush(); }, true);
  document.addEventListener('focusout', function () { setTimeout(flush, 0); });

  App.start = function (fn) {
    renderFn = fn;
    fn();
    var got = function (data) { App.state = data; App.loaded = true; setStatus(true); App.request(); };
    fetch('/api/all').then(function (r) { return r.json(); }).then(got).catch(function () { setStatus(false, 'Cannot reach server'); });
    var es = new EventSource('/api/stream');
    es.onmessage = function (e) { got(JSON.parse(e.data)); };
    es.onerror = function () { setStatus(false, 'Reconnecting...'); };
  };

  App.cfg = function (id) { return App.state.config.find(function (c) { return c.id === id; }); };
  App.live = function () { var c = App.cfg('live'); return { title: (c && c.title) || 'Survey', questions: (c && c.questions) || [] }; };
  App.roster = function (s) { return App.state.participants.filter(function (p) { return p.sessionId === s.id; }).sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); }); };
  App.responsesOf = function (s) { return App.state.responses.filter(function (r) { return r.sessionId === s.id; }).sort(function (a, b) { return b.ts - a.ts; }); };
  App.setup = function () { var c = App.cfg('setup'); return { batches: (c && c.batches) || [], dates: (c && c.dates) || [] }; };
  App.addSetup = function (kind, v) {
    v = String(v || '').trim().slice(0, 100); if (!v) return false;
    var s = App.setup(); if (s[kind].indexOf(v) >= 0) return false;
    var d = {}; d[kind] = s[kind].concat([v]); if (kind === 'dates') d[kind].sort();
    App.set('config', 'setup', d); return true;
  };
  App.delSetup = function (kind, v) { var s = App.setup(), d = {}; d[kind] = s[kind].filter(function (x) { return x !== v; }); App.set('config', 'setup', d); };
  App.fmtDate = function (v) { if (!v) return ''; var d = new Date(v + 'T00:00:00'); return isNaN(d) ? v : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };
  App.batchName = function (v) { return /^\d+$/.test(v || '') ? 'Batch ' + v : (v || ''); };
  App.label = function (s) { return [s.center, s.surveyor || 'no surveyor', s.date ? App.fmtDate(s.date) : 'no date', s.batch ? App.batchName(s.batch) : 'no batch'].join(' - '); };
  App.optSelect = function (list, val, fn, ph, fmt) {
    var items = list.slice(); if (val && items.indexOf(val) < 0) items.push(val);
    return App.h('select', { onchange: function (e) { fn(e.target.value); } }, [App.h('option', { value: '' }, [ph])].concat(items.map(function (o) { var op = App.h('option', { value: o }, [fmt ? fmt(o) : o]); if (o === val) op.selected = true; return op; })));
  };
  App.log = function (by, text) { App.set('log', App.uid(), { text: text, by: by, ts: Date.now() }); };
})();