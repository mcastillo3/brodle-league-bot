/**
 * Firestore layer.
 *
 * Collections:
 *   scores/{puzzle}_{userId}   one doc per player per puzzle (idempotent — reposts overwrite)
 *   weeks/{weekId}             written when a week is announced; stores standings + winner(s)
 */

const admin = require('firebase-admin');
const path = require('path');

// Load the service account credential from either:
//   1. FIREBASE_SERVICE_ACCOUNT env var — the full JSON as a string (for Railway
//      and other hosts where you paste secrets instead of committing files), or
//   2. serviceAccountKey.json in the project root (local development).
// The file is gitignored, so the env-var path is what production uses.
function loadCredential() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    try {
      return JSON.parse(raw);
    } catch (e) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT is set but is not valid JSON: ' + e.message);
    }
  }
  return require(path.join(__dirname, '..', 'serviceAccountKey.json'));
}

admin.initializeApp({ credential: admin.credential.cert(loadCredential()) });
const db = admin.firestore();

/** Save (or overwrite) one player's score for one puzzle. Returns 'new' | 'updated'. */
/**
 * Save a score for {puzzle}_{userId} — but ONLY if one doesn't already exist.
 * The first submission for a puzzle is final: once a player has a recorded
 * score, later posts (accidental reposts, or an attempt to overwrite a real
 * score with a fabricated better one) are rejected outright, not merged or
 * replaced. Returns 'new' if this was the first save, or 'duplicate' if a
 * score already existed (in which case NOTHING was written).
 */
async function saveScore({ userId, username, puzzle, score, failed, hardMode, weekId, monthId, yellows, greens, baseScore }) {
  const ref = db.collection('scores').doc(`${puzzle}_${userId}`);
  const existing = await ref.get();
  if (existing.exists) return 'duplicate'; // first score stands; do not touch it
  await ref.set({
    userId, username, puzzle, score, failed, hardMode, weekId, monthId,
    yellows, greens, baseScore,
    postedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return 'new';
}

async function scoresForWeek(weekId) {
  const snap = await db.collection('scores').where('weekId', '==', weekId).get();
  return snap.docs.map((d) => d.data());
}

async function scoresForMonth(monthId) {
  const snap = await db.collection('scores').where('monthId', '==', monthId).get();
  return snap.docs.map((d) => d.data());
}

async function allScores() {
  const snap = await db.collection('scores').get();
  return snap.docs.map((d) => d.data());
}

async function scoresForPlayer(userId) {
  const snap = await db.collection('scores').where('userId', '==', userId).get();
  return snap.docs.map((d) => d.data());
}

/** Persist a finished week's standings and winner(s), and increment the
 *  materialized win tallies. Guarded upstream by weekAlreadyAnnounced so the
 *  bump happens exactly once per week. */
async function recordWeekResult(weekId, standings, winnerIds) {
  await db.collection('weeks').doc(weekId).set({
    weekId,
    standings,   // [{userId, username, total, average, played, fails}]
    winnerIds,
    announcedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await bumpWinTallies(winnerIds, weekId);
}

async function weekAlreadyAnnounced(weekId) {
  const doc = await db.collection('weeks').doc(weekId).get();
  return doc.exists;
}

/** Spreadsheet-era win tallies written by the backfill script (may not exist). */
async function legacyWins() {
  const doc = await db.collection('meta').doc('legacyWins').get();
  return doc.exists ? doc.data() : { alltime: {}, currentSeason: {} };
}

// ---------------------------------------------------------------------------
// Win tallies — MATERIALIZED.
//
// Instead of scanning the whole `weeks` collection on every read (which grows
// unbounded and costs one document read per week, per call), we keep a single
// rolling document `meta/winTallies`:
//   { alltime: {userId: n}, season: {userId: n}, seasonYear: 2026 }
// - alltime seeds from legacyWins().alltime and increments each announced week.
// - season seeds from legacyWins().currentSeason, increments each week, and
//   resets when the calendar year rolls over (tracked by seasonYear).
// Reads are now a single doc-get. Writes happen once per week at announcement.
//
// getWinTallies() is self-healing: if the doc doesn't exist yet (first run
// after this upgrade), it builds it once from the legacy tallies + existing
// weeks docs, writes it, and returns it. After that it's a pure single read.
// ---------------------------------------------------------------------------

const TALLY_REF = () => db.collection('meta').doc('winTallies');

/** Build the tally doc from scratch (legacy + all weeks). Used for first-time seed. */
async function rebuildWinTallies(seasonYear) {
  const [weeksSnap, legacy] = await Promise.all([db.collection('weeks').get(), legacyWins()]);
  const alltime = { ...(legacy.alltime || {}) };
  const season = { ...(legacy.currentSeason || {}) };
  const yearPrefix = `${seasonYear}-`;
  for (const doc of weeksSnap.docs) {
    const d = doc.data();
    for (const id of d.winnerIds || []) {
      alltime[id] = (alltime[id] || 0) + 1;
      // Count toward the season only if this week falls in the season year.
      if (typeof d.weekId === 'string' && d.weekId >= `${seasonYear}-01-01`) {
        season[id] = (season[id] || 0) + 1;
      }
    }
  }
  const data = { alltime, season, seasonYear };
  await TALLY_REF().set(data);
  return data;
}

/** Read the materialized tallies, self-seeding on first use and on year rollover. */
async function getWinTallies() {
  const currentYear = new Date().getFullYear();
  const doc = await TALLY_REF().get();
  if (!doc.exists) {
    return rebuildWinTallies(currentYear);
  }
  const data = doc.data();
  // Calendar year rolled over since last write: reset the season map. (The
  // season announcement also does this, but this guards reads that happen
  // before the Jan-1 cron fires.)
  if (data.seasonYear !== currentYear) {
    data.season = {};
    data.seasonYear = currentYear;
    await TALLY_REF().set({ season: {}, seasonYear: currentYear }, { merge: true });
  }
  return data;
}

/** Increment the tallies for a newly-decided week's winner(s). Idempotent-safe
 *  when called exactly once per week (guarded by weekAlreadyAnnounced upstream). */
async function bumpWinTallies(winnerIds, weekId) {
  const currentYear = new Date().getFullYear();
  const tallies = await getWinTallies(); // ensures doc exists + season fresh
  for (const id of winnerIds) {
    tallies.alltime[id] = (tallies.alltime[id] || 0) + 1;
    tallies.season[id] = (tallies.season[id] || 0) + 1;
  }
  tallies.seasonYear = currentYear;
  await TALLY_REF().set(tallies);
  return tallies;
}

/** All-time weekly-win counts per userId (single doc read). */
async function weeklyWinCounts() {
  return (await getWinTallies()).alltime;
}

/** Current-season weekly-win counts per userId (single doc read).
 *  minWeekId is accepted for signature compatibility but no longer needed —
 *  the season map is maintained incrementally. */
async function weeklyWinCountsSince(_minWeekId) {
  return (await getWinTallies()).season;
}

/** Current champion theme (colors + emoji + championId). Null if never set. */
async function getTheme() {
  const doc = await db.collection('meta').doc('theme').get();
  return doc.exists ? doc.data() : null;
}

async function setTheme(theme) {
  await db.collection('meta').doc('theme').set(theme, { merge: true });
}

/** userId of the most recently announced week's winner (the reigning champion). */
/** Canonical ids of the most recent week's winner(s). Co-champions all count. */
async function currentChampionIds() {
  const snap = await db.collection('weeks').orderBy('weekId', 'desc').limit(1).get();
  if (snap.empty) return [];
  return snap.docs[0].data().winnerIds || [];
}

/** Season titles (seasons won per player). Null if never written. */
async function getSeasonTitles() {
  const doc = await db.collection('meta').doc('seasonTitles').get();
  return doc.exists ? doc.data().titles || {} : null;
}

async function setSeasonTitles(titles) {
  await db.collection('meta').doc('seasonTitles').set({ titles });
}

/** After a season rollover, zero the legacy current-season tally. */
async function clearLegacyCurrentSeason() {
  await db.collection('meta').doc('legacyWins').set({ currentSeason: {} }, { merge: true });
}

/** Read the season tally for a SPECIFIC year directly from meta/winTallies,
 *  WITHOUT triggering the read-time auto-reset. Used by the Jan-1 rollover to
 *  grab the ended season's final counts before the new season zeroes them.
 *  Falls back to rebuilding from weeks if the doc is missing. */
async function seasonTallyForYear(year) {
  const doc = await TALLY_REF().get();
  if (doc.exists && doc.data().seasonYear === year) {
    return { ...(doc.data().season || {}) };
  }
  // Doc missing or already advanced past `year`: reconstruct from source.
  const [weeksSnap, legacy] = await Promise.all([db.collection('weeks').get(), legacyWins()]);
  const season = { ...(legacy.currentSeason || {}) };
  for (const wdoc of weeksSnap.docs) {
    const d = wdoc.data();
    if (typeof d.weekId === 'string' && d.weekId >= `${year}-01-01` && d.weekId < `${year + 1}-01-01`) {
      for (const id of d.winnerIds || []) season[id] = (season[id] || 0) + 1;
    }
  }
  return season;
}

/** Explicitly reset the materialized season map to a new (empty) season year. */
async function resetSeasonTally(newYear) {
  await TALLY_REF().set({ season: {}, seasonYear: newYear }, { merge: true });
}

/** Record a season result (idempotent by year). Returns false if already recorded. */
async function recordSeasonResult(year, winnerIds, counts) {
  const ref = db.collection('seasons').doc(String(year));
  if ((await ref.get()).exists) return false;
  await ref.set({ year, winnerIds, counts, announcedAt: admin.firestore.FieldValue.serverTimestamp() });
  return true;
}

/** Look up a word of the day. Accepts a word string or a puzzle number. */
async function findWord(query) {
  if (/^\d+$/.test(query)) {
    const doc = await db.collection('words').doc(query).get();
    return doc.exists ? doc.data() : null;
  }
  const snap = await db.collection('words')
    .where('word', '==', query.toUpperCase()).limit(1).get();
  return snap.empty ? null : snap.docs[0].data();
}

/** All scores for one puzzle number. */
async function scoresForPuzzle(puzzle) {
  const snap = await db.collection('scores').where('puzzle', '==', puzzle).get();
  return snap.docs.map((d) => d.data());
}

/** Cheap count of a player's games (Firestore count aggregation — no doc reads). */
async function countGames(userId) {
  const agg = await db.collection('scores').where('userId', '==', userId).count().get();
  return agg.data().count;
}

/** Count of a player's aces (score of 1). */
async function countAces(userId) {
  const agg = await db.collection('scores')
    .where('userId', '==', userId).where('score', '==', 1).count().get();
  return agg.data().count;
}

/** Store a word of the day (idempotent by puzzle number). */
async function saveWord(puzzle, word, date) {
  await db.collection('words').doc(String(puzzle)).set({ puzzle, word, date });
}

/** Highest puzzle number that has a stored word (or null if none). */
async function latestWordPuzzle() {
  const snap = await db.collection('words').orderBy('puzzle', 'desc').limit(1).get();
  return snap.empty ? null : snap.docs[0].data().puzzle;
}

/** Live identity links set via /link: { discordId: {canonicalId, label} }. */
async function getLinks() {
  const doc = await db.collection('meta').doc('identityLinks').get();
  return doc.exists ? (doc.data().links || {}) : {};
}

/** Add or update one Discord id -> {canonicalId, label} mapping. */
async function setLink(discordId, canonicalId, label) {
  await db.collection('meta').doc('identityLinks')
    .set({ links: { [discordId]: { canonicalId, label } } }, { merge: true });
}

/** Remove a link (returns to seed/derived behavior for that id). */
async function removeLink(discordId) {
  const admin2 = require('firebase-admin');
  await db.collection('meta').doc('identityLinks')
    .set({ links: { [discordId]: admin2.firestore.FieldValue.delete() } }, { merge: true });
}

/** Move all scores under `fromId` to `toId`, keeping the lower score on clashes.
 *  Returns {moved, kept}. Used by /link set to absorb pre-link stray scores. */
async function rekeyScores(fromId, toId) {
  if (fromId === toId) return { moved: 0, kept: 0 };
  const [fromSnap, toSnap] = await Promise.all([
    db.collection('scores').where('userId', '==', fromId).get(),
    db.collection('scores').where('userId', '==', toId).get(),
  ]);
  const toByPuzzle = {};
  toSnap.forEach((d) => { toByPuzzle[d.data().puzzle] = d.data(); });

  const ops = [];
  let moved = 0, kept = 0;
  for (const doc of fromSnap.docs) {
    const s = doc.data();
    const existing = toByPuzzle[s.puzzle];
    const targetRef = db.collection('scores').doc(`${s.puzzle}_${toId}`);
    if (!existing || s.score < existing.score) {
      ops.push({ type: 'set', ref: targetRef, data: { ...s, userId: toId } });
      moved++;
    } else {
      kept++;
    }
    ops.push({ type: 'delete', ref: doc.ref });
  }
  for (let i = 0; i < ops.length; i += 450) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + 450)) {
      if (op.type === 'set') batch.set(op.ref, op.data);
      else batch.delete(op.ref);
    }
    await batch.commit();
  }
  return { moved, kept };
}

module.exports = {
  saveScore, scoresForWeek, scoresForMonth, allScores,
  scoresForPlayer, recordWeekResult, weekAlreadyAnnounced, weeklyWinCounts,
  weeklyWinCountsSince, getTheme, setTheme, currentChampionIds,
  getSeasonTitles, setSeasonTitles, clearLegacyCurrentSeason, recordSeasonResult,
  findWord, scoresForPuzzle, countGames, countAces, saveWord, latestWordPuzzle,
  getLinks, setLink, removeLink, rekeyScores,
  getWinTallies, rebuildWinTallies, seasonTallyForYear, resetSeasonTally,
};
