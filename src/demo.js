// Deterministic demo data so the dashboard is explorable on first load and
// screenshots/tests are reproducible.

const REPS = ['Amira Khan', 'Ben Carter', 'Chloe Davies', 'Dev Patel'];
const SOURCES = ['Website', 'Referral', 'Walk-in', 'Instagram', 'Email'];
const CUSTOMERS = ['Northwind', 'Hartley & Co', 'Bluebell Cafe', 'Kestrel Ltd', 'Oakline', 'Marlow Garage',
  'Pinewood Dental', 'Riverside Gym', 'Sable Studio', 'Thistle Bakery', 'Union Motors', 'Vale Florist'];

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function demoRecords({ now = Date.now(), days = 120, perDay = 4, seed = 42 } = {}) {
  const rnd = mulberry32(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const out = [];
  for (let d = days; d >= 0; d--) {
    const n = Math.max(0, Math.round(perDay + (rnd() - 0.5) * 4));
    for (let i = 0; i < n; i++) {
      const created = now - d * 86400000 - Math.floor(rnd() * 86400000);
      if (created > now) continue;
      const rep = pick(REPS);
      const repSkill = 0.25 + REPS.indexOf(rep) * 0.07;
      const ageDays = (now - created) / 86400000;
      const roll = rnd();
      let status = 'open';
      // Young leads are more often still open — realistic cohort immaturity.
      if (ageDays > 3 || roll < 0.3) status = roll < repSkill + 0.1 ? 'won' : roll < 0.8 ? 'lost' : 'open';
      if (ageDays > 30 && status === 'open') status = 'lost';
      const lag = Math.floor(rnd() * Math.min(ageDays, 14) * 86400000);
      const closed = status === 'open' ? null : Math.min(created + lag, now);
      const value = (Math.round(40 + rnd() * 460) * 100) + (rnd() < 0.3 ? 50 : 0);
      out.push({
        id: `demo-${out.length + 1}`,
        customer: pick(CUSTOMERS),
        rep,
        source: pick(SOURCES),
        status,
        value,
        createdAt: new Date(created).toISOString(),
        closedAt: closed === null ? null : new Date(closed).toISOString(),
        updatedAt: new Date(closed ?? created).toISOString(),
      });
    }
  }
  return out;
}
