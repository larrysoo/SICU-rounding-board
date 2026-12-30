// node pathway.test.mjs  — engine checks on synthetic data
import fs from 'fs'; import vm from 'vm'; import assert from 'assert';
const here = new URL('.', import.meta.url).pathname;
const ctx = {}; vm.createContext(ctx); vm.runInContext(fs.readFileSync(here + '../pathway/engine.js', 'utf8'), ctx);
const E = ctx.PW, S = E.DEFAULT_SETTINGS;
const mk = (days) => ({ id: 't1', bed: 'T', weight_kg: 70, days });
const day = (o) => ({ neuro: { monitor: { rass: o.rass ?? 0 }, infusions: [] }, hemo: { monitor: {}, vasoactives: o.ne ? [{ drug: 'Norepinephrine', active: true, dose: o.ne }] : [], mcs: [] },
  resp: { monitor: { support_type: o.mv ? 'MV' : 'NC', mv_mode: o.mode || 'AC-VC', fio2: o.fio2 ?? 40, peep: o.peep ?? 5 } }, renal: { monitor: { uo_ml: o.uo ?? 1000, intake_ml: 1000 }, dialysis: o.rrt || null, drainages: [] } });
let p = mk({ '2026-01-01': day({ mv: 1, ne: 0.3, rass: -4, rrt: 'CRRT', uo: 200 }), '2026-01-02': day({ mv: 1, ne: 0.08, rass: -1, rrt: 'CRRT', uo: 700 }) });
let L = Object.fromEntries(E.supportLanes(p, [], S).map(l => [l.id, l]));
assert.equal(L.vaso.stage, 'Weaning / trial');            // NE falling, no blocker
assert.equal(L.mv.blockers.length, 0);                      // RASS -1, NE 0.08 ≤ 0.1, FiO2 40, PEEP 5
assert.ok(L.rrt.blockers[0].startsWith('UO'));              // UO 200 day before, 700 today < 1000 → wait
p = mk({ '2026-01-01': day({ mv: 1, ne: 0.15, rass: -3, uo: 500, rrt: 'CRRT' }), '2026-01-02': day({ mv: 1, ne: 0.15, rass: -3, uo: 500, rrt: 'CRRT' }) });
L = Object.fromEntries(E.supportLanes(p, [], S).map(l => [l.id, l]));
assert.ok(L.mv.blockers.some(b => b.startsWith('RASS')));   // RASS -3 < -2
assert.ok(L.mv.blockers.some(b => /low dose/.test(b)));     // NE 0.15 > 0.1
assert.ok(L.rrt.blockers.some(b => b.startsWith('UO')));    // UO criteria not met
p = mk({ '2026-01-01': day({ mv: 1, ne: 0.2 }), '2026-01-02': day({}), '2026-01-03': day({}) });
L = Object.fromEntries(E.supportLanes(p, [], S).map(l => [l.id, l]));
assert.equal(L.vaso.stage, 'Liberated'); assert.equal(L.mv.stage, 'Observation');
assert.ok(E.changes(p, '2026-01-02', []).some(c => c.t === 'Vasopressor off'));
assert.equal(E.guessEras({ surgeries: [{ proc: 'Living donor liver transplant' }] }), 'lt');
assert.equal(E.guessEras({ surgeries: [{ proc: "Hartmann's procedure" }] }), 'colorectal');
// sheet / plan output
p = mk({ '2026-01-01': day({ mv: 1, ne: 0.3, rass: -4 }), '2026-01-02': day({ mv: 1, ne: 0.15, rass: -3 }) });
const pwd = { track: 'lib', problems: [{ id: 'a', name: 'Infection', organ: 'INFECTION', ind: ['NE'], startDk: '2026-01-01', status: 'active',
  cycles: [{ intv: 'Meropenem', startDk: '2026-01-01', cpHours: 24, cpDk: '2026-01-02', decision: null }] }] };
const txt = E.planText(p, [], S, pwd);
assert.match(txt, /^P \(SICU Pathway\)/);
assert.match(txt, /#1 Infection/);
assert.match(txt, /due now/);
assert.match(txt, /Response: NE 0\.3→0\.15 \(improving\)/);
assert.match(txt, /Liberation: MV — Acute[\s\S]*Blocked by: RASS -3/);
assert.match(txt, /#\d+ Disposition/);
assert.ok(!/^P /.test(E.planText(p, [], S, pwd, { bare: true })));
assert.match(E.planText(p, [], S, { track: 'pal' }), /palliative/);
assert.match(E.sheetMD(p, [], S, pwd, []), /\| MV \| Acute \|/);
// calendar-day arithmetic is time-zone safe (bug: UTC+8 moved checkpoints a day early)
assert.equal(E.addDays('2026-12-30', 2), '2027-01-01');
assert.equal(E.addDays('2026-12-31', 1), '2027-01-01');
assert.equal(E.addDays('', 1), null);
assert.equal(typeof E.store.load, 'function');
console.log('pathway engine: all checks passed');
