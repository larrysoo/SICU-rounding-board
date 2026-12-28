import { load, eq, done } from './harness.mjs';

// stand-ins for the board's preset dose maths (tested elsewhere): mg → µg, per-kg or per-minute
const vsCalcDose = (ps, rate, wt) => { const ug = ps.amt * (ps.amtu === 'mg' ? 1000 : 1) * rate / ps.vol / 60; return ps.out === 'μg/kg/min' ? ug / wt : ug; };
const mkVsPresetFor = (S) => (pt, id) => S.vsPresets.find((x) => x.id === id) || null;
const t = load(['NE_BIT_PER_BASE', 'VNERI_CUT', 'neIs', 'vneriCalc'], {});

console.log('VNERi formula (Goury 2026 worked examples, bitartrate scale)');
eq('DAP 50, HR 110, NE 0.4 bitartrate → 1.14 (low)', t.vneriCalc(50, 0.4, 110, 'bitartrate'), 1.14);
eq('DAP 56, HR 98, NE 0.13 bitartrate → 4.4 (high)', t.vneriCalc(56, 0.13, 98, 'bitartrate'), 4.4);
eq('same patient charted as base (0.2) gives the same value', t.vneriCalc(50, 0.2, 110, 'base'), 1.14);
eq('NE off → undefined', t.vneriCalc(50, 0, 110, 'base'), null);
eq('missing HR → undefined', t.vneriCalc(50, 0.2, null, 'base'), null);

console.log('NE dose at a snapshot time');
const S = { vsPresets: [
  { id: 'ne8', drug: 'Norepinephrine (Levophed)', amt: 8, amtu: 'mg', vol: 100, out: 'μg/kg/min' },
  { id: 'nemin', drug: 'Norepinephrine', amt: 4, amtu: 'mg', vol: 50, out: 'mcg/min' },
] };
const t2 = load(['NE_BIT_PER_BASE', 'neIs', 'vneriCalc', 'neDoseAt', 'vneriSeries', 'vneriNow'], { S, vsCalcDose, vsPresetFor: mkVsPresetFor(S) });
// 8 mg/100 mL = 80 µg/mL; 80 kg; 12 mL/h → 80*12/80/60 = 0.2 µg/kg/min ; 6 mL/h → 0.1
const pt = { weight_kg: 80, vsPresets: undefined, days: { '2026-12-03': {
  hemo: {
    vasoactives: [
      { drug: 'Norepinephrine (Levophed)', presetId: 'ne8', snapshots: [{ time: '06:00', rate: 12 }, { time: '12:00', rate: 6 }] },
      { drug: 'Vasopressin', snapshots: [{ time: '06:00', rate: 2 }] },
    ],
    snapshots: [
      { time: '08:00', values: { dbp: 48, hr: 110 } },
      { time: '14:00', values: { dbp: 55, hr: 95 } },
      { time: '15:00', values: { dbp: 56 } },
    ],
    monitor: { dbp: 56, hr: 95 },
  },
} } };
const dy = pt.days['2026-12-03'];
eq('NE at 08:00 uses the 06:00 rate', t2.neDoseAt(pt, dy, '08:00'), 0.2);
eq('NE at 14:00 uses the 12:00 rate', t2.neDoseAt(pt, dy, '14:00'), 0.1);
eq('before NE started → none', t2.neDoseAt(pt, dy, '05:00'), null);
eq('vasopressin ignored', t2.neDoseAt(pt, dy, null), 0.1);
eq('series pairs DAP/HR with NE at the same time (base ×2)', t2.vneriSeries(pt, '2026-12-03', 'base').map((x) => [x.time, x.v]), [['08:00', 1.09], ['14:00', 2.89]]);
eq('latest = last complete snapshot', t2.vneriNow(pt, '2026-12-03', 'base').v, 2.89);
const pt2 = { weight_kg: 80, days: { d: { hemo: { vasoactives: [{ drug: 'Norepinephrine', presetId: 'nemin', snapshots: [{ time: '06:00', rate: 12 }] }], snapshots: [] } } } };
// 4 mg/50 mL = 80 µg/mL; 12 mL/h → 16 µg/min → 0.2 µg/kg/min at 80 kg
eq('mcg/min preset converted to µg/kg/min', t2.neDoseAt(pt2, pt2.days.d, null), 0.2);
eq('legacy dose without snapshots', t2.neDoseAt(pt, { hemo: { vasoactives: [{ drug: 'Levophed', dose: 0.3 }] } }, null), 0.3);

done();
