#!/usr/bin/env node
'use strict';
// Offline 7/14/30-day mark validation. Supply immutable snapshots captured prospectively.
const fs = require('node:fs');
const DAY = 86400000;
const HORIZONS = [7, 14, 30];

function observations(snapshots) {
 const panels = new Map();
 for (const doc of snapshots) {
  for (const [section, snapshot] of Object.entries(doc.sections || {})) {
   const version = snapshot.display?.customFilterVersion
    || snapshot.rows?.[0]?.opportunity?.researchRank?.version;
   const time = Date.parse(snapshot.asOf || snapshot.observedAt || doc.generatedAt);
   if (!version || !Number.isFinite(time) || !['BUILT', 'FRESH'].includes(snapshot.status)) continue;
   const rows = (snapshot.rows || []).filter(row =>
    row.opportunity?.researchRank?.version === version && row.pool &&
    typeof row.priceUsd === 'number' && Number.isFinite(row.priceUsd) && row.priceUsd > 0);
   const key = section + ':' + version;
   const series = panels.get(key) || new Map();
   if (!series.has(time)) series.set(time, rows);
   panels.set(key, series);
  }
 }
 return panels;
}

function measure(snapshots) {
 return Object.fromEntries([...observations(snapshots)].map(([panel, series]) => {
  const editions = [...series].sort(([a], [b]) => a - b);
  const first = new Map();
  const identity = row => [row.chainId, row.address, row.pool].join(':').toLowerCase();
  for (const [time, rows] of editions) {
   for (const row of rows) {
    const key = identity(row);
    if (!first.has(key)) first.set(key, { time, row });
   }
  }
  const results = [];
  for (const [key, { time, row }] of first) {
   for (const days of HORIZONS) {
    const target = time + days * DAY;
    const mature = editions.at(-1)[0] >= target;
    // Require the whole scheduled observation, including when the ranked pair disappeared.
    const end = editions.find(([stamp]) => stamp >= target && stamp < target + DAY);
    const match = end?.[1].find(candidate => identity(candidate) === key);
    results.push({ identity: key, firstSeen: new Date(time).toISOString(), days,
     observedAt: end ? new Date(end[0]).toISOString() : null,
     state: !mature ? 'UNMATURED' : !end ? 'WINDOW_MISSING' : !match ? 'POOL_MARK_MISSING' : 'OBSERVED',
     markReturnPct: match ? 100 * (match.priceUsd / row.priceUsd - 1) : null,
     liquidityUsd: typeof match?.liquidityUsd === 'number' ? match.liquidityUsd : null });
   }
  }
  return [panel, results];
 }));
}

module.exports = { measure };
if (require.main === module) {
 const paths = process.argv.slice(2);
 if (!paths.length) throw Error('Provide timestamped Radar snapshot JSON files.');
 console.log(JSON.stringify(measure(paths.map(file => JSON.parse(fs.readFileSync(file, 'utf8')))), null, 2));
}
