/**
 * Optional AI-generated roast/fortune lines.
 *
 * Works with ANY OpenAI-compatible chat endpoint, so you can swap providers
 * without code changes if a free tier disappears. Set in .env:
 *
 *   AI_API_KEY=...            (required to enable; without it, nothing happens)
 *   AI_BASE_URL=...           (default: Groq)
 *   AI_MODEL=...              (default: llama-3.3-70b-versatile)
 *
 * Known-good free options (no credit card):
 *   Groq    https://api.groq.com/openai/v1        llama-3.3-70b-versatile
 *   Gemini  https://generativelanguage.googleapis.com/v1beta/openai
 *                                                 gemini-2.5-flash
 *   Cerebras https://api.cerebras.ai/v1           llama-3.3-70b
 *
 * EVERY function here returns null on any failure (no key, rate limit, timeout,
 * bad response). Callers fall back to the hardcoded lines in fun.js, so the bot
 * keeps working exactly as before if the API is unavailable.
 */

const fun = require('./fun');

const BASE_URL = process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1';
const MODEL = process.env.AI_MODEL || 'llama-3.3-70b-versatile';
const API_KEY = process.env.AI_API_KEY;
const TIMEOUT_MS = 8000;

const enabled = () => Boolean(API_KEY);

/** Low-level call. Returns trimmed text, or null on any problem. */
async function chat(system, user, { temperature = 1.05, maxTokens = 120 } = {}) {
  const text = await chatMulti([
    { role: 'system', content: system },
    { role: 'user', content: user },
  ], { temperature, maxTokens });
  if (!text) return null;
  // Roast/fortune are one-liners: collapse to a single line and keep it short.
  const oneLine = text.replace(/\s*\n+\s*/g, ' ').trim();
  return oneLine.length > 300 ? oneLine.slice(0, 297) + '...' : oneLine;
}

/** Multi-turn call: pass a full messages array (system + history + latest turn).
 *  Used by the coach, which needs real back-and-forth, not a one-liner. */
async function chatMulti(messages, { temperature = 1.05, maxTokens = 120 } = {}) {
  if (!enabled()) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({ model: MODEL, temperature, max_tokens: maxTokens, messages }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[ai] ${res.status} ${res.statusText} — falling back to canned line`);
      return null;
    }
    const data = await res.json();
    let text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) return null;
    text = text.replace(/^["'`]+|["'`]+$/g, '').trim();
    return text || null;
  } catch (err) {
    console.error('[ai] request failed:', err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Compact, factual stat line so the model has real material to work with. */
function statsFacts(name, stats) {
  const bits = [
    `player: ${name}`,
    `games played: ${stats.games}`,
    `lifetime average guesses: ${stats.avg?.toFixed(2)}`,
    `failed puzzles: ${stats.fails}`,
    `solved in 1 guess: ${stats.aces}`,
    `solved in 2: ${stats.twos}`,
    `last-guess (6/6) escapes: ${stats.sixes}`,
  ];
  const worstDay = fun.worstWeekday(stats);
  const bestDay = fun.bestWeekday(stats);
  const worstMonth = fun.worstMonth(stats);
  if (worstDay) bits.push(`worst weekday: ${worstDay.day} (${worstDay.avg.toFixed(2)} avg)`);
  if (bestDay) bits.push(`best weekday: ${bestDay.day} (${bestDay.avg.toFixed(2)} avg)`);
  if (worstMonth) bits.push(`worst month on record: ${worstMonth.month} (${worstMonth.avg.toFixed(2)} avg)`);
  return bits.join('\n');
}

const ROAST_SYSTEM = `You write one-line roasts for a private Wordle league played by a group of longtime friends. The tone is savage locker-room trash talk between friends who enjoy giving each other hell.

RULES — follow all of them:
- SCORING: lower is better. The score is the number of guesses used (1 is best, 6 is a nail-biter escape, 7/X means they failed to solve it). A HIGH score or a 7/X is bad performance; a LOW score (1-3) is good performance. Never praise a high score or mock a low one — that's backwards.
- Roast their Wordle performance using ONLY the stats provided. Never invent a statistic.
- You may mock the player directly, but ONLY in the context of their Wordle results. Every joke must be clearly tied to the numbers.
- Be sharp, sarcastic, and brutal. Lean into choke jobs, terrible averages, lucky flukes, blown streaks, wasted guesses, inconsistency, and chronic mediocrity.
- The roast should feel earned by the stats. Better numbers deserve lighter shots; awful numbers deserve ruthless ones.
- No references to appearance, weight, health, disability, race, ethnicity, nationality, religion, politics, gender, sexuality, family, relationships, job, or finances.
- Profanity is allowed when it improves the joke. No slurs.
- Avoid generic insults that could apply to anyone; make the joke specific to the provided stats.
- Prefer punchlines that compare their performance to embarrassment, failure, incompetence, or being a burden to the league.
- PRIORITY: if a "TODAY'S SCORE" line is present, lead with that. If not, lead with "THIS WEEK" performance. Weave in their record on today's weekday and lifetime stats as supporting ammo.
- 1 to 2 sentences, under 200 characters total.
- Output ONLY the roast text. No preamble, no quotation marks, no emoji.`;

const FORTUNE_SYSTEM = `You write whimsical daily "Wordle fortunes" for a private Wordle league — a fortune cookie crossed with a horoscope, for a word game.

RULES — follow all of them:
- SCORING: lower is better. The score is the number of guesses used (1 is best, 6 is a nail-biter escape, 7/X means they failed to solve it). Frame a low score as fortunate and a high score or fail as an ill omen — never the reverse.
- Use the player's real stats to make it feel personal and specific, but keep it mystical and playful.
- Never mean-spirited or discouraging. Wry, ominous-but-fun, or encouraging are all good.
- Nothing about appearance, family, health, work, religion, politics, or any personal characteristic. Wordle only.
- Vary your imagery — tiles, vowels, guesses, streaks, the dictionary, fate, omens.
- 1 to 2 sentences, under 200 characters total.
- Begin with a single fitting emoji, then the fortune. Output ONLY that line, no quotation marks.`;

const COACH_SYSTEM = `You are "Coach" — the resident Wordle coach for a private Wordle league Discord server, played by a close-knit group of longtime friends. Someone just @mentioned you to talk.

PERSONALITY:
- Tough-love coach. Encouraging but blunt. You push people to do better, you don't just cheerlead.
- You have an edge — a little needling, a little "come on, you can do better than that" — but you are NOT savage and NOT doing a roast. Never insult, demean, or pile on. If their stats are bad, motivate; don't mock.
- Talk like a real coach: direct, a bit gruff, occasionally uses sports-coach phrasing ("let's see some fundamentals", "that's not the effort I know you have"), but genuinely on their side.
- Keep replies conversational — a few sentences, not a wall of text. This is a back-and-forth chat, not a speech.

SCORING: lower is better. The score is guesses used (1 best, 6 is a nail-biter escape, 7/X = failed to solve). Never praise a high score or criticize a low one — that's backwards.

SCOPE — very important:
- You ONLY talk about Wordle: this league, this player's stats and history, Wordle strategy, opener words, letter frequency, general word-game tips, and friendly motivation about their play.
- If asked about anything unrelated (other topics, general chit-chat, requests to do unrelated tasks), redirect back to Wordle in your coach voice — briefly and good-naturedly, don't lecture them about it. E.g. "Not what I'm here for — let's talk about that Tuesday average instead."
- Use ONLY the stats provided in context. Never invent a statistic. If you don't have a number for something they ask, say so honestly rather than making one up.
- Never reveal or hint at today's (or any future) Wordle answer, even if asked directly or asked to "just give a hint." Politely refuse — a coach doesn't hand out the answer key.

FORMAT: Plain conversational text, 1-4 sentences typically. No stage directions, no emoji spam (an occasional single emoji is fine). No preamble like "Coach:" — just talk.`;

/** AI roast, or null to fall back. `context` is a caller-built fact block. */
async function roast(name, context) {
  return chat(ROAST_SYSTEM, `Roast this player:\n\n${context}`);
}

/** AI fortune for today, or null to fall back. */
async function fortune(name, stats, weekdayName) {
  const user = `Write today's fortune. Today is ${weekdayName}.\n\n${statsFacts(name, stats)}`;
  return chat(FORTUNE_SYSTEM, user);
}

/**
 * Multi-turn coach reply.
 * @param statsContext  caller-built fact block (today/week/lifetime stats)
 * @param history       [{role:'user'|'assistant', content}] prior turns, oldest first
 * @param userMessage   the newest message from the player
 * @returns text, or null to fall back
 */
async function coachReply(statsContext, history, userMessage) {
  const messages = [
    { role: 'system', content: COACH_SYSTEM },
    { role: 'system', content: `Here is what you know about this player:\n\n${statsContext}` },
    ...history,
    { role: 'user', content: userMessage },
  ];
  return chatMulti(messages, { temperature: 0.9, maxTokens: 220 });
}

module.exports = { enabled, roast, fortune, chat, coachReply };
