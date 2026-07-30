/**
 * One-time migration + verification for the materialized win tallies.
 *
 * Builds meta/winTallies from meta/legacyWins + the weeks collection, and prints
 * a before/after comparison so you can confirm the numbers match what /alltime
 * and /week currently show BEFORE you deploy the new code.
 *
 * Run this AFTER deploying is fine too — getWinTallies() self-seeds on first
 * read — but running it here lets you eyeball the result first.
 *
 * Usage:
 *   node migrate_win_tallies.js            (dry run — prints what it would write)
 *   node migrate_win_tallies.js --commit   (writes meta/winTallies)
 */

const admin = require('firebase-admin');
const path = require('path');

function loadCredential() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) return JSON.parse(raw);
  return require(path.join(__dirname, 'serviceAccountKey.json'));
}
admin.initializeApp({ credential: admin.credential.cert(loadCredential()) });
const db = admin.firestore();

const COMMIT = process.argv.includes('--commit');
const YEAR = new Date().getFullYear();

(async () => {
  const [weeksSnap, legacyDoc] = await Promise.all([
    db.collection('weeks').get(),
    db.collection('meta').doc('legacyWins').get(),
  ]);
  const legacy = legacyDoc.exists ? legacyDoc.data() : { alltime: {}, currentSeason: {} };

  const alltime = { ...(legacy.alltime || {}) };
  const season = { ...(legacy.currentSeason || {}) };
  let botWeeks = 0, botWeeksThisSeason = 0;

  for (const doc of weeksSnap.docs) {
    const d = doc.data();
    botWeeks++;
    for (const id of d.winnerIds || []) {
      alltime[id] = (alltime[id] || 0) + 1;
      if (typeof d.weekId === 'string' && d.weekId >= `${YEAR}-01-01`) {
        season[id] = (season[id] || 0) + 1;
        botWeeksThisSeason++;
      }
    }
  }

  console.log(`Mode: ${COMMIT ? 'COMMIT' : 'DRY RUN'}`);
  console.log(`Season year: ${YEAR}`);
  console.log(`Bot-era week docs: ${botWeeks} (${botWeeksThisSeason} winner-credits this season)\n`);

  console.log('legacy.alltime (seed)      :', legacy.alltime || {});
  console.log('=> computed ALLTIME tally   :', alltime);
  console.log();
  console.log('legacy.currentSeason (seed):', legacy.currentSeason || {});
  console.log('=> computed SEASON tally    :', season);
  console.log();
  console.log('Sanity check: these ALLTIME numbers should match what /alltime shows now,');
  console.log('and SEASON should match the `seas` row in /week. If they do, commit.');

  if (!COMMIT) { console.log('\nDry run only. Re-run with --commit to write meta/winTallies.'); return; }

  await db.collection('meta').doc('winTallies').set({ alltime, season, seasonYear: YEAR });
  console.log('\nWrote meta/winTallies. The bot now reads tallies from this single doc.');
})().catch((e) => { console.error(e); process.exit(1); });
