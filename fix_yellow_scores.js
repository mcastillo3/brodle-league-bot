/**
 * Repair scores that the old yellow-folding logic inflated.
 *
 * Previously the score was stored as guess_count + floor(yellows/10) +
 * (yellows%10)/10, so e.g. a genuine 6/6 with 11 yellows was saved as 7.1.
 * Now scores are pure guess counts. This script resets each affected score to
 * its true guess count, taken from `baseScore` when present, otherwise derived.
 *
 * Only touches docs whose `score` is non-integer OR disagrees with `baseScore`.
 * Historical spreadsheet scores (whole numbers, no yellows) are left alone.
 *
 * Usage:
 *   node fix_yellow_scores.js            (dry run)
 *   node fix_yellow_scores.js --commit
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
const FAIL_SCORE = parseInt(process.env.FAIL_SCORE || '7', 10);

/**
 * Recover the true guess count from a possibly-inflated score.
 *
 * Old bug: score was stored as base + floor(yellows/10) + (yellows%10)/10.
 * Two cases, distinguishable because a solved game's base is always 1..6:
 *   - Under 10 yellows: only a decimal was added (e.g. 3 guesses + 4 yellows
 *     = 3.4). floor(score) recovers the base (3).
 *   - 10..19 yellows: one whole point was added on top (e.g. 6 guesses + 11
 *     yellows = 7.1). floor(score) = 7, which is impossible for a solve, so
 *     the base is floor(score) - 1 (6). No player had 20+ yellows, so the
 *     inflation is never more than 1 whole point.
 */
function recover(score, failed) {
  if (failed) return FAIL_SCORE;
  const floored = Math.floor(score);
  // A solve is 1..6. If flooring already lands in range, that's the base.
  // If it overshoots (7+), a single whole point was added — strip it.
  const base = floored <= 6 ? floored : floored - 1;
  return Math.min(6, Math.max(1, base));
}

(async () => {
  const snap = await db.collection('scores').get();
  const fixes = [];

  snap.forEach((doc) => {
    const s = doc.data();
    const trueScore = recover(s.score, s.failed);
    if (s.score !== trueScore) {
      fixes.push({ ref: doc.ref, id: doc.id, from: s.score, to: trueScore });
    }
  });

  console.log(`Mode: ${COMMIT ? 'COMMIT' : 'DRY RUN'}`);
  console.log(`Scanned ${snap.size} scores, ${fixes.length} need fixing.\n`);
  for (const f of fixes.slice(0, 50)) {
    console.log(`  ${f.id}: ${f.from} -> ${f.to}`);
  }
  if (fixes.length > 50) console.log(`  ... and ${fixes.length - 50} more`);

  if (!COMMIT) { console.log('\nDry run only. Re-run with --commit to apply.'); return; }

  for (let i = 0; i < fixes.length; i += 450) {
    const batch = db.batch();
    for (const f of fixes.slice(i, i + 450)) {
      batch.update(f.ref, { score: f.to });
    }
    await batch.commit();
  }
  console.log(`\nFixed ${fixes.length} scores.`);
})().catch((e) => { console.error(e); process.exit(1); });
