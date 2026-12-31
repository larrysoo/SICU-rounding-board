// VIS: every agent per kg, in the Rounding Board and in the Pathway engine (synthetic data)
import fs from 'node:fs'; import vm from 'node:vm';
import { load, eq, done } from './harness.mjs';

const PRE = [
  { id: 'vp', drug: 'Vasopressin', amt: 20, amtu: 'U', vol: 100, out: 'U/min' },
  { id: 'vpk', drug: 'Vasopressin', amt: 20, amtu: 'U', vol: 100, out: 'mU/kg/min' },
  { id: 'ne', drug: 'Norepinephrine (Levophed)', amt: 8, amtu: 'mg', vol: 100, out: 'μg/kg/min' },
  { id: 'pe', drug: 'Phenylephrine', amt: 10, amtu: 'mg', vol: 100, out: 'μg/min' },
];
const b = load(['vsToMg', 'vsToMcg', 'vsCalcDose', 'vsLatestSnap', 'vsPresetFor', 'vsFmtDose', 'vsLatestDose', 'visDose', 'VIS', 'visTxt', 'vG'], { S: { vsPresets: PRE } });
// these two have ';' inside, so they are taken as whole lines instead of through grab()
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
for (const n of ['VC', 'VS_UNITS']) vm.runInContext(html.match(new RegExp('^const (' + n + '=.*;)$', 'm'))[1].replace(/^/, 'var '), b);
const ctx = {}; vm.createContext(ctx); vm.runInContext(fs.readFileSync(new URL('../pathway/engine.js', import.meta.url), 'utf8'), ctx);

const rate = (drug, presetId, r) => ({ drug, presetId, active: true, snapshots: [{ time: '08:00', rate: r }] });
const dose = (drug, d, unit) => ({ drug, dose: d, unit, active: true });
const both = (label, w, vas, want) => {
  const p = { weight_kg: w, days: { '2026-01-01': { hemo: { vasoactives: vas } } } };
  eq('Board   · ' + label, b.VIS(p.days['2026-01-01'], p).t, want);
  eq('Pathway · ' + label, ctx.PW.vasoOn(p, '2026-01-01', PRE).vis, want);
};
const VP = 'Vasopressin', NE = 'Norepinephrine (Levophed)';
both('vasopressin 0.03 U/min, 70 kg', 70, [dose(VP, 0.03, 'U/min')], 4.3);
both('vasopressin 0.03 U/min, 50 kg', 50, [dose(VP, 0.03, 'U/min')], 6);
both('vasopressin pump 9 mL/h (0.03 U/min)', 70, [rate(VP, 'vp', 9)], 4.3);
both('vasopressin preset in mU/kg/min, same pump rate', 70, [rate(VP, 'vpk', 9)], 4.3);
both('vasopressin with no unit charted', 70, [dose(VP, 0.03)], 4.3);
both('NE 0.1 + vasopressin 0.03', 70, [dose(NE, 0.1, 'μg/kg/min'), dose(VP, 0.03, 'U/min')], 14.3);
both('NE only is unchanged', 70, [dose(NE, 0.28, 'μg/kg/min')], 28);
both('NE pump rate is unchanged', 70, [rate(NE, 'ne', 5.25)], 10);
both('dobutamine 5 + milrinone 0.5 unchanged', 70, [dose('Dobutamine', 5, 'μg/kg/min'), dose('Milrinone (Primacor)', 0.5, 'μg/kg/min')], 10);
both('phenylephrine 70 μg/min, 70 kg', 70, [rate('Phenylephrine', 'pe', 42)], 100);
both('no weight: vasopressin → not calculable', null, [dose(NE, 0.1, 'μg/kg/min'), dose(VP, 0.03, 'U/min')], null);
both('no weight: NE on a pump rate → not calculable', null, [rate(NE, 'ne', 5)], null);
both('no weight: NE charted per kg still scores', null, [dose(NE, 0.1, 'μg/kg/min')], 10);
both('vasopressin stopped, no weight', null, [{ ...dose(VP, 0.03, 'U/min'), active: false }], 0);
both('nothing running', 70, [], 0);
eq('null is shown as a dash', b.visTxt(null), '—');
eq('null is not graded Low', b.vG(null).l, 'Not calculable');
const wk = { days: { '2026-01-01': { hemo: { vasoactives: [dose(VP, 0.04, 'U/min')] } }, '2026-01-02': { hemo: { vasoactives: [dose(VP, 0.02, 'U/min')] } } } };
eq('Pathway: vasopressor still ON without a weight', ctx.PW.vasoOn(wk, '2026-01-02', PRE).on, true);
eq('Pathway: VIS indicator has no value without a weight', ctx.PW.IND.VIS.f(wk, '2026-01-02', PRE), null);
done();
