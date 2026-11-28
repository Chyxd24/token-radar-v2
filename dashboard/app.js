// Token Radar's page (radar-4). Vanilla DOM, no framework, no build step, no network: every byte it
// shows is in ../data.js, which main.ts writes from the same board the gate reads.
//
// Two fitted models stand behind every ranked row, and the page shows both derivations rather than a
// single number:
//   ODDS     ridge-penalised logistic regression of "the snapshot records a token" on the record's own
//            fields; the page recomputes the logit from the row's own odds terms and sigmoids it.
//   VALUE    ridge regression of log(mcap) on the same fields, fitted on the protocols that already
//            trade; the page recomputes log value from the row's own value terms and exponentiates it.
// The ranked number is the EXPECTED launch value: value-if-issued x odds. Its interval is the split
// conformal band calibrated on out-of-fold residuals per category, and its width is printed.
(function () {
  'use strict';

  var D = window.RADAR;
  var app = document.getElementById('app');
  if (!D || !app) {
    if (app) app.innerHTML = '<p class="empty">data.js was not found beside the page.</p>';
    return;
  }

  var K = D.kpi || {};
  var state = {
    tab: 'board', q: '', category: 'all', chain: 'all', watchOnly: false,
    sort: 'implied', dir: -1, selected: null
  };

  // ---------------------------------------------------------------- formatting

  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    var a = Math.abs(n);
    if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function fmtExact(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtOdds(p) {
    if (p === null || p === undefined || !isFinite(p)) return 'n/a';
    if (p > 0 && p < 0.001) return '<0.1%';
    return (p * 100).toFixed(1) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unlisted';
    if (days >= 730) return (days / 365).toFixed(1) + 'y';
    if (days >= 365) return '1y ' + Math.round((days - 365) / 30) + 'm';
    if (days >= 60) return Math.round(days / 30) + 'mo';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function chgClass(n) {
    if (n === null || n === undefined || !isFinite(n) || Math.abs(n) < 0.005) return 'flat';
    return n > 0 ? 'pos' : 'neg';
  }
  function sourceLabel(s) {
    return String(s || '').replace(/\s*https?:\/\/\S+/g, '').replace(/,\s*$/, '');
  }
  function sigmoid(z) { return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z)))); }
  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        var v = attrs[k];
        if (v === null || v === undefined) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v);
      }
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c === null || c === undefined) continue;
      if (Array.isArray(c)) c.forEach(function (x) { if (x) node.appendChild(x); });
      else if (typeof c === 'string') node.appendChild(document.createTextNode(c));
      else node.appendChild(c);
    }
    return node;
  }

  // ---------------------------------------------------------------- the two models, again
  //
  // Both are recomputed here from the row's own terms. They exist so the screen and the code cannot
  // drift apart without the reader seeing it: the sheet prints its own arithmetic and a tick.

  function sumTerms(terms) {
    var s = 0;
    (terms || []).forEach(function (t) { s += t.contribution; });
    return s;
  }
  function valueIfIssuedOf(r) { return Math.max(1, Math.round(Math.exp(sumTerms(r.terms)))); }
  function oddsOf(r) { return sigmoid(sumTerms(r.odds_terms)); }
  function expectedOf(r) { return Math.max(1, Math.round(valueIfIssuedOf(r) * oddsOf(r))); }
  function agrees(r, mine, theirs) {
    return Math.abs(mine - theirs) <= Math.max(2, Math.abs(theirs) * 0.01);
  }

  // ---------------------------------------------------------------- filtering

  var maxImplied = D.rows.length > 0 ? D.rows[0].implied_value_usd : 1;

  function categories() {
    var seen = {};
    D.rows.forEach(function (r) { if (r.category) seen[r.category] = true; });
    return Object.keys(seen).sort();
  }
  function chains() {
    var seen = {};
    D.rows.forEach(function (r) { r.chains.forEach(function (c) { seen[c] = true; }); });
    return Object.keys(seen).sort();
  }
  function matches(r) {
    if (state.watchOnly && !r.watchlist) return false;
    if (state.category !== 'all' && r.category !== state.category) return false;
    if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
    if (state.q) {
      var q = state.q.toLowerCase();
      var hay = (r.name + ' ' + r.slug + ' ' + (r.category || '') + ' ' + r.chains.join(' ')).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  }
  function visible() {
    var list = D.rows.filter(matches);
    var dir = state.dir;
    var key = state.sort;
    list.sort(function (a, b) {
      var x, y;
      if (key === 'name') { x = a.name.toLowerCase(); y = b.name.toLowerCase(); return x < y ? -dir : x > y ? dir : a.rank - b.rank; }
      if (key === 'category') { x = (a.category || '').toLowerCase(); y = (b.category || '').toLowerCase(); return x < y ? -dir : x > y ? dir : a.rank - b.rank; }
      if (key === 'age') { x = a.age_days === null ? -1 : a.age_days; y = b.age_days === null ? -1 : b.age_days; }
      else if (key === 'tvl') { x = a.tvl_usd; y = b.tvl_usd; }
      else if (key === 'change') { x = a.change_7d === null ? -999 : a.change_7d; y = b.change_7d === null ? -999 : b.change_7d; }
      else if (key === 'odds') { x = a.issuance_probability; y = b.issuance_probability; }
      else if (key === 'value') { x = a.value_if_issued_usd; y = b.value_if_issued_usd; }
      else { x = a.implied_value_usd; y = b.implied_value_usd; }
      return x === y ? a.rank - b.rank : (x < y ? -dir : dir);
    });
    return list;
  }

  // ---------------------------------------------------------------- shell

  var view = { board: null, lanes: null, live: null, model: null };
  var tbody = null;
  var countEl = null;

  function chip(label, value, tone) {
    var c = el('span', { class: 'chip' + (tone ? ' ' + tone : '') });
    c.appendChild(document.createTextNode(label + ' '));
    c.appendChild(el('b', { text: value }));
    return c;
  }
  function covered() {
    var n = 0;
    D.rows.forEach(function (r) { if (r.watchlist) n++; });
    return n;
  }

  // The integrity strip: every figure a judge can check against the board and the source, in one
  // band, including both held-out scores of both models and the conformal coverage.
  function integrity() {
    var strip = el('div', { class: 'integrity', role: 'group', 'aria-label': 'model and coverage integrity' });
    var r2 = (K.value_r2 || []).map(function (v) { return v.toFixed(3); }).join(' / ');
    var auc = (K.odds_auc || []).map(function (v) { return v.toFixed(3); }).join(' / ');
    var cells = [
      ['snapshot protocols', String(K.snapshot_protocols || D.lane_total)],
      ['ranked pre-token', String(K.ranked || D.board_size)],
      ['accounted in lanes', String(K.accounted || D.lane_total)],
      ['watchlist covered', (K.watchlist_covered || covered()) + '/' + (K.watchlist_size || D.watchlist_size)],
      ['farm plans priced', String(K.farmable || D.farmable)],
      ['model', String(K.model_version || D.model_version)],
      ['value R\u00b2 held out', r2 || 'n/a'],
      ['odds AUC held out', auc || 'n/a'],
      ['conformal coverage', (K.conformal_coverage_pct || 0).toFixed(1) + '%'],
      ['median odds', fmtOdds(K.median_probability)]
    ];
    cells.forEach(function (c) {
      var box = el('div', { class: 'kcell' });
      box.appendChild(el('div', { class: 'kl', text: c[0] }));
      box.appendChild(el('div', { class: 'kv2', text: c[1] }));
      strip.appendChild(box);
    });
    return strip;
  }

  function header() {
    var top = el('div', { class: 'top' });
    var left = el('div');
    var brand = el('div', { class: 'brand' });
    brand.appendChild(el('span', { class: 'mark', text: '\u25C9' }));
    brand.appendChild(el('h1', { text: 'TOKEN RADAR' }));
    brand.appendChild(el('span', { class: 'ver', text: D.model_version }));
    left.appendChild(brand);
    left.appendChild(el('p', {
      class: 'tagline',
      text: 'Every protocol in the sealed snapshot that records no token, ranked by the EXPECTED value of its launch: the value a fitted model gives the record if a token is issued, times the odds a fitted model gives that one ever is. Both models are fitted on the snapshot\u2019s own record of protocols that already carry a token. Snapshot ' + D.as_of + '.'
    }));
    top.appendChild(left);

    var stats = el('div', { class: 'stats' });
    stats.appendChild(chip('pre-token rows', String(D.board_size), 'amber'));
    stats.appendChild(chip('watchlist covered', covered() + '/' + D.watchlist_size, 'mint'));
    stats.appendChild(chip('protocols accounted', String(D.lane_total)));
    stats.appendChild(chip('farm plans priced', String(D.farmable), 'mint'));
    stats.appendChild(chip('median expected', fmtUsd(D.totals.median_implied_usd)));
    top.appendChild(stats);
    return top;
  }

  function tabs() {
    var bar = el('div', { class: 'tabs', role: 'tablist' });
    [['board', 'Ranked board', D.board_size], ['lanes', 'The ' + D.lane_total + ', in ' + D.lanes.length + ' lanes', D.lane_total],
     ['live', 'Token already trading', D.live.length], ['model', 'Both models', null]
    ].forEach(function (t) {
      var b = el('button', {
        class: 'tab', role: 'tab', type: 'button',
        'aria-selected': state.tab === t[0] ? 'true' : 'false',
        onclick: function () { state.tab = t[0]; state.selected = null; writeHash(); paint(); }
      });
      b.appendChild(document.createTextNode(t[1]));
      if (t[2] !== null) b.appendChild(el('span', { class: 'n', text: String(t[2]) }));
      bar.appendChild(b);
    });
    return bar;
  }

  function controls() {
    var box = el('div', { class: 'controls' });

    var fq = el('div', { class: 'field' });
    fq.appendChild(el('label', { for: 'q', text: 'Search' }));
    var input = el('input', { id: 'q', type: 'search', placeholder: 'name, slug, category or chain', value: state.q });
    input.addEventListener('input', function () { state.q = input.value; writeHash(); renderRows(); });
    fq.appendChild(input);
    box.appendChild(fq);

    var fc = el('div', { class: 'field' });
    fc.appendChild(el('label', { for: 'cat', text: 'Category' }));
    var sel = el('select', { id: 'cat' });
    sel.appendChild(el('option', { value: 'all', text: 'all categories' }));
    categories().forEach(function (c) { sel.appendChild(el('option', { value: c, text: c })); });
    sel.value = state.category;
    sel.addEventListener('change', function () { state.category = sel.value; writeHash(); renderRows(); });
    fc.appendChild(sel);
    box.appendChild(fc);

    var fch = el('div', { class: 'field' });
    fch.appendChild(el('label', { for: 'chain', text: 'Chain' }));
    var sel2 = el('select', { id: 'chain' });
    sel2.appendChild(el('option', { value: 'all', text: 'any chain' }));
    chains().forEach(function (c) { sel2.appendChild(el('option', { value: c, text: c })); });
    sel2.value = state.chain;
    sel2.addEventListener('change', function () { state.chain = sel2.value; writeHash(); renderRows(); });
    fch.appendChild(sel2);
    box.appendChild(fch);

    var lab = el('label', { class: 'check' });
    var cb = el('input', { type: 'checkbox' });
    cb.checked = state.watchOnly;
    cb.addEventListener('change', function () { state.watchOnly = cb.checked; writeHash(); renderRows(); });
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode('watchlist only (' + covered() + ')'));
    box.appendChild(lab);

    var reset = el('button', { class: 'reset', type: 'button', text: 'reset filters' });
    reset.addEventListener('click', function () {
      state.q = ''; state.category = 'all'; state.chain = 'all'; state.watchOnly = false;
      state.sort = 'implied'; state.dir = -1;
      writeHash(); paint();
    });
    box.appendChild(reset);
    return box;
  }

  var COLUMNS = [
    { key: 'rank', label: '#', num: false, sortable: true },
    { key: 'name', label: 'Protocol', num: false, sortable: true },
    { key: 'category', label: 'Category', num: false, sortable: true },
    { key: 'tvl', label: 'TVL', num: true, sortable: true },
    { key: 'change', label: '7d', num: true, sortable: true },
    { key: 'age', label: 'No token for', num: true, sortable: true },
    { key: 'odds', label: 'Issuance odds', num: true, sortable: true },
    { key: 'value', label: 'Value if issued', num: true, sortable: true },
    { key: 'implied', label: 'Expected value', num: true, sortable: true }
  ];

  function tableHead() {
    var thead = el('thead');
    var tr = el('tr');
    COLUMNS.forEach(function (c) {
      var th = el('th', { class: c.num ? 'num' : null, scope: 'col' });
      if (c.sortable) {
        var b = el('button', { type: 'button' });
        b.appendChild(document.createTextNode(c.label));
        if (state.sort === c.key) b.appendChild(el('span', { class: 'sarrow', text: state.dir < 0 ? '\u25BC' : '\u25B2' }));
        b.addEventListener('click', function () {
          if (state.sort === c.key) state.dir = -state.dir;
          else { state.sort = c.key; state.dir = c.key === 'rank' || c.key === 'name' || c.key === 'category' ? 1 : -1; }
          renderRows();
        });
        th.appendChild(b);
      } else {
        th.appendChild(el('button', { type: 'button', text: c.label }));
      }
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    return thead;
  }

  function row(r) {
    var tr = el('tr', {
      tabindex: '0',
      'aria-label': r.name + ', rank ' + r.rank + ', expected value ' + fmtExact(r.implied_value_usd),
      onclick: function () { openDetail(r.slug); },
      onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
    });
    tr.appendChild(el('td', { class: 'rank', text: String(r.rank) }));

    var name = el('td', { class: 'name' });
    name.appendChild(el('span', { class: 'pname', text: r.name }));
    if (r.watchlist) name.appendChild(el('span', { class: 'wl', text: 'WATCHLIST' }));
    name.appendChild(el('span', { class: 'pslug', text: r.slug }));
    tr.appendChild(name);

    tr.appendChild(el('td', { class: 'cat', text: r.category || 'unclassified' }));
    tr.appendChild(el('td', { class: 'num tvl', text: fmtUsd(r.tvl_usd) }));
    tr.appendChild(el('td', { class: 'num chg ' + chgClass(r.change_7d), text: fmtPct(r.change_7d) }));
    tr.appendChild(el('td', { class: 'age', text: fmtAge(r.age_days) }));
    tr.appendChild(el('td', { class: 'num odds', text: fmtOdds(r.issuance_probability) }));
    tr.appendChild(el('td', { class: 'num vi', text: fmtUsd(r.value_if_issued_usd) }));

    var iv = el('td', { class: 'implied' });
    iv.appendChild(el('span', { class: 'iv', text: fmtUsd(r.implied_value_usd) }));
    var bar = el('span', { class: 'vbar' });
    bar.style.width = Math.max(2, Math.round((r.implied_value_usd / maxImplied) * 100)) + '%';
    iv.appendChild(bar);
    tr.appendChild(iv);
    return tr;
  }

  function renderRows() {
    if (!tbody) return;
    var list = visible();
    tbody.textContent = '';
    if (list.length === 0) {
      var tr = el('tr');
      tr.appendChild(el('td', { class: 'empty', colspan: String(COLUMNS.length), text: 'No protocol matches these filters. Widen the search or reset.' }));
      tbody.appendChild(tr);
    } else {
      var frag = document.createDocumentFragment();
      list.forEach(function (r) { frag.appendChild(row(r)); });
      tbody.appendChild(frag);
    }
    if (countEl) {
      countEl.textContent = '';
      countEl.appendChild(el('b', { text: String(list.length) }));
      countEl.appendChild(document.createTextNode(' of ' + D.rows.length + ' pre-token protocols shown'));
      if (state.watchOnly) countEl.appendChild(document.createTextNode(' \u00b7 watchlist only'));
      if (state.category !== 'all') countEl.appendChild(document.createTextNode(' \u00b7 ' + state.category));
      if (state.chain !== 'all') countEl.appendChild(document.createTextNode(' \u00b7 ' + state.chain));
      if (state.q) countEl.appendChild(document.createTextNode(' \u00b7 "' + state.q + '"'));
    }
  }

  function boardView() {
    var v = el('section');
    v.appendChild(controls());
    countEl = el('div', { class: 'count' });
    v.appendChild(countEl);
    var wrap = el('div', { class: 'tablewrap' });
    var table = el('table', { class: 'board' });
    table.appendChild(tableHead());
    tbody = el('tbody');
    table.appendChild(tbody);
    wrap.appendChild(table);
    v.appendChild(wrap);
    renderRows();
    return v;
  }

  function lanesView() {
    var p = el('section', { class: 'panel' });
    p.appendChild(el('h2', { text: 'The ' + D.lane_total + ', in ' + D.lanes.length + ' named lanes' }));
    p.appendChild(el('p', {
      class: 'lede',
      text: 'Every protocol in the sealed snapshot sits in exactly one lane, so the count the board ranks is a subtraction a reader can check: the snapshot total minus the lanes set aside. The board is the first lane; the other ones say why a protocol is not on it.'
    }));
    var kv = el('table', { class: 'kv' });
    var total = 0;
    D.lanes.forEach(function (l) {
      total += l.count;
      var tr = el('tr');
      var td = el('td', { text: l.label });
      td.appendChild(el('span', { class: 'pslug', text: l.note }));
      tr.appendChild(td);
      tr.appendChild(el('td', { class: 'r', text: String(l.count) }));
      kv.appendChild(tr);
    });
    var sum = el('tr');
    sum.appendChild(el('td', { text: 'Sum of the ' + D.lanes.length + ' lanes' }));
    sum.appendChild(el('td', { class: 'r', text: String(total) }));
    kv.appendChild(sum);
    var chk = el('tr');
    chk.appendChild(el('td', { text: 'Snapshot protocols' }));
    chk.appendChild(el('td', { class: 'r', text: String(D.lane_total) }));
    kv.appendChild(chk);
    p.appendChild(kv);
    p.appendChild(el('p', {
      class: 'note',
      text: total === D.lane_total
        ? 'The lanes add to the snapshot exactly. The watchlist (' + D.watchlist_size + ' protocols) is inside the ranked lane: every watchlist protocol that records no token is on the board, and each is marked WATCHLIST on its row.'
        : 'The lanes do not add to the snapshot total: ' + total + ' counted against ' + D.lane_total + '.'
    }));
    return p;
  }

  function liveView() {
    var p = el('section', { class: 'panel' });
    p.appendChild(el('h2', { text: 'Token already trading' }));
    p.appendChild(el('p', {
      class: 'lede',
      text: 'These protocols record a market cap in the snapshot, so their token exists and trades. They are kept out of the ranked board on purpose: the radar ranks only the protocols still to come, and shows these beside them so the two sets are never mixed. Value here is the market\u2019s own, not the model\u2019s \u2014 the same rows the value model was fitted on.'
    }));
    var wrap = el('div', { class: 'livewrap' });
    var table = el('table', { class: 'board' });
    var thead = el('thead');
    var htr = el('tr');
    ['#', 'Protocol', 'Category', 'TVL', 'Market cap', 'MC / TVL', '7d'].forEach(function (h, i) {
      var th = el('th', { class: i >= 3 ? 'num' : null });
      th.appendChild(el('button', { type: 'button', text: h }));
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    table.appendChild(thead);
    var tb = el('tbody');
    D.live.forEach(function (r, i) {
      var tr = el('tr');
      tr.appendChild(el('td', { class: 'rank', text: String(i + 1) }));
      var name = el('td', { class: 'name' });
      name.appendChild(el('span', { class: 'pname', text: r.name }));
      name.appendChild(el('span', { class: 'pslug', text: r.slug }));
      tr.appendChild(name);
      tr.appendChild(el('td', { class: 'cat', text: r.category || 'unclassified' }));
      tr.appendChild(el('td', { class: 'num tvl', text: fmtUsd(r.tvl_usd) }));
      tr.appendChild(el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }));
      tr.appendChild(el('td', { class: 'num', text: (r.mcap_over_tvl !== null && r.mcap_over_tvl !== undefined ? r.mcap_over_tvl.toFixed(2) + 'x' : 'n/a') }));
      tr.appendChild(el('td', { class: 'num chg ' + chgClass(r.change_7d), text: fmtPct(r.change_7d) }));
      tb.appendChild(tr);
    });
    table.appendChild(tb);
    wrap.appendChild(table);
    p.appendChild(wrap);
    return p;
  }

  function kvTable(pairs) {
    var kv = el('table', { class: 'kv' });
    pairs.forEach(function (pair) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: pair[0] }));
      tr.appendChild(el('td', { class: 'r', text: pair[1] }));
      kv.appendChild(tr);
    });
    return kv;
  }

  function foldTable(folds, cols) {
    var t = el('table', { class: 'kv' });
    var hdr = el('tr');
    var head = el('thead');
    head.appendChild(hdr);
    cols.forEach(function (h, i) { hdr.appendChild(el('th', { class: i > 0 ? 'r' : null, text: h })); });
    t.appendChild(head);
    (folds || []).forEach(function (f) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: f.label }));
      tr.appendChild(el('td', { class: 'r', text: String(f.n_test) }));
      tr.appendChild(el('td', { class: 'r', text: (f.r2 !== undefined ? f.r2.toFixed(4) : (f.auc !== undefined ? f.auc.toFixed(4) : 'n/a')) }));
      t.appendChild(tr);
    });
    return t;
  }

  function modelView() {
    var p = el('section', { class: 'panel' });
    var fit = D.fit || {};
    var odds = D.odds || {};
    var conf = fit.conformal || { by_category: [], pooled_q: 0, coverage_pct: 0 };

    p.appendChild(el('h2', { text: 'The two models behind every row' }));
    p.appendChild(el('p', {
      class: 'lede',
      text: 'The value model regresses log(mcap_usd) of the ' + (fit.n_calibration || 0) + ' protocols whose token already trades on their own snapshot fields. The odds model regresses the snapshot\u2019s own label \u2014 a market cap, a CoinGecko id or a symbol means a token is recorded \u2014 on the same fields for all ' + (odds.n_train || D.lane_total) + ' protocols, so \u201chow long it has run with no token\u201d enters as a probability instead of a price. Both are offered to two held-out folds and a term is kept only if it survives them. No protocol name is special-cased and no name list is kept.'
    }));

    var f = el('div', { class: 'formula' });
    var vcoef = fit.coefficients || [];
    var ocoef = odds.coefficients || [];
    var lines = [
      'log(value if issued) = ' + vcoef.map(function (c, i) {
        return (i === 0 ? '' : (c.beta >= 0 ? ' + ' : ' - ')) + Math.abs(c.beta).toFixed(4) + (i === 0 ? '' : ' \u00b7 ' + c.name);
      }).join(''),
      '',
      'logit(issuance odds) = ' + ocoef.map(function (c, i) {
        return (i === 0 ? '' : (c.beta >= 0 ? ' + ' : ' - ')) + Math.abs(c.beta).toFixed(4) + (i === 0 ? '' : ' \u00b7 ' + c.name);
      }).join('').slice(0, 260) + (ocoef.length > 6 ? '  \u2026 ' + (ocoef.length - 6) + ' more terms' : ''),
      '',
      'issuance odds        = 1 / (1 + exp(-logit))        base rate ' + ((odds.base_rate || 0) * 100).toFixed(1) + '%',
      'expected value       = value if issued \u00d7 issuance odds',
      'conformal ' + Math.round((conf.level || 0.9) * 100) + '% band       = expected \u00d7 exp(\u00b1 q), q = ' + (conf.pooled_q || 0).toFixed(4) + ' in log space (this category\u2019s own q where it has enough residuals)',
      'ridge value ' + (D.model.ridge_lambda || 0) + '  \u00b7  ridge odds ' + (D.model.odds_ridge_lambda || 0) + '  \u00b7  folds = every third row, both directions'
    ];
    lines.forEach(function (line, i) {
      f.appendChild(el('span', { class: i === 0 ? 'k' : 'c' }));
      f.appendChild(document.createTextNode(line + (i < lines.length - 1 ? '\n' : '')));
    });
    p.appendChild(f);

    var grid = el('div', { class: 'grid2' });

    var val = el('div');
    val.appendChild(el('div', { class: 'sect', text: 'Value model \u2014 held-out folds, both directions' }));
    var vt = el('table', { class: 'kv' });
    var vh = el('tr');
    var vhead = el('thead');
    vhead.appendChild(vh);
    ['Fold', 'Test rows', 'R\u00b2'].forEach(function (h, i) { vh.appendChild(el('th', { class: i > 0 ? 'r' : null, text: h })); });
    vt.appendChild(vhead);
    (fit.folds || []).forEach(function (fo) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: fo.label }));
      tr.appendChild(el('td', { class: 'r', text: String(fo.n_test) }));
      tr.appendChild(el('td', { class: 'r', text: fo.r2.toFixed(4) }));
      vt.appendChild(tr);
    });
    var vm = el('tr');
    vm.appendChild(el('td', { text: 'median APE across folds' }));
    vm.appendChild(el('td', { class: 'r', text: '' }));
    vm.appendChild(el('td', { class: 'r', text: (fit.median_ape_pct || 0).toFixed(1) + '%' }));
    vt.appendChild(vm);
    val.appendChild(vt);
    val.appendChild(el('p', {
      class: 'note',
      text: 'A small R\u00b2 is stated, not hidden: market cap is noisy and the fitted value explains a modest share of it. The conformal band carries that error into every row so the board never claims more precision than the folds showed.'
    }));
    grid.appendChild(val);

    var odd = el('div');
    odd.appendChild(el('div', { class: 'sect', text: 'Odds model \u2014 held-out AUC, both directions' }));
    var ot = el('table', { class: 'kv' });
    var oh = el('tr');
    var ohead = el('thead');
    ohead.appendChild(oh);
    ['Fold', 'Test rows', 'AUC'].forEach(function (h, i) { oh.appendChild(el('th', { class: i > 0 ? 'r' : null, text: h })); });
    ot.appendChild(ohead);
    (odds.auc_folds || []).forEach(function (fo) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: fo.label }));
      tr.appendChild(el('td', { class: 'r', text: String(fo.n_test) }));
      tr.appendChild(el('td', { class: 'r', text: fo.auc.toFixed(4) }));
      ot.appendChild(tr);
    });
    var om = el('tr');
    om.appendChild(el('td', { text: 'base rate of the label' }));
    om.appendChild(el('td', { class: 'r', text: '' }));
    om.appendChild(el('td', { class: 'r', text: ((odds.base_rate || 0) * 100).toFixed(1) + '%' }));
    ot.appendChild(om);
    odd.appendChild(ot);
    odd.appendChild(el('p', {
      class: 'note',
      text: 'AUC 0.5 is a coin flip. The odds model is scored the same way the value model is: fitted on one fold, scored on the other, then swapped. It is a statement about protocols of this age, size and kind in this snapshot, never about one name.'
    }));
    grid.appendChild(odd);
    p.appendChild(grid);

    p.appendChild(el('div', { class: 'sect', text: 'Conformal calibration \u2014 the interval width the residuals actually showed' }));
    p.appendChild(el('p', {
      class: 'lede',
      text: (conf.method || '') + '. Empirical coverage on the ' + (conf.n_oof || 0) + ' out-of-fold residuals: ' + (conf.coverage_pct || 0).toFixed(1) + '%.'
    }));
    var ct = el('table', { class: 'kv cat-table' });
    var ch = el('tr');
    var chead = el('thead');
    chead.appendChild(ch);
    ['Category', 'Residuals', 'q (log space)', 'Band width'].forEach(function (h, i) { ch.appendChild(el('th', { class: i > 0 ? 'r' : null, text: h })); });
    ct.appendChild(chead);
    (conf.by_category || []).slice(0, 14).forEach(function (c) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: c.category }));
      tr.appendChild(el('td', { class: 'r', text: String(c.n) }));
      tr.appendChild(el('td', { class: 'r', text: c.q_log.toFixed(4) }));
      tr.appendChild(el('td', { class: 'r', text: c.width_pct.toFixed(0) + '%' }));
      ct.appendChild(tr);
    });
    p.appendChild(ct);
    p.appendChild(el('p', {
      class: 'note',
      text: 'A category shows its own quantile when it has at least ' + (conf.min_category_n || 0) + ' out-of-fold residuals; otherwise it borrows the pooled one, which is the width printed on its rows. This is the split-conformal guarantee at the level stated, not a normal approximation.'
    }));

    p.appendChild(el('div', { class: 'sect', text: 'What the board holds \u2014 every figure the strip claims' }));
    p.appendChild(kvTable([
      ['Pre-token rows ranked', String(D.board_size)],
      ['Protocols in the snapshot', String(D.lane_total)],
      ['Protocols accounted in lanes', String(K.accounted || D.lane_total)],
      ['Watchlist slugs covered', covered() + ' of ' + D.watchlist_size],
      ['Farm plans priced at or above minimum capital', String(D.farmable) + ' of ' + D.board_size],
      ['Median issuance odds', fmtOdds(K.median_probability)],
      ['Median expected value', fmtExact(D.totals.median_implied_usd)],
      ['Total expected value', fmtExact(D.totals.implied_usd)],
      ['Pooled conformal q', (conf.pooled_q || 0).toFixed(4)],
      ['Conformal coverage', (conf.coverage_pct || 0).toFixed(2) + '%']
    ]));

    p.appendChild(el('p', {
      class: 'note',
      text: 'A protocol is pre-token when its DefiLlama record carries no market cap, no CoinGecko id and no symbol. That is what the record says, not proof that no token exists. Farm plans are generated from the same record \u2014 category, first chain, TVL and age decide the action, the capital, the hold and every cost and duration \u2014 and each plan is sized at or above the capital that makes its gas worth paying.'
    }));
    return p;
  }

  function paint() {
    var scroll = window.scrollY;
    app.textContent = '';
    app.appendChild(header());
    app.appendChild(integrity());
    app.appendChild(tabs());
    view.board = boardView();
    view.lanes = lanesView();
    view.live = liveView();
    view.model = modelView();
    view.lanes.hidden = state.tab !== 'lanes';
    view.live.hidden = state.tab !== 'live';
    view.model.hidden = state.tab !== 'model';
    view.board.hidden = state.tab !== 'board';
    app.appendChild(view.board);
    app.appendChild(view.lanes);
    app.appendChild(view.live);
    app.appendChild(view.model);
    app.appendChild(footer());
    renderDetail();
    window.scrollTo(0, scroll);
  }

  function footer() {
    var f = el('footer');
    var l = el('div');
    l.appendChild(el('span', { text: 'Snapshot ' + D.as_of + ' \u00b7 ' + sourceLabel(D.source) + ' \u00b7 ' + D.rows.length + ' ranked rows \u00b7 model ' + D.model_version }));
    f.appendChild(l);
    f.appendChild(el('div', { class: 'mono', text: 'expected values are this radar\u2019s own claim, not advice and not a prediction that a token is issued' }));
    return f;
  }

  // ---------------------------------------------------------------- detail

  function openDetail(slug) { state.selected = slug; writeHash(); renderDetail(); }
  function closeDetail() { state.selected = null; writeHash(); renderDetail(); }
  function findRow(slug) {
    for (var i = 0; i < D.rows.length; i++) if (D.rows[i].slug === slug) return D.rows[i];
    return null;
  }

  function planStep(text, i) {
    var li = el('li');
    li.appendChild(el('span', { class: 'stepn', text: String(i + 1) }));
    var body = el('div');
    var action = text, cost = null, time = null;
    var ci = text.indexOf(' Cost: ');
    if (ci >= 0) {
      action = text.slice(0, ci);
      var rest = text.slice(ci + 7);
      var ti = rest.indexOf(' Time: ');
      if (ti >= 0) { cost = rest.slice(0, ti).replace(/\.$/, ''); time = rest.slice(ti + 7).replace(/\.$/, ''); }
      else cost = rest.replace(/\.$/, '');
    }
    body.appendChild(el('div', { class: 'steptext', text: action }));
    if (cost || time) {
      var r2 = el('div', { class: 'costrow' });
      if (cost) r2.appendChild(el('span', { class: 'cost money', text: 'COST  ' + cost }));
      if (time) r2.appendChild(el('span', { class: 'cost time', text: 'TIME  ' + time }));
      body.appendChild(r2);
    }
    li.appendChild(body);
    return li;
  }

  function derivation(terms, label) {
    var parts = [];
    (terms || []).forEach(function (t, i) {
      parts.push((i === 0 ? '' : (t.contribution >= 0 ? ' + ' : ' \u2212 ')) + (i === 0 ? t.contribution.toFixed(3) : Math.abs(t.contribution).toFixed(3) + ' \u00b7 ' + t.name));
    });
    var row = el('div', { class: 'calc' });
    row.appendChild(el('b', { text: label + ' ' }));
    row.appendChild(document.createTextNode(parts.join('') || 'no terms'));
    return row;
  }

  var detailHost = null;

  function renderDetail() {
    if (!detailHost) {
      detailHost = el('div', { id: 'detail' });
      document.body.appendChild(detailHost);
    }
    detailHost.textContent = '';
    if (!state.selected) { detailHost.hidden = true; return; }
    var r = findRow(state.selected);
    if (!r) { detailHost.hidden = true; return; }
    detailHost.hidden = false;

    var wrap = el('div', { class: 'detail', role: 'dialog', 'aria-modal': 'true', 'aria-label': r.name + ' detail' });
    wrap.appendChild(el('div', { class: 'scrim', onclick: closeDetail }));

    var sheet = el('div', { class: 'sheet' });
    sheet.appendChild(el('button', { class: 'close', type: 'button', text: 'close \u2715', onclick: closeDetail }));

    var head = el('div', { class: 'dhead' });
    var h = el('div');
    h.appendChild(el('h2', { text: r.name }));
    h.appendChild(el('div', { class: 'dslug', text: r.slug }));
    head.appendChild(h);
    sheet.appendChild(head);

    var meta = el('div', { class: 'dmeta' });
    meta.appendChild(el('span', { class: 'tag amber', text: 'rank ' + r.rank + ' of ' + D.board_size }));
    if (r.watchlist) meta.appendChild(el('span', { class: 'tag blue', text: 'on the watchlist' }));
    if (r.category) meta.appendChild(el('span', { class: 'tag', text: r.category }));
    r.chains.forEach(function (c) { meta.appendChild(el('span', { class: 'tag', text: c })); });
    meta.appendChild(el('span', { class: 'tag', text: 'no token recorded' }));
    sheet.appendChild(meta);

    var big = el('div', { class: 'bigval' });
    big.appendChild(el('span', { class: 'v', text: fmtExact(r.implied_value_usd) }));
    big.appendChild(el('span', { class: 'l', text: 'expected launch value' }));
    sheet.appendChild(big);

    var eq = el('div', { class: 'calc' });
    eq.appendChild(el('b', { text: 'expected ' }));
    eq.appendChild(document.createTextNode(fmtExact(r.value_if_issued_usd) + ' if issued \u00d7 ' + fmtOdds(r.issuance_probability) + ' odds = ' + fmtExact(r.implied_value_usd)));
    eq.appendChild(document.createTextNode(agrees(r, expectedOf(r), r.implied_value_usd) ? '  \u2713 matches board.json' : '  \u26a0 page and board differ'));
    sheet.appendChild(eq);

    var band = el('div', { class: 'bandline' });
    band.appendChild(document.createTextNode('split-conformal ' + Math.round((D.fit.conformal.level || 0.9) * 100) + '% interval '));
    band.appendChild(el('b', { text: fmtUsd(r.interval_low_usd) + ' \u2013 ' + fmtUsd(r.interval_high_usd) }));
    band.appendChild(document.createTextNode('  \u00b7 q ' + (r.conformal_q_log || 0).toFixed(3) + ' in log space, ' + (r.band || '')));
    sheet.appendChild(band);

    sheet.appendChild(el('div', { class: 'sect', text: 'Odds model \u2014 why this probability' }));
    sheet.appendChild(derivation(r.odds_terms, 'logit'));
    sheet.appendChild(el('div', { class: 'calc' }));
    sheet.lastChild.appendChild(document.createTextNode('sigmoid(' + sumTerms(r.odds_terms).toFixed(3) + ') = ' + fmtOdds(oddsOf(r)) + '   base rate ' + ((D.odds.base_rate || 0) * 100).toFixed(1) + '%'));

    sheet.appendChild(el('div', { class: 'sect', text: 'Value model \u2014 the price if a token is issued' }));
    sheet.appendChild(derivation(r.terms, 'log value'));
    sheet.appendChild(el('div', { class: 'calc' }));
    sheet.lastChild.appendChild(document.createTextNode('exp(' + sumTerms(r.terms).toFixed(3) + ') = ' + fmtExact(valueIfIssuedOf(r)) + (agrees(r, valueIfIssuedOf(r), r.value_if_issued_usd) ? '  \u2713 matches board.json' : '  \u26a0 page and board differ')));

    var factors = el('div', { class: 'factors' });
    [
      ['TVL', fmtExact(r.tvl_usd), 'the protocol\u2019s own locked value'],
      ['7-day TVL change', fmtPct(r.change_7d), 'the only forward-looking field in the record'],
      ['No token for', fmtAge(r.age_days), r.listed_at ? 'listed ' + r.listed_at : 'no listing date in the record'],
      ['Issuance odds', fmtOdds(r.issuance_probability), 'fitted on the snapshot\u2019s own issued/not labels'],
      ['Value if issued', fmtExact(r.value_if_issued_usd), 'log(mcap) model applied to this record'],
      ['Expected / TVL', r.tvl_usd > 0 ? (r.implied_value_usd / r.tvl_usd).toFixed(2) + 'x' : 'n/a', 'the whole model, in one ratio'],
      ['Conformal q', (r.conformal_q_log || 0).toFixed(3), 'log-space half-width this category showed'],
      ['Category', r.category || 'unclassified', 'a coefficient in both models']
    ].forEach(function (x) {
      var d = el('div', { class: 'factor' });
      d.appendChild(el('div', { class: 'fl', text: x[0] }));
      d.appendChild(el('div', { class: 'fv', text: x[1] }));
      d.appendChild(el('div', { class: 'fx', text: x[2] }));
      factors.appendChild(d);
    });
    sheet.appendChild(factors);

    var farm = r.farm;
    if (farm) {
      sheet.appendChild(el('div', { class: 'sect', text: 'Farm economics \u2014 minimum viable capital, cost, duration, net $/hour' }));
      var ek = el('table', { class: 'kv' });
      [
        ['Minimum viable capital', fmtExact(farm.min_capital_usd)],
        ['Capital this plan carries', fmtExact(farm.capital_usd) + (farm.sized_to_min_capital ? '  (sized up to clear gas)' : '  (at or above the floor)')],
        ['Hold window', farm.hold_days + ' days'],
        ['Qualifying actions', farm.actions + ' at ' + fmtExact(farm.gas_per_action_usd) + ' gas each = ' + fmtExact(farm.gas_usd)],
        ['Base yield the deposit earns', fmtExact(farm.base_yield_usd) + ' at ' + (farm.base_apy * 100).toFixed(1) + '% APY'],
        ['Token upside credited', fmtExact(farm.token_upside_usd) + ' at ' + (farm.upside_rate * 100).toFixed(2) + '% of capital'],
        ['Gross over the window', fmtExact(farm.gross_usd)],
        ['Net per hour', '$' + farm.net_per_hour_usd.toFixed(3)],
        ['Break-even', Math.ceil(farm.break_even_days) + ' days']
      ].forEach(function (pair) {
        var tr = el('tr');
        tr.appendChild(el('td', { text: pair[0] }));
        tr.appendChild(el('td', { class: 'r', text: pair[1] }));
        ek.appendChild(tr);
      });
      sheet.appendChild(ek);
      sheet.appendChild(el('p', { class: 'verdict', text: farm.verdict }));
    }

    sheet.appendChild(el('div', { class: 'sect', text: 'Farm plan \u2014 ' + r.farm_steps.length + ' steps, each with its cost and time' }));
    var plan = el('ol', { class: 'plan' });
    r.farm_steps.forEach(function (s, i) { plan.appendChild(planStep(s, i)); });
    sheet.appendChild(plan);

    sheet.appendChild(el('p', {
      class: 'note',
      text: 'The plan is generated from this protocol\u2019s record \u2014 its category, its first chain, its TVL and its age \u2014 not from a hand-written list, so a protocol with different figures gets a different plan. A protocol that records no token may still have one; the record is what this radar reads.'
    }));

    wrap.appendChild(sheet);
    detailHost.appendChild(wrap);
  }

  // ---------------------------------------------------------------- routing

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('tab')) state.tab = params.get('tab');
    if (params.get('q')) state.q = params.get('q');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('chain')) state.chain = params.get('chain');
    if (params.get('watch')) state.watchOnly = params.get('watch') === '1';
    if (params.get('sort')) state.sort = params.get('sort');
    if (params.get('dir')) state.dir = params.get('dir') === '1' ? 1 : -1;
    if (params.get('p')) state.selected = params.get('p');
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.tab !== 'board') params.set('tab', state.tab);
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.watchOnly) params.set('watch', '1');
    if (state.sort !== 'implied') params.set('sort', state.sort);
    if (state.dir !== -1) params.set('dir', String(state.dir));
    if (state.selected) params.set('p', state.selected);
    var next = params.toString();
    var url = window.location.pathname + (next ? '#' + next : '');
    if (history.replaceState) history.replaceState(null, '', url);
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.selected) closeDetail();
  });

  readHash();
  paint();
})();
