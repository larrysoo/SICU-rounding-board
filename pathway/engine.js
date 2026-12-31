/* SICU Pathway — engine (pure functions, no DOM).
   Reads Rounding Board patient objects read-only and derives supports, stages,
   blockers, indicators, changes and ward-readiness. Loaded by index.html and by
   test/pathway.test.mjs (node vm). */
(function (root) {
  'use strict';

  var DEFAULT_SETTINGS = {
    rassDeep: -2,          // RASS below this = too deep (blocks SBT screen, mobility)
    neLow: 0.1,            // norepinephrine low dose, µg/kg/min
    fio2Screen: 40,        // SBT screen: FiO2 ≤
    peepScreen: 8,         // SBT screen: PEEP ≤
    crrtUoPrev: 600,       // CRRT trial off: UO the day before ≥ (mL/24 h)
    crrtUoDay: 1000,       // ... or UO on the day ≥ (mL/24 h)
    fluidOverloadPct: 10,  // cumulative balance ≥ this % of baseline weight = fluid overload
    obsDays: { vaso: 1, mv: 2, nrs: 1, rrt: 3, sed: 1, mcs: 2 } // observation window after removal (days)
  };

  var STAGES = ['Acute', 'Ready to screen', 'Weaning / trial', 'Observation', 'Liberated'];

  var VASO = [
    { k: 'norepinephrine', vm: 100 }, { k: 'levophed', vm: 100 }, { k: 'epinephrine', vm: 100 }, { k: 'adrenaline', vm: 100 },
    { k: 'vasopressin', vm: 10000 }, { k: 'phenylephrine', vm: 100 }, { k: 'dopamine', vm: 1 }, { k: 'terlipressin', vm: 0 }
  ];
  var INO = [{ k: 'dobutamine', vm: 1 }, { k: 'milrinone', vm: 10 }, { k: 'levosimendan', vm: 50 }];

  var VS_UNITS = {
    'mcg/kg/min': function (a, au, vol, r, w) { return toMcg(a, au) * r / vol / w / 60; },
    'μg/kg/min': function (a, au, vol, r, w) { return toMcg(a, au) * r / vol / w / 60; },
    'mcg/kg/hr': function (a, au, vol, r, w) { return toMcg(a, au) * r / vol / w; },
    'μg/kg/hr': function (a, au, vol, r, w) { return toMcg(a, au) * r / vol / w; },
    'mg/kg/hr': function (a, au, vol, r, w) { return toMg(a, au) * r / vol / w; },
    'mg/kg/min': function (a, au, vol, r, w) { return toMg(a, au) * r / vol / w / 60; },
    'U/min': function (a, au, vol, r) { return (au === 'mU' ? a / 1000 : a) * r / vol / 60; },
    'mU/kg/min': function (a, au, vol, r, w) { return (au === 'U' ? a * 1000 : a) * r / vol / w / 60; },
    'mcg/min': function (a, au, vol, r) { return toMcg(a, au) * r / vol / 60; },
    'μg/min': function (a, au, vol, r) { return toMcg(a, au) * r / vol / 60; },
    'mg/hr': function (a, au, vol, r) { return toMg(a, au) * r / vol; }
  };
  function toMg(v, u) { return u === 'mg' ? v : (u === 'mcg' || u === 'μg') ? v / 1000 : u === 'g' ? v * 1000 : NaN; }
  function toMcg(v, u) { return (u === 'mcg' || u === 'μg') ? v : u === 'mg' ? v * 1000 : u === 'g' ? v * 1e6 : NaN; }

  function num(v) { return (v === null || v === undefined || v === '' || isNaN(+v)) ? null : +v; }
  function lc(s) { return String(s || '').toLowerCase(); }
  function days(p) { return Object.keys((p && p.days) || {}).sort(); }
  function dayNo(p, dk) { return days(p).indexOf(dk) + 1; }
  function lastDay(p) { var d = days(p); return d[d.length - 1] || null; }
  function prevDay(p, dk) { var d = days(p); var i = d.indexOf(dk); return i > 0 ? d[i - 1] : null; }
  function dayDiff(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }

  /* Latest value of a field: merged snapshots (latest by time) over monitor. */
  function latest(od, k) {
    if (!od) return null;
    var v = null;
    var ss = (od.snapshots || []).slice().sort(function (a, b) { return (a.time || '').localeCompare(b.time || ''); });
    ss.forEach(function (s) { var x = s.values && s.values[k]; if (num(x) !== null || (typeof x === 'string' && x !== '')) v = x; });
    if (v === null && od.monitor && od.monitor[k] !== undefined && od.monitor[k] !== null && od.monitor[k] !== '') v = od.monitor[k];
    return v;
  }
  /* Extreme over the day (max or min) from snapshots + monitor. */
  function extreme(od, k, mode) {
    if (!od) return null;
    var vals = [];
    (od.snapshots || []).forEach(function (s) { var x = num(s.values && s.values[k]); if (x !== null) vals.push(x); });
    var m = num(od.monitor && od.monitor[k]); if (m !== null) vals.push(m);
    if (!vals.length) return null;
    return mode === 'min' ? Math.min.apply(null, vals) : Math.max.apply(null, vals);
  }

  /* ---------- vasoactives ---------- */
  function drugClass(name) {
    var n = lc(name), i;
    for (i = 0; i < VASO.length; i++) if (n.indexOf(VASO[i].k) >= 0) return { c: 'vaso', vm: VASO[i].vm, ne: VASO[i].k === 'norepinephrine' || VASO[i].k === 'levophed' };
    for (i = 0; i < INO.length; i++) if (n.indexOf(INO[i].k) >= 0) return { c: 'ino', vm: INO[i].vm, ne: false };
    return null;
  }
  function vaDose(p, v, presets) {
    var ss = (v.snapshots || []).slice().sort(function (a, b) { return (b.time || '').localeCompare(a.time || ''); });
    var s = ss[0];
    if (!s) return num(v.dose);
    if (num(s.dose_legacy) !== null) return +s.dose_legacy;
    if (num(s.dose) !== null) return +s.dose;
    var ps = (presets || []).filter(function (x) { return x.id === v.presetId; })[0];
    if (!ps || num(s.rate) === null) return null;
    var fn = VS_UNITS[ps.out];
    if (!fn) return null;
    var w = num(p.weight_kg) || num(latestWeight(p));
    var d = fn(+ps.amt, ps.amtu, +ps.vol, +s.rate, w);
    return isFinite(d) ? d : null;
  }
  /* Unit a dose from vaDose is in: the preset's for a pump rate, else the charted unit, else the drug's default. */
  function vaUnit(v, presets) {
    var s = (v.snapshots || []).slice().sort(function (a, b) { return (b.time || '').localeCompare(a.time || ''); })[0];
    if (s && num(s.dose_legacy) === null && num(s.dose) === null) {
      var ps = (presets || []).filter(function (x) { return x.id === v.presetId; })[0];
      if (ps) return ps.out;
    }
    return v.unit || (isVasopressin(v.drug) ? 'U/min' : 'μg/kg/min');
  }
  function isVasopressin(n) { return lc(n).indexOf('vasopressin') >= 0; }
  /* VIS takes every agent per kg: μg/kg/min, and U/kg/min for vasopressin. null = cannot be converted
     (no weight, or a unit that does not fit the drug). Same rules as visDose in ../index.html. */
  function visDose(d, unit, isVaso, w) {
    var u = String(unit || '').replace('mcg', 'μg').replace('µg', 'μg'), kg = num(w) > 0 ? +w : null;
    if (d === 0) return 0;
    if (isVaso) return u === 'mU/kg/min' ? d / 1000 : u === 'U/min' ? (kg ? d / kg : null) : null;
    if (u === 'μg/kg/min') return d;
    if (u === 'μg/kg/hr') return d / 60;
    if (u === 'mg/kg/min') return d * 1000;
    if (u === 'mg/kg/hr') return d * 1000 / 60;
    if (u === 'μg/min') return kg ? d / kg : null;
    if (u === 'mg/hr') return kg ? d * 1000 / 60 / kg : null;
    return null;
  }
  function latestWeight(p) {
    var d = days(p);
    for (var i = d.length - 1; i >= 0; i--) { var w = latest(p.days[d[i]].renal, 'weight_kg'); if (num(w) !== null) return +w; }
    return null;
  }
  function vasoOn(p, dk, presets) {
    var dy = p.days[dk]; var out = { on: false, ne: 0, vis: 0, drugs: [] };
    if (!dy || !dy.hemo) return out;
    var w = num(p.weight_kg) || latestWeight(p), miss = false;
    (dy.hemo.vasoactives || []).forEach(function (v) {
      if (v.active === false) return;
      var c = drugClass(v.drug); if (!c) return;
      var d = vaDose(p, v, presets);
      if (d === null) { // running on a pump rate, but the per-kg dose needs a weight
        var sn = (v.snapshots || []).slice().sort(function (a, b) { return (b.time || '').localeCompare(a.time || ''); })[0];
        if (c.vm && !w && sn && num(sn.rate) > 0) miss = true;
        return;
      }
      if (d <= 0) return;
      out.drugs.push({ name: v.drug, dose: d, cls: c.c });
      var x = c.vm ? visDose(d, vaUnit(v, presets), isVasopressin(v.drug), w) : 0;
      if (x === null) miss = true; else out.vis += c.vm * x;
      if (c.c === 'vaso') out.on = true;
      if (c.ne) out.ne += d;
    });
    out.vis = miss ? null : Math.round(out.vis * 10) / 10; // never a partial score
    out.ne = Math.round(out.ne * 1000) / 1000;
    return out;
  }

  /* ---------- per-day support snapshot ---------- */
  function respState(dy) {
    var st = latest(dy && dy.resp, 'support_type');
    var t = lc(st);
    var kind = 'none';
    if (t === 'mv' || t.indexOf('mech') >= 0) kind = 'mv';
    else if (t.indexOf('nippv') >= 0 || t.indexOf('niv') >= 0 || t.indexOf('bipap') >= 0) kind = 'niv';
    else if (t.indexOf('hfnc') >= 0) kind = 'hfnc';
    else if (t) kind = 'o2';
    return { kind: kind, label: st || '', mode: latest(dy && dy.resp, 'mv_mode') || '', fio2: num(latest(dy && dy.resp, 'fio2')), peep: num(latest(dy && dy.resp, 'peep')) };
  }
  function sedOn(dy) {
    var inf = ((dy && dy.neuro && dy.neuro.infusions) || []).filter(function (v) { return v.active !== false; });
    var sedNames = ['propofol', 'midazolam', 'dexmedetomidine', 'precedex', 'lorazepam', 'ketamine', 'fentanyl', 'morphine', 'remifentanil', 'sufentanil', 'hydromorphone'];
    var sed = inf.filter(function (v) { var n = lc(v.drug || v.name); return sedNames.some(function (k) { return n.indexOf(k) >= 0; }); });
    return { on: sed.length > 0, drugs: sed.map(function (v) { return v.drug || v.name; }) };
  }
  function dayState(p, dk, presets) {
    var dy = p.days[dk] || {};
    var va = vasoOn(p, dk, presets);
    var rs = respState(dy);
    var sd = sedOn(dy);
    var mcs = ((dy.hemo && dy.hemo.mcs) || []).filter(function (m) { return m.active !== false; });
    var nm = (dy.neuro && dy.neuro.monitor) || {};
    return {
      dk: dk,
      vaso: va,
      resp: rs,
      mv: rs.kind === 'mv',
      rrt: !!(dy.renal && dy.renal.dialysis),
      rrtMode: (dy.renal && dy.renal.dialysis) || null,
      sed: sd,
      mcs: mcs.map(function (m) { return m.type || 'MCS'; }),
      rass: num(latest(dy.neuro, 'rass')),
      cam: num(nm.cam),
      cpot: cpot(nm),
      uo: uo24(dy),
      map: num(latest(dy.hemo, 'map')),
      lac: num(latest(dy.hemo, 'lac'))
    };
  }
  function cpot(m) {
    if (!m) return null;
    var ks = ['cpot_face', 'cpot_body', 'cpot_muscle', 'cpot_vent'], t = 0, any = false;
    ks.forEach(function (k) { if (num(m[k]) !== null) { t += +m[k]; any = true; } });
    return any ? t : null;
  }
  function uo24(dy) {
    var r = dy && dy.renal; if (!r) return null;
    var q = (r.snapshots || []).filter(function (s) { return s.is24h !== false; }).sort(function (a, b) { return (a.time || '').localeCompare(b.time || ''); });
    var v = null; q.forEach(function (s) { if (num(s.values && s.values.uo_ml) !== null) v = +s.values.uo_ml; });
    if (v === null) v = num(r.monitor && r.monitor.uo_ml);
    return v;
  }
  function balanceDay(dy) {
    var r = dy && dy.renal; if (!r) return null;
    var q = (r.snapshots || []).filter(function (s) { return s.is24h !== false; }).sort(function (a, b) { return (a.time || '').localeCompare(b.time || ''); });
    var inn = null, out = null;
    q.forEach(function (s) { var v = s.values || {}; if (num(v.intake_ml) !== null) inn = +v.intake_ml; if (num(v.uo_ml) !== null) out = +v.uo_ml; });
    if (inn === null) inn = num(r.monitor && r.monitor.intake_ml);
    if (out === null) out = num(r.monitor && r.monitor.uo_ml);
    if (inn === null || out === null) return null;
    var dr = (r.drainages || []).filter(function (d) { return d.active !== false; }).reduce(function (s, d) {
      var t = (d.snapshots || []).filter(function (x) { return x.is24h !== false; }).reduce(function (a, x) { return a + (+x.output_ml || 0); }, 0);
      return s + (t || +d.output_ml || 0);
    }, 0);
    var uf = r.dialysis ? ((r.uf && r.uf.snapshots) || []).filter(function (x) { return x.is24h !== false; }).reduce(function (a, x) { return a + (+x.net_uf_ml || 0); }, 0) : 0;
    return inn - out - dr - uf;
  }
  function cumBalance(p, uptoDk) {
    var c = 0, any = false;
    days(p).forEach(function (k) { if (k > uptoDk) return; var b = balanceDay(p.days[k]); if (b !== null) { c += b; any = true; } });
    return any ? c : null;
  }
  function baselineWeight(p) {
    var d = days(p);
    for (var i = 0; i < d.length; i++) { var w = num(d[i] && p.days[d[i]].renal && p.days[d[i]].renal.monitor && p.days[d[i]].renal.monitor.baseline_weight_kg); if (w) return w; }
    return num(p.weight_kg) || latestWeight(p);
  }
  function fluidOverload(p, dk, S) {
    var cb = cumBalance(p, dk), w = baselineWeight(p);
    if (cb === null || !w) return false;
    return cb / (w * 1000) * 100 >= S.fluidOverloadPct;
  }

  /* ---------- support lanes ---------- */
  var SUPPORTS = [
    { id: 'sed', organ: 'NEURO / SEDATION', name: 'Sedation infusion', color: '#4338CA' },
    { id: 'vaso', organ: 'HEMODYNAMIC', name: 'Vasopressor', color: '#B45309' },
    { id: 'mcs', organ: 'HEMODYNAMIC', name: 'Mechanical circulatory support', color: '#9A3412' },
    { id: 'mv', organ: 'RESPIRATORY', name: 'Mechanical ventilation', color: '#0F766E' },
    { id: 'nrs', organ: 'RESPIRATORY', name: 'NIV / HFNC', color: '#0E7490' },
    { id: 'rrt', organ: 'RENAL', name: 'Renal replacement therapy', color: '#6D28D9' }
  ];
  function isOn(st, id) {
    if (id === 'sed') return st.sed.on;
    if (id === 'vaso') return st.vaso.on;
    if (id === 'mcs') return st.mcs.length > 0;
    if (id === 'mv') return st.mv;
    if (id === 'nrs') return st.resp.kind === 'niv' || st.resp.kind === 'hfnc';
    if (id === 'rrt') return st.rrt;
    return false;
  }

  /* Blockers for removing a support, evaluated on day dk. Each: {t, kind:'auto'} */
  function blockers(id, st, prevSt, p, dk, S) {
    var b = [];
    var deep = st.rass !== null && st.rass < S.rassDeep;
    var neHigh = st.vaso.on && (st.vaso.ne > S.neLow || st.vaso.drugs.some(function (d) { return d.cls === 'vaso' && lc(d.name).indexOf('norepinephrine') < 0 && lc(d.name).indexOf('levophed') < 0; }));
    if (id === 'mv') {
      if (deep) b.push('RASS ' + st.rass + ' (< ' + S.rassDeep + ')');
      if (neHigh) b.push('Vasopressor above low dose');
      if (st.resp.fio2 !== null && st.resp.fio2 > S.fio2Screen) b.push('FiO₂ ' + st.resp.fio2 + '% (> ' + S.fio2Screen + ')');
      if (st.resp.peep !== null && st.resp.peep > S.peepScreen) b.push('PEEP ' + st.resp.peep + ' (> ' + S.peepScreen + ')');
    } else if (id === 'rrt') {
      if (neHigh) b.push('Vasopressor above low dose');
      var prevUo = prevSt ? prevSt.uo : null;
      var uoOk = (prevUo !== null && prevUo >= S.crrtUoPrev) || (st.uo !== null && st.uo >= S.crrtUoDay);
      if (!uoOk) b.push('UO ' + (st.uo === null ? '—' : st.uo) + ' mL (needs ≥ ' + S.crrtUoPrev + ' day before or ≥ ' + S.crrtUoDay + ' today)');
      if (fluidOverload(p, dk, S)) b.push('Fluid overload');
      var dy = p.days[dk]; var k = num(latest(dy.lyte, 'k'));
      if (k !== null && k > 5.5) b.push('K⁺ ' + k);
    } else if (id === 'sed') {
      if (deep) b.push('RASS ' + st.rass + ' (< ' + S.rassDeep + ')');
    } else if (id === 'vaso') {
      if (st.lac !== null && st.lac >= 2) b.push('Lactate ' + st.lac);
      if (st.map !== null && st.map < 65) b.push('MAP ' + st.map);
    }
    return b;
  }

  function supportLanes(p, presets, S) {
    var ds = days(p); if (!ds.length) return [];
    var states = ds.map(function (dk) { return dayState(p, dk, presets); });
    var today = ds.length - 1;
    var lanes = [];
    SUPPORTS.forEach(function (sp) {
      var onIdx = []; states.forEach(function (st, i) { if (isOn(st, sp.id)) onIdx.push(i); });
      if (!onIdx.length) return;
      var start = onIdx[0], lastOn = onIdx[onIdx.length - 1];
      var onNow = isOn(states[today], sp.id);
      var events = [];
      // starts / stops / restarts
      for (var i = 0; i < states.length; i++) {
        var on = isOn(states[i], sp.id), was = i > 0 && isOn(states[i - 1], sp.id);
        if (on && !was) events.push({ d: i, label: i === start ? startLabel(sp.id, states[i]) : 'Restarted', kind: i === start ? 'dot' : 'setback' });
        if (!on && was) events.push({ d: i, label: stopLabel(sp.id), kind: 'met' });
        if (on && was) {
          var ch = changeLabel(sp.id, states[i - 1], states[i]);
          if (ch) events.push({ d: i, label: ch, kind: 'dot' });
        }
      }
      var stage, block = [], off = null, obsEnd = null;
      if (onNow) {
        block = blockers(sp.id, states[today], states[today - 1], p, ds[today], S);
        var weaning = isWeaning(sp.id, states[today - 1], states[today]);
        stage = block.length ? (weaning ? 'Weaning / trial' : 'Acute') : (weaning ? 'Weaning / trial' : 'Ready to screen');
      } else {
        off = lastOn + 1;
        var win = S.obsDays[sp.id] || 1;
        obsEnd = off + win;
        stage = (today - off) < win ? 'Observation' : 'Liberated';
      }
      lanes.push({ id: sp.id, organ: sp.organ, name: sp.name, color: sp.color, kind: 'support', stage: stage, blockers: block,
        start: start, off: off, obsEnd: obsEnd, onNow: onNow, events: events,
        current: currentLabel(sp.id, states[today]) });
    });
    return lanes;
  }
  function startLabel(id, st) {
    if (id === 'vaso') return 'Started ' + (st.vaso.drugs[0] ? shortDrug(st.vaso.drugs[0].name) : '');
    if (id === 'mv') return 'MV ' + (st.resp.mode || '');
    if (id === 'nrs') return st.resp.label;
    if (id === 'rrt') return (st.rrtMode || 'RRT') + ' on';
    if (id === 'sed') return (st.sed.drugs[0] || 'Sedation');
    if (id === 'mcs') return st.mcs[0];
    return 'Start';
  }
  function stopLabel(id) { return { nrs: 'Off NIV / HFNC', vaso: 'Vasopressor off', mv: 'Off MV', rrt: 'RRT off', sed: 'Sedation off', mcs: 'MCS off' }[id] || 'Off'; }
  function shortDrug(n) { return String(n || '').replace(/\s*\(.*\)/, ''); }
  function changeLabel(id, a, b) {
    if (id === 'vaso' && a.vaso.ne && b.vaso.ne && Math.abs(b.vaso.ne - a.vaso.ne) >= 0.05) return 'NE ' + fmt(b.vaso.ne);
    if (id === 'mv' && a.resp.mode && b.resp.mode && a.resp.mode !== b.resp.mode) return b.resp.mode;
    if (id === 'rrt' && a.rrtMode !== b.rrtMode) return b.rrtMode;
    if (id === 'nrs' && a.resp.label !== b.resp.label) return b.resp.label;
    return null;
  }
  function isWeaning(id, a, b) {
    if (!a || !b) return false;
    if (id === 'vaso') return b.vaso.vis !== null && a.vaso.vis !== null && b.vaso.vis < a.vaso.vis;
    if (id === 'nrs') return b.resp.kind === 'hfnc' && a.resp.kind === 'niv';
    if (id === 'mv') return /psv|cpap|spont|sbt|t-piece/i.test(b.resp.mode || '');
    if (id === 'sed') return b.rass !== null && a.rass !== null && b.rass > a.rass;
    return false;
  }
  function currentLabel(id, st) {
    if (id === 'vaso') return st.vaso.on ? st.vaso.drugs.map(function (d) { return shortDrug(d.name) + ' ' + fmt(d.dose); }).join(', ') : 'Off';
    if (id === 'mv') return st.mv ? [st.resp.mode, st.resp.fio2 !== null ? 'FiO₂ ' + st.resp.fio2 + '%' : '', st.resp.peep !== null ? 'PEEP ' + st.resp.peep : ''].filter(Boolean).join(' · ') : (st.resp.label || 'Off');
    if (id === 'rrt') return st.rrt ? st.rrtMode + (st.uo !== null ? ' · UO ' + st.uo + ' mL' : '') : 'Off' + (st.uo !== null ? ' · UO ' + st.uo + ' mL' : '');
    if (id === 'sed') return st.sed.on ? st.sed.drugs.join(', ') + (st.rass !== null ? ' · RASS ' + st.rass : '') : 'Off' + (st.rass !== null ? ' · RASS ' + st.rass : '');
    if (id === 'mcs') return st.mcs.join(', ') || 'Off';
    if (id === 'nrs') return (st.resp.label || 'Off') + (st.resp.fio2 !== null ? ' · FiO₂ ' + st.resp.fio2 + '%' : '');
    return '';
  }
  function fmt(v) { if (v === null || v === undefined) return '—'; var n = +v; if (Math.abs(n) >= 10) return String(Math.round(n * 10) / 10); return String(Math.round(n * 100) / 100); }

  /* ---------- indicators (for problems) ---------- */
  function pfRatio(dy) {
    var ps = ((dy && dy.abg && dy.abg.panels) || []).filter(function (x) { return num(x.po2) !== null && num(x.fio2) !== null && (x.sample || 'arterial') === 'arterial'; });
    if (!ps.length) return null;
    ps.sort(function (a, b) { return (a.time || '').localeCompare(b.time || ''); });
    var x = ps[ps.length - 1]; var f = +x.fio2; if (f > 1) f = f / 100;
    return f > 0 ? Math.round(+x.po2 / f) : null;
  }
  function abgLast(dy, k) {
    var ps = ((dy && dy.abg && dy.abg.panels) || []).filter(function (x) { return num(x[k]) !== null; });
    if (!ps.length) return null;
    ps.sort(function (a, b) { return (a.time || '').localeCompare(b.time || ''); });
    return +ps[ps.length - 1][k];
  }
  var IND = {
    'Tmax': { u: '°C', dir: -1, f: function (p, dk) { return extreme(p.days[dk].inf, 'tmax', 'max'); } },
    'WBC': { u: '10³/µL', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].inf, 'wbc')); } },
    'PCT': { u: 'ng/mL', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].inf, 'pct')); } },
    'CRP': { u: 'mg/L', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].inf, 'crp')); } },
    'Lactate': { u: 'mmol/L', dir: -1, f: function (p, dk) { var v = num(latest(p.days[dk].hemo, 'lac')); return v !== null ? v : abgLast(p.days[dk], 'lac'); } },
    'MAP': { u: 'mmHg', dir: 1, f: function (p, dk) { return extreme(p.days[dk].hemo, 'map', 'min'); } },
    'NE': { u: 'µg/kg/min', dir: -1, f: function (p, dk, pr) { return vasoOn(p, dk, pr).ne; } },
    'VIS': { u: '', dir: -1, f: function (p, dk, pr) { return vasoOn(p, dk, pr).vis; } },
    'ScvO₂': { u: '%', dir: 1, f: function (p, dk) { return num(latest(p.days[dk].hemo, 'scvo2')); } },
    'P/F': { u: '', dir: 1, f: function (p, dk) { return pfRatio(p.days[dk]); } },
    'FiO₂': { u: '%', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].resp, 'fio2')); } },
    'PEEP': { u: 'cmH₂O', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].resp, 'peep')); } },
    'SpO₂': { u: '%', dir: 1, f: function (p, dk) { return num(latest(p.days[dk].resp, 'spo2')); } },
    'PaCO₂': { u: 'mmHg', dir: 0, f: function (p, dk) { return abgLast(p.days[dk], 'pco2'); } },
    'pH': { u: '', dir: 0, f: function (p, dk) { return abgLast(p.days[dk], 'ph'); } },
    'RR': { u: '/min', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].resp, 'rr')); } },
    'Cr': { u: 'mg/dL', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].renal, 'cr')); } },
    'UO': { u: 'mL/24 h', dir: 1, f: function (p, dk) { return uo24(p.days[dk]); } },
    'Balance': { u: 'mL', dir: -1, f: function (p, dk) { return balanceDay(p.days[dk]); } },
    'K': { u: 'mmol/L', dir: 0, f: function (p, dk) { return num(latest(p.days[dk].lyte, 'k')); } },
    'Hb': { u: 'g/dL', dir: 1, f: function (p, dk) { return num(latest(p.days[dk].heme, 'hb')); } },
    'Plt': { u: '10³/µL', dir: 1, f: function (p, dk) { return num(latest(p.days[dk].heme, 'plt')); } },
    'INR': { u: '', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].heme, 'inr')); } },
    'Fibrinogen': { u: 'mg/dL', dir: 1, f: function (p, dk) { return num(latest(p.days[dk].heme, 'fib')); } },
    'Bilirubin': { u: 'mg/dL', dir: -1, f: function (p, dk) { return num(latest(p.days[dk].heme, 'bili')); } },
    'Drain output': { u: 'mL', dir: -1, f: function (p, dk) { var r = p.days[dk].renal; if (!r) return null; return (r.drainages || []).filter(function (d) { return d.active !== false && !/ng|og|tube/i.test(d.name || ''); }).reduce(function (s, d) { return s + (d.snapshots || []).filter(function (x) { return x.is24h !== false; }).reduce(function (a, x) { return a + (+x.output_ml || 0); }, 0); }, 0) || null; } },
    'RASS': { u: '', dir: 0, f: function (p, dk) { return num(latest(p.days[dk].neuro, 'rass')); } },
    'Glucose': { u: 'mg/dL', dir: 0, f: function (p, dk) { var g = ((p.days[dk].nutr && p.days[dk].nutr.glucose && p.days[dk].nutr.glucose.snapshots) || []).map(function (x) { return num(x.bg); }).filter(function (x) { return x !== null; }); return g.length ? Math.max.apply(null, g) : null; } },
    'EN kcal %': { u: '%', dir: 1, f: function (p, dk) { var n = p.days[dk].nutr; if (!n || !num(n.target_kcal)) return null; var k = (n.feedings || []).filter(function (f) { return f.active; }).reduce(function (s, f) { return s + (+f.kcal || 0); }, 0); return Math.round(k / n.target_kcal * 100); } }
  };
  function indicatorSeries(p, name, presets, fromDk) {
    var def = IND[name]; if (!def) return null;
    var ds = days(p).filter(function (k) { return !fromDk || k >= prevDay(p, fromDk) || k >= fromDk; });
    var vals = ds.map(function (dk) { var v = null; try { v = def.f(p, dk, presets); } catch (e) { v = null; } return { dk: dk, n: dayNo(p, dk), v: v }; });
    var nums = vals.filter(function (x) { return x.v !== null; });
    var trend = 'No data';
    if (nums.length >= 2) {
      var a = nums[0].v, b = nums[nums.length - 1].v;
      if (def.dir === 0) trend = b === a ? 'Stable' : (b > a ? 'Up' : 'Down');
      else {
        var better = def.dir < 0 ? b < a : b > a;
        var same = Math.abs(b - a) < 1e-9;
        trend = same ? 'Unchanged' : (better ? 'Improving' : 'Worsening');
      }
    } else if (nums.length === 1) trend = 'One value';
    return { name: name, unit: def.u, values: vals, trend: trend };
  }

  /* ---------- problem templates ---------- */
  var TEMPLATES = {
    sepsis: { label: 'Infection / sepsis', organ: 'INFECTION', name: 'Infection', intv: 'Antibiotics + source control', ind: ['Tmax', 'WBC', 'PCT', 'CRP', 'Lactate', 'NE'], cp: 72,
      yes: ['De-escalate per culture and sensitivity', 'Set duration and stop date', 'Daily PCT until < 0.5 or −80% from peak'],
      partial: ['Continue, recheck at 48 h', 'Repeat imaging for residual collection', 'Review drain output and character'],
      no: ['Re-culture, check sensitivity and resistance flags', 'Imaging for source, consider re-look', 'Escalate antimicrobials, consult ID', 'Consider fungal coverage if risk factors'] },
    resp: { label: 'Respiratory failure', organ: 'RESPIRATORY', name: 'Hypoxemic respiratory failure', intv: 'Lung-protective ventilation, PEEP titration, negative balance', ind: ['P/F', 'FiO₂', 'PEEP', 'SpO₂', 'PaCO₂', 'pH', 'RR'], cp: 48,
      yes: ['Wean FiO₂ / PEEP', 'SAT + SBT, extubate if pass', 'Plan post-extubation support'],
      partial: ['Keep PEEP 5–8, wean FiO₂ to ≤ 40%', 'Continue negative balance', 'Re-evaluate tomorrow'],
      no: ['Recruitment / PEEP titration', 'Prone if P/F < 150', 'Look for VAP, overload, atelectasis, effusion', 'Chest imaging, lung ultrasound'] },
    shock: { label: 'Shock', organ: 'HEMODYNAMIC', name: 'Shock', intv: 'Fluid to responsiveness, NE to MAP ≥ 65', ind: ['MAP', 'VIS', 'NE', 'Lactate', 'ScvO₂', 'UO'], cp: 24,
      yes: ['Wean vasopressor', 'Stop fluids, start de-resuscitation'], partial: ['Reassess fluid responsiveness', 'Echo'],
      no: ['Reassess shock type, echo', 'Add vasopressin / inotrope', 'Look for source or bleeding', 'Steroids if refractory'] },
    aki: { label: 'AKI', organ: 'RENAL', name: 'Acute kidney injury', intv: 'Optimise perfusion, stop nephrotoxins', ind: ['Cr', 'UO', 'K', 'pH', 'Balance'], cp: 48,
      yes: ['Plan RRT liberation', 'Renal dosing review'], partial: ['Furosemide stress test', 'Review nephrotoxins'],
      no: ['Start or adjust RRT', 'Check obstruction, abdominal pressure'] },
    bleed: { label: 'Bleeding', organ: 'HEME', name: 'Postoperative bleeding', intv: 'Transfuse to target, correct coagulopathy', ind: ['Hb', 'Plt', 'INR', 'Fibrinogen', 'Drain output', 'Lactate'], cp: 24,
      yes: ['Stop transfusion, monitor Hb'], partial: ['Repeat coagulation, consider TEG / ROTEM'],
      no: ['Re-explore or embolisation', 'Massive transfusion protocol'] },
    graft_lt: { label: 'Liver graft (EAD watch)', organ: 'GRAFT · LIVER', name: 'Liver graft function', intv: 'Graft perfusion, avoid reflex fluid for lactate', ind: ['Lactate', 'Bilirubin', 'INR', 'Plt'], cp: 168,
      yes: ['Continue immunosuppression per protocol'], partial: ['Doppler, trend LFTs daily'],
      no: ['EAD (Olthoff): bilirubin ≥ 10 or INR ≥ 1.6 on POD 7, or AST/ALT > 2000 in first 7 days', 'Doppler / imaging for vascular cause', 'Discuss with transplant team'] },
    graft_kt: { label: 'Kidney graft (DGF watch)', organ: 'GRAFT · KIDNEY', name: 'Kidney graft function', intv: 'Graft perfusion, MAP target, euvolaemia', ind: ['Cr', 'UO', 'K', 'MAP'], cp: 168,
      yes: ['Continue immunosuppression per protocol'], partial: ['Graft Doppler'],
      no: ['Dialysis in week 1 = delayed graft function', 'Doppler, check urine leak / obstruction', 'Discuss with transplant team'] },
    custom: { label: 'Custom', organ: 'OTHER', name: '', intv: '', ind: [], cp: 48, yes: [], partial: [], no: [] }
  };

  function problemLane(p, pr) {
    var ds = days(p);
    var start = Math.max(0, ds.indexOf(pr.startDk) >= 0 ? ds.indexOf(pr.startDk) : 0);
    var events = [{ d: start, label: pr.cycles && pr.cycles[0] ? shortText(pr.cycles[0].intv, 18) : 'Start', kind: 'dot' }];
    (pr.cycles || []).forEach(function (c, ci) {
      var cpIdx = ds.indexOf(c.cpDk);
      var cpD = cpIdx >= 0 ? cpIdx : start + Math.ceil((c.cpHours || 48) / 24) + (dayDiff(ds[ds.length - 1], c.cpDk || ds[ds.length - 1]) > 0 ? 0 : 0);
      if (cpIdx < 0 && c.cpDk) cpD = ds.length - 1 + dayDiff(ds[ds.length - 1], c.cpDk);
      events.push({ d: cpD, label: c.decision ? decisionLabel(c.decision) : (cpD <= ds.length - 1 ? 'Checkpoint' : 'Checkpoint'), kind: c.decision === 'no' ? 'setback' : (c.decision ? 'dot' : 'cp') });
    });
    var resolvedIdx = pr.resolvedDk ? ds.indexOf(pr.resolvedDk) : -1;
    if (resolvedIdx >= 0) events.push({ d: resolvedIdx, label: 'Resolved', kind: 'met' });
    var last = pr.cycles && pr.cycles.length ? pr.cycles[pr.cycles.length - 1] : null;
    var target = pr.targetDk ? (ds.length - 1 + dayDiff(ds[ds.length - 1], pr.targetDk)) : null;
    var stage = pr.status === 'resolved' ? 'Liberated' : (last && last.decision === 'yes' ? 'Weaning / trial' : (last && last.decision === 'no' ? 'Acute' : 'Ready to screen'));
    var label = pr.status === 'resolved' ? 'Resolved' : (last && last.decision ? decisionLabel(last.decision) : 'Checkpoint pending');
    return { id: pr.id, organ: pr.organ, name: pr.name, color: '#1D4ED8', kind: 'problem', stage: stage, stageLabel: label, blockers: [],
      start: start, off: resolvedIdx >= 0 ? resolvedIdx : null, obsEnd: null, onNow: resolvedIdx < 0, events: events, target: target, current: pr.intv || '' };
  }
  function decisionLabel(d) { return { yes: 'Responding', partial: 'Partial', no: 'Not responding' }[d] || d; }
  function shortText(t, n) { t = String(t || ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; }

  /* ---------- auto changes (day vs previous day) ---------- */
  function changes(p, dk, presets) {
    var pk = prevDay(p, dk); if (!pk) return [];
    var a = dayState(p, pk, presets), b = dayState(p, dk, presets), out = [];
    if (!a.vaso.on && b.vaso.on) out.push({ t: 'Vasopressor started: ' + currentLabel('vaso', b), kind: 'setback' });
    else if (a.vaso.on && !b.vaso.on) out.push({ t: 'Vasopressor off', kind: 'progress' });
    else if (a.vaso.on && b.vaso.on && Math.abs(b.vaso.ne - a.vaso.ne) >= 0.02) out.push({ t: 'NE ' + fmt(a.vaso.ne) + ' → ' + fmt(b.vaso.ne), kind: b.vaso.ne < a.vaso.ne ? 'progress' : 'setback' });
    if (!a.mv && b.mv) out.push({ t: 'Intubated / MV started', kind: 'setback' });
    else if (a.mv && !b.mv) out.push({ t: 'Off MV → ' + (b.resp.label || 'no support'), kind: 'progress' });
    else if (a.mv && b.mv) {
      if (a.resp.mode !== b.resp.mode && b.resp.mode) out.push({ t: 'Mode ' + (a.resp.mode || '—') + ' → ' + b.resp.mode, kind: 'neutral' });
      if (a.resp.fio2 !== null && b.resp.fio2 !== null && a.resp.fio2 !== b.resp.fio2) out.push({ t: 'FiO₂ ' + a.resp.fio2 + ' → ' + b.resp.fio2 + '%', kind: b.resp.fio2 < a.resp.fio2 ? 'progress' : 'setback' });
      if (a.resp.peep !== null && b.resp.peep !== null && a.resp.peep !== b.resp.peep) out.push({ t: 'PEEP ' + a.resp.peep + ' → ' + b.resp.peep, kind: b.resp.peep < a.resp.peep ? 'progress' : 'setback' });
    }
    if (!a.mv && !b.mv && a.resp.label !== b.resp.label && (a.resp.label || b.resp.label)) out.push({ t: 'Resp support ' + (a.resp.label || 'none') + ' → ' + (b.resp.label || 'none'), kind: (['niv','hfnc','mv'].indexOf(b.resp.kind) >= 0 && ['o2','none'].indexOf(a.resp.kind) >= 0) ? 'setback' : 'progress' });
    if (!a.rrt && b.rrt) out.push({ t: (b.rrtMode || 'RRT') + ' started', kind: 'setback' });
    else if (a.rrt && !b.rrt) out.push({ t: (a.rrtMode || 'RRT') + ' stopped', kind: 'progress' });
    if (!a.mcs.length && b.mcs.length) out.push({ t: b.mcs.join(', ') + ' started', kind: 'setback' });
    else if (a.mcs.length && !b.mcs.length) out.push({ t: a.mcs.join(', ') + ' removed', kind: 'progress' });
    if (!a.sed.on && b.sed.on) out.push({ t: 'Sedation infusion started', kind: 'setback' });
    if (a.sed.on && !b.sed.on) out.push({ t: 'Sedation infusion off', kind: 'progress' });
    if (a.cam !== 1 && b.cam === 1) out.push({ t: 'CAM-ICU positive', kind: 'setback' });
    var abx = (p.antibiotics || []);
    abx.forEach(function (x) {
      if (x.startDate === dk) out.push({ t: 'Started ' + x.drug, kind: 'neutral' });
      if (x.stopDate === dk) out.push({ t: 'Stopped ' + x.drug, kind: 'neutral' });
    });
    (p.cultures || []).forEach(function (c) {
      if ((c.resultDate || c.date) === dk && c.status === 'positive') out.push({ t: 'Culture: ' + (c.specimen || '') + ' ' + (c.organism || 'positive'), kind: 'neutral' });
    });
    return out;
  }

  /* ---------- ABCDEF ---------- */
  function abcdef(p, dk, presets, S, manual) {
    var st = dayState(p, dk, presets); manual = manual || {};
    var A = st.cpot === null ? { s: 'No data', c: 'none', t: 'CPOT not recorded' } : { s: st.cpot >= 3 ? 'Pain' : 'Done', c: st.cpot >= 3 ? 'bad' : 'ok', t: 'CPOT ' + st.cpot };
    var B;
    if (!st.mv) B = { s: 'N/A', c: 'none', t: 'Not on MV' };
    else {
      var bl = blockers('mv', st, null, p, dk, S);
      B = bl.length ? { s: 'Not ready', c: 'warn', t: bl.join(' · ') } : { s: 'SBT due', c: 'due', t: 'SBT screen met' };
    }
    var C = st.sed.on ? { s: 'Infusion on', c: 'warn', t: st.sed.drugs.join(', ') } : { s: 'Done', c: 'ok', t: 'No sedative infusion' };
    var D = st.cam === null ? { s: 'No data', c: 'none', t: 'CAM-ICU not recorded' + (st.rass !== null ? ' · RASS ' + st.rass : '') } : (st.cam === 1 ? { s: 'Delirium', c: 'bad', t: 'CAM-ICU positive' } : { s: 'Done', c: 'ok', t: 'CAM-ICU negative' + (st.rass !== null ? ' · RASS ' + st.rass : '') });
    var eBlock = [];
    if (st.rass !== null && st.rass < S.rassDeep) eBlock.push('RASS ' + st.rass);
    if (st.vaso.on && st.vaso.ne > S.neLow) eBlock.push('NE above low dose');
    var E = manual.e ? { s: 'Done', c: 'ok', t: 'Mobilised today' } : (eBlock.length ? { s: 'Blocked', c: 'bad', t: eBlock.join(' · ') } : { s: 'Due', c: 'due', t: 'No auto blocker' });
    var F = manual.f ? { s: 'Done', c: 'ok', t: 'Family updated today' } : { s: 'Due', c: 'due', t: 'Tick when family updated' };
    return { A: A, B: B, C: C, D: D, E: E, F: F };
  }

  /* ---------- ward readiness ---------- */
  function wardReadiness(p, presets, S, pw) {
    var ds = days(p); var today = ds.length - 1; if (today < 0) return [];
    var states = ds.map(function (dk) { return dayState(p, dk, presets); });
    function offFor(id) { var n = 0; for (var i = today; i >= 0; i--) { if (isOn(states[i], id)) break; n++; } return n; }
    var st = states[today];
    var items = [];
    var vOff = offFor('vaso');
    items.push({ t: 'Off vasopressor ≥ 24 h', ok: !st.vaso.on && vOff >= 2, s: st.vaso.on ? 'On' : (vOff >= 2 ? 'Met' : 'Off < 24 h') });
    var mOff = offFor('mv');
    items.push({ t: 'Off MV ≥ 24 h', ok: !st.mv && mOff >= 2, s: st.mv ? 'On MV' : (mOff >= 2 ? 'Met' : 'Off < 24 h') });
    items.push({ t: 'No NIV / HFNC', ok: st.resp.kind !== 'niv' && st.resp.kind !== 'hfnc', s: (st.resp.kind === 'niv' || st.resp.kind === 'hfnc') ? st.resp.label : 'Met' });
    items.push({ t: 'No CRRT (IHD on ward OK)', ok: !st.rrt || /hd|ihd/i.test(st.rrtMode || '') && !/crrt|cvvh/i.test(st.rrtMode || ''), s: st.rrt ? st.rrtMode : 'Met' });
    items.push({ t: 'No sedative infusion, CAM-ICU negative', ok: !st.sed.on && st.cam !== 1, s: st.sed.on ? 'Infusion on' : (st.cam === 1 ? 'Delirium' : 'Met') });
    var open = ((pw && pw.problems) || []).filter(function (x) { return x.status !== 'resolved'; });
    var bad = open.filter(function (x) { var c = x.cycles && x.cycles[x.cycles.length - 1]; return !c || c.decision !== 'yes'; });
    items.push({ t: 'Problems resolved or responding', ok: bad.length === 0, s: bad.length ? bad.length + ' open' : 'Met' });
    ((pw && pw.wardExtra) || []).forEach(function (x) { items.push({ t: x.t, ok: !!x.ok, s: x.ok ? 'Met' : 'Not yet', manual: true, id: x.id }); });
    return items;
  }

  /* ---------- ERAS templates ---------- */
  var ERAS = {
    colorectal: { label: 'Colorectal', keys: ['colectomy', 'hartmann', 'colorectal', 'anterior resection', 'hemicolectomy', 'ileostomy', 'colostomy', 'rectal'], src: 'ERAS Society colorectal guideline', items: [
      ['POD 0', 'Multimodal, opioid-sparing analgesia'], ['POD 0', 'PONV prophylaxis'], ['POD 0', 'Goal-directed fluid, aim near-zero balance'], ['POD 0', 'VTE prophylaxis'],
      ['POD 1', 'Stop IV maintenance fluid'], ['POD 1', 'Urinary catheter out'], ['POD 1', 'Out of bed / mobilise'], ['POD 1', 'Early enteral / oral intake'],
      ['POD 1', 'Glucose < 180 mg/dL'], ['POD 2', 'Bowel function / stoma output'], ['POD 3', 'Drain review for removal'], ['POD 3', 'NG out when not needed']] },
    whipple: { label: 'Pancreatoduodenectomy', keys: ['whipple', 'pancreatoduodenectomy', 'pancreaticoduodenectomy', 'pppd'], src: 'ERAS Society pancreatoduodenectomy guideline', items: [
      ['POD 0', 'Multimodal analgesia (epidural or wound catheter)'], ['POD 1', 'NG tube out'], ['POD 1', 'Mobilise'], ['POD 1–2', 'Urinary catheter out'],
      ['POD 1–2', 'Oral fluids, then diet as tolerated'], ['POD 3', 'Drain amylase, early drain removal if low'], ['Daily', 'Glucose control'], ['Daily', 'Watch delayed gastric emptying, POPF']] },
    liver: { label: 'Hepatectomy', keys: ['hepatectomy', 'liver resection', 'segmentectomy', 'lobectomy of liver'], src: 'ERAS Society liver surgery guideline', items: [
      ['POD 0', 'Opioid-sparing analgesia'], ['POD 0', 'Euvolaemia after low-CVP resection'], ['POD 1', 'Oral intake'], ['POD 1', 'Mobilise'],
      ['POD 1–2', 'Urinary catheter out'], ['POD 1–5', 'Bilirubin / INR trend, watch liver failure'], ['Daily', 'Phosphate replacement'], ['Daily', 'VTE prophylaxis']] },
    eso: { label: 'Esophagectomy', keys: ['esophagectomy', 'oesophagectomy', 'ivor lewis', 'mckeown'], src: 'ERAS Society esophagectomy guideline', items: [
      ['POD 0', 'Early extubation'], ['POD 0', 'Head up 30°, aspiration precautions'], ['POD 1', 'Jejunal feeding start'], ['POD 1', 'Mobilise'],
      ['POD 1–3', 'Chest drain review'], ['Daily', 'New AF, pneumonia watch'], ['Per protocol', 'NG decompression, then removal'], ['After leak check', 'Oral intake']] },
    cardiac: { label: 'Cardiac surgery', keys: ['cabg', 'valve', 'avr', 'mvr', 'bypass', 'aortic', 'cardiac'], src: 'ERAS Cardiac Society / STS consensus', items: [
      ['≤ 6 h', 'Extubation'], ['POD 0', 'Light sedation, delirium screening'], ['POD 0', 'Multimodal analgesia'], ['POD 0–1', 'Chest tube removal when output low'],
      ['POD 1', 'Early mobilisation, rehabilitation'], ['Daily', 'Glucose control'], ['Daily', 'AKI prevention'], ['Daily', 'Rhythm, new-onset AF']] },
    flap: { label: 'Head & neck free flap', keys: ['free flap', 'flap', 'neck dissection', 'glossectomy', 'mandibulectomy'], src: 'ERAS Society head & neck free flap guideline', items: [
      ['0–48 h', 'Flap check q1h'], ['POD 0', 'Airway / tracheostomy plan'], ['≤ 24 h', 'Enteral feeding start'], ['POD 1', 'Mobilise'],
      ['POD 1–2', 'Urinary catheter out'], ['≤ 24 h', 'Stop prophylactic antibiotics'], ['Daily', 'Avoid fluid overload, keep warm'], ['Daily', 'VTE prophylaxis']] },
    lt: { label: 'Liver transplant', keys: ['liver transplant', 'ldlt', 'ddlt', 'olt'], src: 'ERAS4OLT / ILTS guidance', items: [
      ['≤ 6 h', 'Early extubation if graft and haemodynamics stable'], ['POD 0', 'Lactate as graft-clearance signal, no reflex fluid without shock signs'], ['POD 0–1', 'Doppler: hepatic artery, portal and hepatic veins'],
      ['POD 0–7', 'AST / ALT trend: > 2000 IU/L = EAD'], ['POD 7', 'Bilirubin ≥ 10 mg/dL or INR ≥ 1.6 = EAD (Olthoff)'], ['POD 1', 'Immunosuppression start, tacrolimus trough'],
      ['POD 1', 'Early enteral / oral intake'], ['POD 1', 'Mobilise'], ['Daily', 'Drain output: bile, blood, ascites'], ['Daily', 'Renal function, limit CNI nephrotoxicity'],
      ['Daily', 'Infection prophylaxis per protocol'], ['POD 2–3', 'Urinary catheter out']] },
    kt: { label: 'Kidney transplant', keys: ['kidney transplant', 'renal transplant', 'ldkt', 'ddkt'], src: 'ERAS kidney transplant pathways · unit protocol', items: [
      ['POD 0', 'Graft perfusion: MAP target, euvolaemia'], ['POD 0', 'Hourly urine output'], ['POD 0–1', 'Graft Doppler ultrasound'],
      ['POD 1', 'Induction / tacrolimus, trough levels'], ['POD 1', 'Early oral intake, mobilise'], ['POD 1–7', 'Creatinine trend · dialysis in week 1 = DGF'],
      ['Daily', 'Drain: urine leak (drain creatinine), lymphocele'], ['Daily', 'Infection prophylaxis per protocol'], ['POD 3–5', 'Urinary catheter out per protocol']] }
  };
  function guessEras(p) {
    var procs = (p.surgeries || []).map(function (s) { return lc(s.proc); }).join(' | ') + ' | ' + lc(p.admitDx);
    var best = null;
    // transplant first: more specific
    ['lt', 'kt', 'whipple', 'eso', 'liver', 'flap', 'cardiac', 'colorectal'].forEach(function (k) {
      if (best) return;
      if (ERAS[k].keys.some(function (w) { return procs.indexOf(w) >= 0; })) best = k;
    });
    if (!best && p.spec === 'cvs') best = 'cardiac';
    if (!best && p.spec === 'flap') best = 'flap';
    return best;
  }
  function surgeryDate(p, type) {
    var ss = (p.surgeries || []).filter(function (s) { return s.date; });
    if (!ss.length) return null;
    if (type && ERAS[type]) {
      var m = ss.filter(function (s) { return ERAS[type].keys.some(function (w) { return lc(s.proc).indexOf(w) >= 0; }); });
      if (m.length) return m[m.length - 1].date;
    }
    return ss[ss.length - 1].date;
  }

  /* ---------- whole patient summary for dashboard ---------- */
  function summary(p, presets, S, pw) {
    var ds = days(p); var dk = ds[ds.length - 1];
    var lanes = supportLanes(p, presets, S);
    var on = lanes.filter(function (l) { return l.onNow; });
    var ward = wardReadiness(p, presets, S, pw);
    var met = ward.filter(function (w) { return w.ok; }).length;
    var probs = ((pw && pw.problems) || []);
    var dueToday = [];
    probs.forEach(function (pr) { (pr.cycles || []).forEach(function (c) { if (!c.decision && c.cpDk && c.cpDk <= dk) dueToday.push({ pid: p.id, prob: pr.name, cpDk: c.cpDk }); }); });
    var notResp = probs.filter(function (pr) { var c = pr.cycles && pr.cycles[pr.cycles.length - 1]; return pr.status !== 'resolved' && c && c.decision === 'no'; });
    var ch = dk ? changes(p, dk, presets) : [];
    var setbacks = ch.filter(function (c) { return c.kind === 'setback'; });
    return { id: p.id, bed: p.bed || '', name: p.name || '', dk: dk, dayNo: ds.length, lanes: lanes, on: on, ward: ward, wardMet: met, wardTotal: ward.length,
      track: (pw && pw.track) || 'lib', problems: probs, due: dueToday, notResp: notResp, changes: ch, setbacks: setbacks };
  }


  /* ---------- sheet output (plain text for the SOAP "P" section, Markdown sheet) ---------- */
  var NEXT = {
    mv: { 'Acute': 'Treat cause; lung-protective ventilation; reassess blockers daily', 'Ready to screen': 'SAT + SBT today', 'Weaning / trial': 'Continue SBT / PSV wean; assess extubation readiness (cough, secretions, airway)' },
    nrs: { 'Acute': 'Continue NIV / HFNC; watch for failure (ROX, work of breathing)', 'Ready to screen': 'Wean to conventional O₂', 'Weaning / trial': 'Continue wean to conventional O₂' },
    vaso: { 'Acute': 'Resuscitate to MAP ≥ 65; source control; reassess shock type', 'Ready to screen': 'Wean vasopressor to off, keep MAP ≥ 65', 'Weaning / trial': 'Continue vasopressor wean, keep MAP ≥ 65' },
    rrt: { 'Acute': 'Continue RRT; reassess trial-off criteria daily', 'Ready to screen': 'Trial off CRRT; follow UO, K⁺, fluid balance', 'Weaning / trial': 'Trial off RRT; follow UO, K⁺, fluid balance' },
    sed: { 'Acute': 'Lighten sedation toward RASS ≥ −2 when safe', 'Ready to screen': 'Stop / minimise sedative infusion; daily SAT', 'Weaning / trial': 'Continue weaning sedative infusion' },
    mcs: { 'Acute': 'Continue MCS; daily weaning assessment', 'Ready to screen': 'MCS weaning trial', 'Weaning / trial': 'Continue MCS wean' }
  };
  function shortSupport(n) { return n.replace('Renal replacement therapy', 'RRT').replace('Mechanical circulatory support', 'MCS').replace('Mechanical ventilation', 'MV').replace('Sedation infusion', 'Sedation'); }
  function trendLine(p, pr, presets) {
    return (pr.ind || []).map(function (n) {
      var x = indicatorSeries(p, n, presets, pr.startDk); if (!x) return null;
      var v = x.values.filter(function (y) { return y.v !== null; });
      if (!v.length) return null;
      var arrow = { Improving: ' (improving)', Worsening: ' (worsening)', Unchanged: ' (unchanged)' }[x.trend] || '';
      return n + ' ' + (v.length > 1 ? fmt(v[0].v) + '→' : '') + fmt(v[v.length - 1].v) + arrow;
    }).filter(Boolean).join(', ');
  }
  function planItems(p, presets, S, pw) {
    pw = pw || {}; var ds = days(p), dk = ds[ds.length - 1], n = ds.length - 1;
    var P = [];
    var pal = pw.track === 'pal';
    if (pal) P.push({ title: 'Goals of care: palliative / comfort care', items: ['Comfort-focused plan; review each organ support for withdrawal', 'Symptom control: pain, dyspnoea, delirium, secretions', 'Family meeting and support'] });
    (pw.problems || []).filter(function (x) { return x.status !== 'resolved'; }).forEach(function (pr) {
      var c = pr.cycles[pr.cycles.length - 1], it = [];
      it.push(c.intv + ' (since ' + c.startDk + ')');
      var tl = trendLine(p, pr, presets); if (tl) it.push('Response: ' + tl);
      if (c.decision) {
        it.push('Checkpoint ' + c.cpDk + ': ' + decisionLabel(c.decision));
        (c[c.decision] || []).forEach(function (t) { it.push('→ ' + t); });
      } else it.push('Checkpoint ' + c.cpDk + (c.cpDk <= dk ? ' — due now' : '') + ' (' + c.cpHours + ' h): decide responding / partial / not responding');
      P.push({ title: pr.name + (pr.organ ? ' [' + pr.organ.toLowerCase() + ']' : ''), items: it });
    });
    if (!pal) supportLanes(p, presets, S).forEach(function (l) {
      if (l.stage === 'Liberated') return;
      var it = [l.current];
      if (l.stage === 'Observation') {
        it.push('Off since D' + (l.off + 1) + '; observe until D' + (l.obsEnd + 1));
        if (l.id === 'rrt') { it.push('After 72 h RRT-free: UNDERSCORE ≥ 2 favours dialysis catheter removal'); it.push('Success = no RRT for 7 days'); }
      } else {
        if (l.blockers.length) it.push('Blocked by: ' + l.blockers.join('; '));
        var nx = NEXT[l.id] && NEXT[l.id][l.stage]; if (nx) it.push(nx);
      }
      P.push({ title: 'Liberation: ' + shortSupport(l.name) + ' — ' + l.stage, items: it });
    });
    var a = abcdef(p, dk, presets, S, (pw.abcdef || {})[dk]), ab = [];
    var nm = { A: 'Pain assessment (CPOT)', B: 'SAT + SBT', C: 'Sedation', D: 'Delirium (CAM-ICU)', E: 'Early mobility', F: 'Family update' };
    'ABCDEF'.split('').forEach(function (k) { var x = a[k]; if (x.c === 'ok' || x.c === 'none' && x.s === 'N/A') return; ab.push(k + ' ' + nm[k] + ': ' + x.s + (x.t ? ' (' + x.t + ')' : '')); });
    if (ab.length) P.push({ title: 'ABCDEF bundle', items: ab });
    var et = pw.eras && pw.eras.type, T = et && ERAS[et];
    if (T) {
      var sd = surgeryDate(p, et), pod = sd ? dayDiff(sd, dk) : null, er = [];
      T.items.forEach(function (x, i) { var st = (pw.eras.status || {})[i]; if (st === 'Due' || st === 'Behind') er.push(x[0] + ' ' + x[1] + ' — ' + st.toLowerCase()); });
      if (er.length) P.push({ title: 'ERAS (' + T.label + (pod !== null ? ', POD ' + pod : '') + ')', items: er });
    }
    if (!pal) {
      var w = wardReadiness(p, presets, S, pw), left = w.filter(function (x) { return !x.ok; });
      P.push({ title: 'Disposition', items: left.length ? ['Ward readiness ' + (w.length - left.length) + '/' + w.length + '; pending: ' + left.map(function (x) { return x.t; }).join('; ')] : ['Ward-ready: arrange transfer to ward'] });
    }
    return P;
  }
  function planText(p, presets, S, pw, opt) {
    opt = opt || {}; var ds = days(p), dk = ds[ds.length - 1];
    var P = planItems(p, presets, S, pw), s = '';
    if (!opt.bare) s += 'P (SICU Pathway)  ' + dk + '  ICU day ' + ds.length + '  ·  ' + (pw && pw.track === 'pal' ? 'Palliative track' : 'Goal: liberation → ward') + '\n';
    var start = opt.startAt || 1;
    P.forEach(function (x, i) { s += '#' + (i + start) + ' ' + x.title + '\n' + x.items.map(function (t) { return '   - ' + t; }).join('\n') + '\n'; });
    return s;
  }
  function sheetMD(p, presets, S, pw, sits) {
    pw = pw || {}; var ds = days(p), dk = ds[ds.length - 1];
    var s = '# SICU Pathway sheet — ' + (p.bed || '') + ' · ' + (p.name || '') + '\n\n';
    s += dk + ' · ICU day ' + ds.length + ' · ' + (p.admitDx || '') + ' · ' + (pw.track === 'pal' ? 'Palliative track' : 'Goal: liberation → ward') + '\n\n';
    (p.surgeries || []).forEach(function (x) { s += '- s/p ' + x.proc + ' (POD ' + dayDiff(x.date, dk) + ')\n'; });
    s += '\n## Organ support\n\n| Support | Stage | Now | Blockers |\n|---|---|---|---|\n';
    var L = supportLanes(p, presets, S);
    if (!L.length) s += '| — | | | |\n';
    L.forEach(function (l) { s += '| ' + shortSupport(l.name) + ' | ' + l.stage + ' | ' + l.current + ' | ' + (l.blockers.join('; ') || '—') + ' |\n'; });
    var pr = (pw.problems || []);
    if (pr.length) {
      s += '\n## Problems\n';
      pr.forEach(function (x) {
        var c = x.cycles[x.cycles.length - 1];
        s += '\n### ' + x.name + (x.status === 'resolved' ? ' (resolved ' + x.resolvedDk + ')' : ' — ' + (c.decision ? decisionLabel(c.decision) : 'checkpoint ' + c.cpDk)) + '\n\n';
        s += 'Intervention: ' + c.intv + ' (since ' + c.startDk + ')\n\n';
        if (x.ind.length) {
          var ser = x.ind.map(function (n) { return indicatorSeries(p, n, presets, x.startDk); }).filter(Boolean);
          if (ser.length) {
            s += '| Indicator | ' + ser[0].values.map(function (v) { return 'D' + v.n; }).join(' | ') + ' | Trend |\n|---|' + ser[0].values.map(function () { return '---|'; }).join('') + '---|\n';
            ser.forEach(function (y) { s += '| ' + y.name + ' | ' + y.values.map(function (v) { return v.v === null ? '—' : fmt(v.v); }).join(' | ') + ' | ' + y.trend + ' |\n'; });
          }
        }
      });
    }
    if (sits && sits.length) { s += '\n## Situations & changes (last 3 days)\n\n'; sits.forEach(function (x) { s += '- ' + x.dk + ' ' + x.t + '\n'; }); }
    s += '\n## Plan\n\n```\n' + planText(p, presets, S, pw, { bare: true }) + '```\n';
    return s;
  }


  /* ---------- storage: IndexedDB (no 5 MB localStorage cap shared with the Rounding Board on the same origin) ---------- */
  var STORE_DB = 'sicu_pathway', STORE_OS = 'kv', STORE_KEY = 'data';
  function idbOpen() {
    return new Promise(function (res, rej) {
      if (typeof indexedDB === 'undefined') return rej(new Error('IndexedDB not available'));
      var r = indexedDB.open(STORE_DB, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(STORE_OS); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error || new Error('IndexedDB open failed')); };
      r.onblocked = function () { rej(new Error('IndexedDB blocked')); };
    });
  }
  function idbDo(mode, fn) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(STORE_OS, mode), os = tx.objectStore(STORE_OS), out;
        var q = fn(os); if (q) q.onsuccess = function () { out = q.result; };
        tx.oncomplete = function () { db.close(); res(out); };
        tx.onerror = tx.onabort = function () { db.close(); rej(tx.error || new Error('IndexedDB write failed')); };
      });
    });
  }
  var store = {
    load: function () { return idbDo('readonly', function (os) { return os.get(STORE_KEY); }).then(function (x) { return (x && x.patients) ? x : null; }); },
    save: function (data) { var copy = JSON.parse(JSON.stringify(data)); return idbDo('readwrite', function (os) { return os.put(copy, STORE_KEY); }); }
  };
  /* Calendar-day arithmetic in UTC so a local time zone (e.g. UTC+8) cannot shift the date. */
  function addDays(dk, n) { var d = new Date(dk + 'T00:00:00Z'); if (isNaN(d)) return null; d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

  var api = { store: store, addDays: addDays, DEFAULT_SETTINGS: DEFAULT_SETTINGS, STAGES: STAGES, SUPPORTS: SUPPORTS, IND: IND, TEMPLATES: TEMPLATES, ERAS: ERAS,
    days: days, dayNo: dayNo, lastDay: lastDay, prevDay: prevDay, dayDiff: dayDiff, latest: latest, num: num,
    vaDose: vaDose, vasoOn: vasoOn, dayState: dayState, uo24: uo24, balanceDay: balanceDay, cumBalance: cumBalance, fluidOverload: fluidOverload,
    blockers: blockers, supportLanes: supportLanes, problemLane: problemLane, indicatorSeries: indicatorSeries, changes: changes,
    planItems: planItems, planText: planText, sheetMD: sheetMD, abcdef: abcdef, wardReadiness: wardReadiness, guessEras: guessEras, surgeryDate: surgeryDate, summary: summary, decisionLabel: decisionLabel, fmt: fmt, pfRatio: pfRatio };
  root.PW = api;
})(typeof window !== 'undefined' ? window : globalThis);
