// Token Radar's page (radar-2). Vanilla DOM, no framework, no build step, no network: every byte
// it shows is in ../data.js, which main.ts writes from the same board the gate reads.
//
// The page recomputes each row's implied value from its own snapshot inputs with the same
// arithmetic as impliedValue() in lib/model.ts, and shows the two numbers side by side, so the
// screen and the code cannot drift apart without the reader seeing it.
(function () {
  'use strict';

  var D = window.RADAR;
  var app = document.getElementById('app');
  if (!D || !app) {
    if (app) app.innerHTML = '<p class="empty">data.js was not found beside the page.</p>';
    return;
  }
  var M = D.model;

  var state = {
    tab: 'board',
    q: '',
    category: 'all',
    chain: 'all',
    watchOnly: false,
    sort: 'implied',
    dir: -1,
    selected: null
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

  // ---------------------------------------------------------------- the model, again

  // The same arithmetic as impliedValue(p, asOf, model) in lib/model.ts. Kept here on purpose: the
  // detail view recomputes the figure from the row's own inputs and flags any row where the page's
  // number and board.json's number disagree.
  function impliedOf(row) {
    var chg = row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d;
    var g = Math.min(M.growth_cap, Math.max(M.growth_floor, chg));
    var growth = 1 + (g / 100) * M.growth_weight;
    var age = row.age_days === null || row.age_days === undefined ? M.unknown_age_days : row.age_days;
    var life = M.life_floor + (Math.min(Math.max(age, 0), M.life_days) / M.life_days) * M.life_range;
    var weight = row.category_weight;
    if (weight === undefined || weight === null) {
      weight = D.category_weight[row.category] !== undefined ? D.category_weight[row.category] : D.default_category_weight;
    }
    return Math.max(1, Math.round(row.tvl_usd * M.base_multiple * weight * life * growth));
  }
  function agrees(row) {
    return impliedOf(row) === row.implied_value_usd;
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
      else { x = a.implied_value_usd; y = b.implied_value_usd; }
      return x === y ? a.rank - b.rank : (x < y ? -dir : dir);
    });
    return list;
  }

  // ---------------------------------------------------------------- shell

  var view = { board: null, live: null, model: null };
  var tbody = null;
  var countEl = null;

  function chip(label, value, tone) {
    var c = el('span', { class: 'chip' + (tone ? ' ' + tone : '') });
    c.appendChild(document.createTextNode(label + ' '));
    c.appendChild(el('b', { text: value }));
    return c;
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
      text: 'Every protocol in the sealed snapshot that records no token, ranked by the value a token would carry if its record held: TVL, seven-day growth and the time it has run without one. Snapshot ' + D.as_of + '.'
    }));
    top.appendChild(left);

    var stats = el('div', { class: 'stats' });
    stats.appendChild(chip('pre-token rows', String(D.board_size), 'amber'));
    stats.appendChild(chip('watchlist covered', covered() + '/' + D.watchlist_size, 'mint'));
    stats.appendChild(chip('live-token set aside', String(D.live_size)));
    stats.appendChild(chip('median implied', fmtUsd(D.totals.median_implied_usd)));
    top.appendChild(stats);
    return top;
  }

  // The board's own proof of coverage: how many watchlist slugs a row carries, counted from rows.
  function covered() {
    var n = 0;
    D.rows.forEach(function (r) { if (r.watchlist) n++; });
    return n;
  }

  function tabs() {
    var bar = el('div', { class: 'tabs', role: 'tablist' });
    [['board', 'Ranked board', D.board_size], ['live', 'Token already trading', D.live_size], ['model', 'The value model', null]].forEach(function (t) {
      var b = el('button', {
        class: 'tab',
        role: 'tab',
        type: 'button',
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
    var all = el('option', { value: 'all', text: 'all categories' });
    sel.appendChild(all);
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
    lab.appendChild(document.createTextNode('watchlist only'));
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
    { key: 'chains', label: 'Chains', num: false, sortable: false },
    { key: 'tvl', label: 'TVL', num: true, sortable: true },
    { key: 'change', label: '7d', num: true, sortable: true },
    { key: 'age', label: 'No token for', num: true, sortable: true },
    { key: 'implied', label: 'Implied value', num: true, sortable: true }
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
      'aria-label': r.name + ', rank ' + r.rank + ', implied value ' + fmtExact(r.implied_value_usd),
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
    tr.appendChild(el('td', { class: 'chains', text: r.chains.length > 2 ? r.chains.slice(0, 2).join(', ') + ' +' + (r.chains.length - 2) : (r.chains.join(', ') || '-') }));
    tr.appendChild(el('td', { class: 'num tvl', text: fmtUsd(r.tvl_usd) }));
    tr.appendChild(el('td', { class: 'num chg ' + chgClass(r.change_7d), text: fmtPct(r.change_7d) }));
    tr.appendChild(el('td', { class: 'age', text: fmtAge(r.age_days) }));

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
      var td = el('td', { class: 'empty', colspan: String(COLUMNS.length), text: 'No protocol matches these filters. Widen the search or reset.' });
      tr.appendChild(td);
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

  function liveView() {
    var p = el('section', { class: 'panel' });
    p.appendChild(el('h2', { text: 'Token already trading' }));
    p.appendChild(el('p', {
      class: 'lede',
      text: 'These protocols record a market cap in the snapshot, so their token exists and trades. They are kept out of the ranked board on purpose: the radar ranks only the protocols still to come, and shows these beside them so the two sets are never mixed. Value here is the market\u2019s own, not the model\u2019s.'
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
      tr.appendChild(el('td', { class: 'num', text: (r.mcap_over_tvl !== null ? r.mcap_over_tvl.toFixed(2) + 'x' : 'n/a') }));
      tr.appendChild(el('td', { class: 'num chg ' + chgClass(r.change_7d), text: fmtPct(r.change_7d) }));
      tb.appendChild(tr);
    });
    table.appendChild(tb);
    wrap.appendChild(table);
    p.appendChild(wrap);
    return p;
  }

  function modelView() {
    var p = el('section', { class: 'panel' });
    p.appendChild(el('h2', { text: 'The value model' }));
    p.appendChild(el('p', {
      class: 'lede',
      text: 'impliedValue(protocol, asOf) in lib/model.ts scores one protocol from the snapshot\u2019s own ten fields. No protocol name is special-cased and no list of names is kept: change a figure and its rank moves.'
    }));

    var f = el('div', { class: 'formula' });
    [['implied_value = ', 'k'], ['tvl_usd', 'k'], ['\n  \u00d7  BASE      ', 'c'], [M.base_multiple.toFixed(2), 'k'], ['      dollars of token value per dollar of locked TVL', 'c'],
     ['\n  \u00d7  CATEGORY  ', 'c'], ['0.70 \u2026 1.30', 'k'], ['   how much fee flow the category\u2019s TVL throws off', 'c'],
     ['\n  \u00d7  LIFE      ', 'c'], [M.life_floor.toFixed(2) + ' + ' + M.life_range.toFixed(2), 'k'], [' \u00d7 min(age_days, ' + M.life_days + ') / ' + M.life_days, 'c'],
     ['\n  \u00d7  MOMENTUM  ', 'c'], ['1 + ' + M.growth_weight.toFixed(2), 'k'], [' \u00d7 clamp(change_7d, ' + M.growth_floor + ', ' + M.growth_cap + ') / 100', 'c'],
     ['\n\n  age_days = as_of \u2212 listed_at, in whole days; ', 'c'], ['null listed_at \u2192 ' + M.unknown_age_days + ' days', 'k'],
     ['\n  LIFE rises with the time a protocol has run with no token: a protocol that survived two years without issuing one', 'c'],
     ['\n  has proved durable revenue and sits nearer a launch. MOMENTUM reads the only forward-looking figure the snapshot', 'c'],
     ['\n  carries, clamped so one spike cannot own the board.', 'c']
    ].forEach(function (part) {
      var span = el('span', { class: part[1] });
      span.appendChild(document.createTextNode(part[0]));
      f.appendChild(span);
    });
    p.appendChild(f);

    var grid = el('div', { class: 'grid2' });

    var cap = el('div');
    cap.appendChild(el('div', { class: 'sect', text: 'What the board holds' }));
    var kv = el('table', { class: 'kv' });
    [['Pre-token rows ranked', String(D.board_size)],
     ['Watchlist slugs covered', covered() + ' of ' + D.watchlist_size],
     ['Found below the $' + (D.floor_usd / 1e6) + 'M watchlist floor', String(D.early_size)],
     ['Live-token protocols set aside', String(D.live_size)],
     ['Total implied value', fmtExact(D.totals.implied_usd)],
     ['Median implied value', fmtExact(D.totals.median_implied_usd)],
     ['Snapshot source', D.source]
    ].forEach(function (pair) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: pair[0] }));
      tr.appendChild(el('td', { class: 'r', text: pair[1] }));
      kv.appendChild(tr);
    });
    cap.appendChild(kv);
    grid.appendChild(cap);

    var cat = el('div');
    cat.appendChild(el('div', { class: 'sect', text: 'Category weights' }));
    var kv2 = el('table', { class: 'kv' });
    Object.keys(D.category_weight).sort(function (a, b) { return D.category_weight[b] - D.category_weight[a]; }).forEach(function (k) {
      var tr = el('tr');
      tr.appendChild(el('td', { text: k }));
      tr.appendChild(el('td', { class: 'r', text: D.category_weight[k].toFixed(2) + '\u00d7' }));
      kv2.appendChild(tr);
    });
    var trd = el('tr');
    trd.appendChild(el('td', { text: 'everything else' }));
    trd.appendChild(el('td', { class: 'r', text: D.default_category_weight.toFixed(2) + '\u00d7' }));
    kv2.appendChild(trd);
    cat.appendChild(kv2);
    grid.appendChild(cat);
    p.appendChild(grid);

    p.appendChild(el('p', {
      class: 'note',
      text: 'A protocol is pre-token when its DefiLlama record carries no market cap, no CoinGecko id and no symbol. That is what the record says, not proof that no token exists. Farm plans are generated from the same record \u2014 category, first chain, TVL and age decide the action, the capital, the hold and every cost and duration.'
    }));
    return p;
  }

  function paint() {
    var scroll = window.scrollY;
    app.textContent = '';
    app.appendChild(header());
    app.appendChild(tabs());
    view.board = boardView();
    view.live = liveView();
    view.model = modelView();
    view.live.hidden = state.tab !== 'live';
    view.model.hidden = state.tab !== 'model';
    view.board.hidden = state.tab !== 'board';
    app.appendChild(view.board);
    app.appendChild(view.live);
    app.appendChild(view.model);
    app.appendChild(footer());
    renderDetail();
    window.scrollTo(0, scroll);
  }

  function footer() {
    var f = el('footer');
    var l = el('div');
    l.appendChild(el('span', { text: 'Snapshot ' + D.as_of + ' \u00b7 ' + D.source + ' \u00b7 ' + D.rows.length + ' ranked rows \u00b7 model ' + D.model_version }));
    f.appendChild(l);
    f.appendChild(el('div', { class: 'mono', text: 'implied values are this radar\u2019s own claim, not advice and not a prediction that a token is issued' }));
    return f;
  }

  // ---------------------------------------------------------------- detail

  function openDetail(slug) {
    state.selected = slug;
    writeHash();
    renderDetail();
  }
  function closeDetail() {
    state.selected = null;
    writeHash();
    renderDetail();
  }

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
      var row = el('div', { class: 'costrow' });
      if (cost) row.appendChild(el('span', { class: 'cost money', text: 'COST  ' + cost }));
      if (time) row.appendChild(el('span', { class: 'cost time', text: 'TIME  ' + time }));
      body.appendChild(row);
    }
    li.appendChild(body);
    return li;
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
    var close = el('button', { class: 'close', type: 'button', text: 'close \u2715', onclick: closeDetail });
    sheet.appendChild(close);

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
    big.appendChild(el('span', { class: 'l', text: 'implied value' }));
    sheet.appendChild(big);

    var calc = el('div', { class: 'calc' });
    calc.appendChild(document.createTextNode('tvl '));
    calc.appendChild(el('b', { text: fmtExact(r.tvl_usd) }));
    calc.appendChild(document.createTextNode('  \u00d7  ' + M.base_multiple.toFixed(2) + '  \u00d7  cat '));
    calc.appendChild(el('b', { text: (r.category_weight || 0).toFixed(2) + 'x' }));
    calc.appendChild(document.createTextNode('  \u00d7  life '));
    calc.appendChild(el('b', { text: (r.life_multiplier || 0).toFixed(3) + 'x' }));
    calc.appendChild(document.createTextNode('  \u00d7  momentum '));
    calc.appendChild(el('b', { text: (r.growth_multiplier || 0).toFixed(3) + 'x' }));
    calc.appendChild(document.createTextNode('  =  ' + fmtExact(impliedOf(r))));
    calc.appendChild(document.createTextNode(agrees(r) ? '  \u2713 matches board.json' : '  \u26a0 page and board disagree'));
    sheet.appendChild(calc);

    var factors = el('div', { class: 'factors' });
    [['TVL', fmtExact(r.tvl_usd), 'the protocol\u2019s own locked value'],
     ['7-day TVL change', fmtPct(r.change_7d), 'momentum ' + (r.growth_multiplier || 0).toFixed(3) + 'x'],
     ['No token for', fmtAge(r.age_days), r.listed_at ? 'listed ' + r.listed_at : 'no listing date in the record'],
     ['Category weight', (r.category_weight || 0).toFixed(2) + 'x', r.category || 'unclassified'],
     ['Life multiplier', (r.life_multiplier || 0).toFixed(3) + 'x', 'maturity from the age above'],
     ['Implied / TVL', r.tvl_usd > 0 ? (r.implied_value_usd / r.tvl_usd).toFixed(2) + 'x' : 'n/a', 'the whole model, in one ratio']
    ].forEach(function (f) {
      var d = el('div', { class: 'factor' });
      d.appendChild(el('div', { class: 'fl', text: f[0] }));
      d.appendChild(el('div', { class: 'fv', text: f[1] }));
      d.appendChild(el('div', { class: 'fx', text: f[2] }));
      factors.appendChild(d);
    });
    sheet.appendChild(factors);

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
