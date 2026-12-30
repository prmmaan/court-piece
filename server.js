/**
 * Court Piece (Rang) — private 4-friend card tables.
 * Prototype server: Express + Socket.IO. All game state lives in memory.
 *
 * Rules implemented (per Court_Piece_App_Build_Spec_v1.md):
 *  - 4 players, partners opposite (seats 0&2 vs 1&3), 52-card deck, 13 cards each.
 *  - Player clockwise from the dealer chooses the trump colour (rang).
 *  - 13 tricks, must follow suit. Team with 7+ tricks wins the hand (1 point).
 *  - Kot (all 13 tricks) = 2 points when the kot rule is on.
 *  - Match target selectable at creation: first to 5 / 7 / 10 points (default 7).
 *  - House rules: kot on/off, redeal on/off, dealer rotation rotate/winner/loser.
 *  - Server-side shuffle. Full hand history (every trick) shown after each hand.
 *  - v78 disconnect buyback: 60s free BOT cover (v77 temp-bot plays
 *    their turns, seat flagged tempBot, name kept). Rejoin inside 60s
 *    is free; after 60s the seat is PENDING_BUYBACK (reserved, BOT
 *    keeps playing till match end) and rejoin costs 1 Season Token
 *    (strictly tokens, no coins). -40 rank pts ONLY if they never
 *    return before the match ends, applied at match end, not at 60s.
 *    Token balance is server-session state (v83, below): server
 *    deducts only on its own record; client claims are ignored and
 *    the server never grants a free buyback.
 *  - v83 server-side Season Token + rename validation. HONEST LIMIT:
 *    no accounts/database/payment yet, token balance starts 0 and
 *    there is no way to earn/buy tokens. The server issues a random
 *    session token (client stores it in localStorage) and keeps
 *    {hasUsedFreeRename, seasonTokens} for that session IN MEMORY
 *    ONLY. Client-claimed balances / free-rename reuse are rejected;
 *    rename + buyback deductions happen server-side only, client
 *    syncs from server acks. A server restart, cleared storage, or
 *    a new device = a new session (free rename available again,
 *    tokens back to 0). Permanent economy needs real accounts + DB.
 *  - v56 auto-rejoin: saved code + same name/device reclaims the seat
 *    automatically within the disconnect grace; past it the buyback
 *    modal shows. No manual Rejoin button.
 *  - Public matchmaking: findMatch joins a real public lobby (same game,
 *    most-filled first) or creates a public table for others to find.
 *    No fake players: public tables wait for real humans (host may still
 *    fill bots explicitly). Spectators (spectateTable by code, or from the
 *    public list) watch live with NO hidden hands — yourHand is empty,
 *    only public cards/scores/chat; they cannot play, bid, trump, or voice.
 *  - Bots exist ONLY for solo testing (host fills empty seats in the lobby).
 *    A table of 4 humans never contains bots.
 *  - Table chat (last 50 messages kept per table), free virtual gifts, and
 *    optional WebRTC voice chat (signaling relayed here; media is peer-to-peer).
 *  - Per-turn timer for humans (TURN_SECONDS env, default 30): on timeout the
 *    lowest legal card is auto-played. Trump caller gets the same grace
 *    (TRUMP_SECONDS env, default 30): on timeout trump is auto-picked from
 *    their first 5 cards so the hand can never stall. Optional player
 *    avatars (emoji or a small uploaded photo sent as a data URL).
 */

const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
// v62 bot pacing: human-like 0.7-1.2s think time (random per move).
// BOT_DELAY_MS env still pins an exact delay (tests use tiny values).
const BOT_DELAY_PINNED = process.env.BOT_DELAY_MS != null
  ? Math.max(0, parseInt(process.env.BOT_DELAY_MS, 10) || 0) : null;
function botDelayMs() {
  return BOT_DELAY_PINNED != null ? BOT_DELAY_PINNED
    : 700 + Math.floor(Math.random() * 501); // 700..1200 inclusive
}
// Seep opening: 4 floor cards are dealt face-up before the bid. A bot
// bidder must pause on the bid AND on its first play so humans actually
// see those 4 floor cards before they are captured/built on (Dec 22 bug:
// bot bid+played in ~1.6s, floor looked like it was never dealt).
const SEEP_OPENING_DELAY_MS = Math.max(0, parseInt(process.env.SEEP_OPENING_DELAY_MS || '3200', 10) || 0);
const TRICK_DELAY_MS = parseInt(process.env.TRICK_DELAY_MS || '2100', 10); // let everyone see the trick
const TURN_SECONDS = Math.max(1, parseInt(process.env.TURN_SECONDS || '45', 10) || 45);
const TRUMP_SECONDS = Math.max(1, parseInt(process.env.TRUMP_SECONDS || '45', 10) || 45);
// Dealing pace: one player receives their cards, then this pause while
// everyone looks, then the next player — like a real table. Rounds are
// 5 → (trump call) → 4 → 4, dealt player by player clockwise from the
// trump caller. 2500 ms ≈ deliberate but not boring; tweak here or via env.
const DEAL_STEP_MS = Math.max(0, parseInt(process.env.DEAL_STEP_MS || '3000', 10) || 0);

const SUITS = ['S', 'H', 'D', 'C'];
const SUIT_NAMES = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };

// Free virtual gifts (no money, no coins — just for fun at the table).
const GIFT_CATALOG = [
  { id: 'rose', emoji: '🌹', label: 'Rose' },
  { id: 'coffee', emoji: '☕', label: 'Coffee' },
  { id: 'beer', emoji: '🍺', label: 'Beer' },
  { id: 'trophy', emoji: '🏆', label: 'Trophy' },
  { id: 'bouquet', emoji: '💐', label: 'Bouquet' },
  { id: 'cake', emoji: '🎂', label: 'Cake' },
  // v58 season gifts (unlocked on device via season track; cosmetic)
  { id: 'diya', emoji: '🪔', label: 'Diya' },
  { id: 'peacock', emoji: '🦚', label: 'Peacock' },
  { id: 'diamond', emoji: '💎', label: 'Diamond' },
  { id: 'crown', emoji: '👑', label: 'Crown' },
];
const CHAT_MAX = 50; // messages kept per table
const CHAT_TEXT_MAX = 200;
// Quick reactions (emoji wheel) — validated server-side like gifts.
const REACT_EMOJIS = ['👍', '😂', '👏', '😮', '🔥', '🙏', '😢', '🎉', '😱', '👑', '🦁', '🦚', '🪔', '💎']; // v48 spectator bar + v58 season emoji

function buildDeck() {
  const deck = [];
  for (const s of SUITS) for (let r = 2; r <= 14; r++) deck.push({ suit: s, rank: r });
  return deck;
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function sortHand(hand) {
  const order = { S: 0, H: 1, C: 2, D: 3 };
  return hand.sort((a, b) => order[a.suit] - order[b.suit] || b.rank - a.rank);
}

function teamOf(seat) { return seat % 2; } // seats 0,2 -> team 0 ; seats 1,3 -> team 1

function cleanName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').slice(0, 20);
}

function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (tables.has(code));
  return code;
}

function cleanAvatar(a) {
  if (typeof a !== 'string' || !a) return null;
  if (a.startsWith('data:image/')) return a.length <= 40960 ? a : null; // uploaded photo (<= ~40KB)
  const t = a.trim();
  return (t && [...t].length <= 8) ? t : null; // emoji avatar
}

// v21 Shop look: each player's own deck / character / effect styles,
// broadcast in room state so everyone sees that player's style.
const LOOK_IDS = {
  deck: ['royal-gold','midnight','classic','emerald-raj','ruby-darbar','peacock','diamond-ice','master-black'],
  character: ['','villager','farmer','trucker','shopkeeper','teacher','business','royal','queen'],
  thulla: ['classic','fire','storm','royal'],
  seep: ['classic','garden','gold','rainbow'],
  ace: ['classic','fire','stars','diamond'],
  rang: ['classic','gold','royal','diamond'],
  felt: ['emerald','felt','royal-blue','maroon','midnight','golden','black'],
  back: ['classic','royal-gold','midnight','emerald-raj','ruby-darbar','peacock','diamond-ice','master-black'],
};
function cleanLook(look) {
  const out = {};
  for (const k of Object.keys(LOOK_IDS)) {
    const v = look && typeof look[k] === 'string' ? look[k] : '';
    out[k] = LOOK_IDS[k].includes(v) ? v : LOOK_IDS[k][0];
  }
  // v53 mastery crest: device-earned mode tier, strict whitelist.
  const crest = look && typeof look.crest === 'string' ? look.crest : '';
  out.crest = /^(court|bhabhi|seep|teenpatti|teen325):(bronze|silver|gold|platinum|mythic)$/.test(crest) ? crest : '';
  return out;
}
// v22 Regions: player picks one (or browser location, region-level
// only — exact coords never reach this server). Badge shown at seat.
const REGIONS = ['punjab','rajasthan','haryana','delhi','up','gujarat',
  'maharashtra','bengal','kerala','punjab-pk','sindh','bangladesh','nepal',
  'ontario','bc','alberta','uk','usa','uae','australia','other'];
function cleanRegion(r) {
  return (typeof r === 'string' && REGIONS.includes(r)) ? r : '';
}

// v22 Leaderboard: REAL submitted entries only, no fake players.
// File-backed (leaderboard.json next to server.js) so boards survive a
// restart where the disk persists; NOTE Render free disk is ephemeral —
// a redeploy/restart there can wipe the file, entries then rebuild as
// players re-submit (client auto-updates after matches / panel open).
const LEADERBOARD_FILE = process.env.LEADERBOARD_FILE ||
  path.join(__dirname, 'leaderboard.json');
const LEAGUE_TIERS = [ // must match client RANK_TIERS
  { name:'Bronze', at:0 }, { name:'Silver', at:100 }, { name:'Gold', at:250 },
  { name:'Platinum', at:450 }, { name:'Diamond', at:700 }, { name:'Master', at:1000 },
];
function leagueOf(points) {
  let i = 0;
  LEAGUE_TIERS.forEach((t, j) => { if (points >= t.at) i = j; });
  return { name: LEAGUE_TIERS[i].name, min: LEAGUE_TIERS[i].at,
           max: LEAGUE_TIERS[i + 1] ? LEAGUE_TIERS[i + 1].at - 1 : Infinity };
}
let leaderboard = new Map(); // id -> {id,name,region,points,wins,losses,updatedAt}
try {
  const raw = JSON.parse(fs.readFileSync(LEADERBOARD_FILE, 'utf8'));
  if (Array.isArray(raw)) raw.forEach((e) => {
    if (e && typeof e.id === 'string' && e.id) leaderboard.set(e.id, e);
  });
} catch (e) { /* first run / unwritable: start empty, memory still works */ }
function saveLeaderboard() {
  try {
    const rows = [...leaderboard.values()]
      .sort((a, b) => b.points - a.points).slice(0, 2000);
    leaderboard = new Map(rows.map((e) => [e.id, e]));
    const tmp = LEADERBOARD_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rows));
    fs.renameSync(tmp, LEADERBOARD_FILE);
    return true;
  } catch (e) { return false; } // ephemeral/read-only disk: keep in memory
}
function cleanScoreNum(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(100000, Math.max(0, n)) : 0;
}
function boardRows(filter, myId, limit) {
  return [...leaderboard.values()].filter(filter)
    .sort((a, b) => (b.points - a.points) || (b.wins - a.wins) ||
      (a.updatedAt - b.updatedAt))
    .slice(0, limit || 50)
    .map((e) => ({ name: e.name, region: e.region, points: e.points,
      wins: e.wins, league: leagueOf(e.points).name, you: e.id === myId }));
}
function regionTotals() {
  const by = {};
  leaderboard.forEach((e) => {
    if (!e.region) return;
    by[e.region] = by[e.region] || { region: e.region, total: 0, players: 0 };
    by[e.region].total += e.points; by[e.region].players++;
  });
  return Object.values(by).sort((a, b) => b.total - a.total);
}


// ===== v46 Clubs / Mandli V1 =====
// Real members only, no fake clubs/members. File-backed like the
// leaderboard; Render free disk is ephemeral so a redeploy/restart
// can wipe clubs.json (UI says so honestly). One club per player,
// cap 30. Identity = device player id (same as leaderboard); the
// club tag at a table is resolved SERVER-side from membership,
// never trusted from the client. Weekly points: +25 per ranked win
// (tables with 2+ humans; solo bot practice does not farm club pts),
// awarded once per match/hand by the server at hand/match end.
const CLUBS_FILE = process.env.CLUBS_FILE || path.join(__dirname, 'clubs.json');
const CLUB_CAP = 30;
let clubs = new Map(); // id -> club
try {
  const raw = JSON.parse(fs.readFileSync(CLUBS_FILE, 'utf8'));
  if (Array.isArray(raw)) raw.forEach((c) => {
    if (c && typeof c.id === 'string' && Array.isArray(c.members)) clubs.set(c.id, c);
  });
} catch (e) { /* first run: start empty */ }
function saveClubs() {
  try {
    const rows = [...clubs.values()].slice(0, 500);
    const tmp = CLUBS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rows));
    fs.renameSync(tmp, CLUBS_FILE);
    return true;
  } catch (e) { return false; }
}
function weekKeyOf(ts) {
  const d = new Date(ts || Date.now());
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  const thu = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const jan4 = new Date(Date.UTC(thu.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round(((thu - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return thu.getUTCFullYear() + '-W' + String(wk).padStart(2, '0');
}
function cleanPlayerId(v) {
  const id = String(v || '').trim();
  return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : '';
}
function clubOfPlayer(playerId) {
  if (!playerId) return null;
  for (const c of clubs.values())
    if (c.members.some((m) => m.id === playerId)) return c;
  return null;
}
function touchWeek(member) {
  const wk = weekKeyOf();
  if (member.weekKey !== wk) {
    member.weekKey = wk; member.weeklyPoints = 0; member.weeklyWins = 0;
  }
}
function clubWeeklyTotal(club) {
  return club.members.reduce((a, m) => { touchWeek(m); return a + (m.weeklyPoints || 0); }, 0);
}
const onlinePlayers = new Map(); // playerId -> Set<socketId>
function markOnline(socket, playerId) {
  const id = cleanPlayerId(playerId);
  if (!id) return '';
  if (socket.data.playerId && socket.data.playerId !== id) markOffline(socket);
  socket.data.playerId = id;
  if (!onlinePlayers.has(id)) onlinePlayers.set(id, new Set());
  onlinePlayers.get(id).add(socket.id);
  return id;
}
function markOffline(socket) {
  const id = socket.data && socket.data.playerId;
  if (id && onlinePlayers.has(id)) {
    onlinePlayers.get(id).delete(socket.id);
    if (!onlinePlayers.get(id).size) onlinePlayers.delete(id);
  }
}
function isOnline(playerId) {
  const set = onlinePlayers.get(playerId);
  return !!(set && set.size);
}
// ===== v83 server-side Season Token / rename economy =====
// In-memory session store keyed by a SERVER-ISSUED random token.
// The client only stores + presents the token; it can never set its
// own balance. seasonTokens always starts 0 (no earning/payment yet).
// Legacy migration is downgrade-only: a client saying its free rename
// is already used is believed (claiming that can only hurt the
// claimant); a client claiming tokens or an unused free rename is
// NOT believed. Restart / new device / cleared storage resets this —
// real accounts + a database are needed for a permanent economy.
const TEST_GRANT_TOKENS = process.env.CP_TEST_GRANT_TOKENS === '1';
const playerSessions = new Map(); // token -> {hasUsedFreeRename, seasonTokens, createdAt, lastSeen}
const SESSION_CAP = 10000;
function cleanSessionToken(v) {
  const t = String(v || '').trim();
  return /^[A-Za-z0-9_-]{24,80}$/.test(t) ? t : '';
}
// v93 Daily Quest token: server counts Rang calls it witnessed from
// this session's own socket (chooseTrump handler only — bot/timer
// trump picks never count) and grants +1 Season Token once/day
// itself. Client-claimed progress is never believed. Date is
// America/Toronto (player's day); session is in-memory (v83 limit:
// restart/new device resets, same as the token balance itself).
function questToday() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto',
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch (e) { return new Date().toISOString().slice(0, 10); }
}
function questOf(sess) {
  if (!sess.quest || sess.quest.date !== questToday())
    sess.quest = { date: questToday(), rangCalls: 0, rangClaimed: false };
  return { date: sess.quest.date, rangCalls: sess.quest.rangCalls,
    rangClaimed: !!sess.quest.rangClaimed };
}
function economyOf(sess) {
  return { hasUsedFreeRename: !!sess.hasUsedFreeRename,
    seasonTokens: Math.max(0, sess.seasonTokens | 0) };
}
function getSession(token) {
  token = cleanSessionToken(token);
  if (!token) return null;
  const sess = playerSessions.get(token);
  if (!sess) return null;
  sess.lastSeen = Date.now();
  playerSessions.delete(token); // LRU touch
  playerSessions.set(token, sess);
  return { token, sess };
}
function issueSession(legacyFreeRenameUsed) {
  while (playerSessions.size >= SESSION_CAP)
    playerSessions.delete(playerSessions.keys().next().value);
  const token = crypto.randomBytes(24).toString('base64url');
  const sess = { hasUsedFreeRename: !!legacyFreeRenameUsed,
    seasonTokens: 0, createdAt: Date.now(), lastSeen: Date.now(),
    quest: { date: questToday(), rangCalls: 0, rangClaimed: false } }; // v93
  playerSessions.set(token, sess);
  return { token, sess };
}
// Charge a rename against server state. Returns error string or null.
// Call ONLY after every other validation has passed (no refunds).
function chargeRename(sess, spend) {
  if (spend === 'free') {
    if (sess.hasUsedFreeRename)
      return 'Free rename already used. Future changes require 1 Season Token.';
    sess.hasUsedFreeRename = true;
    return null;
  }
  if (spend === 'token') {
    if (sess.seasonTokens < 1)
      return 'Not enough Season Tokens (0) — token payments are not live yet.';
    sess.seasonTokens -= 1;
    return null;
  }
  return 'Choose how to pay for the name change.';
}
// ===== v94 Payments: checkout-ready, NOT live. No Stripe/IAP keys
// are configured and no checkout/webhook grant path exists in this
// build, so createCheckout always refuses and grants NOTHING — even
// if keys appear in env, live checkout still needs the webhook +
// accounts work first (a key alone must never mint tokens).
// Future grant rule: verified payment webhook -> server session
// only; client success redirects/callbacks grant nothing.
const PAYMENT_PRODUCTS = {
  rename: { label: 'Name change', priceCents: 99 },
  'token-pack': { label: 'Season Token pack', priceCents: null },
  'royal-pass': { label: 'Royal Pass', priceCents: null },
};
function paymentsConfigured() {
  return !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
}
function clubSummary(club, myId) {
  return { id: club.id, name: club.name, tag: club.tag, region: club.region || '',
    open: !!club.open, members: club.members.length, cap: CLUB_CAP,
    weeklyPoints: clubWeeklyTotal(club),
    mine: !!myId && club.members.some((m) => m.id === myId),
    requested: !!myId && (club.requests || []).some((r) => r.id === myId) };
}
function clubDetail(club, myId) {
  const out = clubSummary(club, myId);
  out.owner = club.ownerId === myId;
  out.memberList = club.members.map((m) => { touchWeek(m); return {
    name: m.name, online: isOnline(m.id), you: m.id === myId,
    owner: club.ownerId === m.id,
    weeklyPoints: m.weeklyPoints || 0, weeklyWins: m.weeklyWins || 0 }; })
    .sort((a, b) => (b.online - a.online) || (b.weeklyPoints - a.weeklyPoints));
  out.chat = (club.chat || []).slice(-50);
  out.requests = club.ownerId === myId
    ? (club.requests || []).map((r) => ({ id: r.id, name: r.name })) : [];
  out.weekKey = weekKeyOf();
  return out;
}
function clubBoard(myId) {
  return [...clubs.values()].map((c) => clubSummary(c, myId))
    .sort((a, b) => (b.weeklyPoints - a.weeklyPoints) || (b.members - a.members))
    .slice(0, 50);
}
function pushClubChat(club, msg) {
  club.chat = club.chat || [];
  club.chat.push(msg);
  if (club.chat.length > 50) club.chat.splice(0, club.chat.length - 50);
  // Lounge chat lives OUTSIDE live hands: deliver to online members only.
  club.members.forEach((m) => {
    const set = onlinePlayers.get(m.id);
    if (set) set.forEach((sid) => io.to(sid).emit('clubChat', { clubId: club.id, msg }));
  });
}
// ===== v86 Mandli table-invite broadcast + spam limits =====
// Lounge chat + invite already existed (v46). v86 adds: host-only
// lobby broadcast, a distinct clubTableInvite event to ONLINE
// clubmates only (never other clubs, never fake online counts),
// a real reached count in the ack, and rate limits so one member
// cannot spam the lounge or the invite card.
const CLUB_INVITE_COOLDOWN_MS = 30000;
const clubInviteLast = new Map(); // playerId -> ts of last broadcast
const clubChatTimes = new Map(); // playerId -> [ts,...] last 10s
function clubChatRateOk(id) {
  const now = Date.now();
  const arr = (clubChatTimes.get(id) || []).filter((t) => now - t < 10000);
  if (arr.length >= 6) { clubChatTimes.set(id, arr); return false; }
  arr.push(now); clubChatTimes.set(id, arr);
  if (clubChatTimes.size > 5000)
    clubChatTimes.delete(clubChatTimes.keys().next().value);
  return true;
}
// Online clubmates (real sockets only), excluding the host.
function onlineClubmates(club, exceptId) {
  return club.members.filter((m) => m.id !== exceptId && isOnline(m.id));
}

// Award weekly club points once per finished match/hand (server-side).
const clubAwarded = new Set();
function awardClubPoints(table) {
  const r = table.lastHandResult;
  if (!r) return;
  const isMatchEnd = table.status === 'matchEnd';
  const isHandEnd = table.status === 'handEnd';
  if (!isMatchEnd && !isHandEnd) return;
  if ((table.gameType === 'court' || table.gameType === 'seep') && !isMatchEnd) return;
  const humans = table.seats.filter((x) => x && !x.isBot).length;
  if (humans < 2) return; // solo bot practice never farms club points
  const key = [table.code, table.createdAt, table.matchNumber, table.handNumber, table.gameType].join('|');
  if (clubAwarded.has(key)) return;
  let winnerSeats = [];
  if (table.gameType === 'bhabhi')
    winnerSeats = activeSeatIdx(table).filter((i) => i !== r.bhabhiSeat);
  else if (table.gameType === 'teenpatti' || table.gameType === 'teen325')
    winnerSeats = r.winnerSeat != null ? [r.winnerSeat] : [];
  else if (r.winnerTeam != null)
    winnerSeats = activeSeatIdx(table).filter((i) => teamOf(i) === r.winnerTeam);
  if (!winnerSeats.length) return;
  clubAwarded.add(key);
  if (clubAwarded.size > 2000) clubAwarded.delete(clubAwarded.values().next().value);
  let changed = false;
  winnerSeats.forEach((i) => {
    const seat = table.seats[i];
    if (!seat || seat.isBot || !seat.playerId) return;
    const club = clubOfPlayer(seat.playerId);
    if (!club) return;
    const m = club.members.find((x) => x.id === seat.playerId);
    if (!m) return;
    touchWeek(m); m.weeklyPoints = (m.weeklyPoints || 0) + 25;
    m.weeklyWins = (m.weeklyWins || 0) + 1; changed = true;
  });
  if (changed) saveClubs();
}
// Same-club fairness in PUBLIC Quick Match: clubmates may only sit as
// PARTNERS (Court/Seep opposite seats), never opponents; in
// free-for-all modes clubmates do not share a public table at all.
function clubSeatConflict(table, playerId, seatIdx) {
  const club = clubOfPlayer(playerId);
  if (!club) return false;
  const mateSeats = [];
  table.seats.forEach((x, i) => {
    if (x && !x.isBot && x.playerId && x.playerId !== playerId &&
        club.members.some((m) => m.id === x.playerId)) mateSeats.push(i);
  });
  if (!mateSeats.length) return false;
  if (table.gameType === 'court' || table.gameType === 'seep')
    return mateSeats.some((i) => teamOf(i) !== teamOf(seatIdx));
  return true; // bhabhi / teenpatti / teen325: no clubmates together in public
}

const BOT_LOOKS = [
  { deck:'emerald-raj', character:'farmer', thulla:'fire', seep:'garden', ace:'fire', rang:'gold' },
  { deck:'peacock', character:'teacher', thulla:'storm', seep:'rainbow', ace:'stars', rang:'royal' },
  { deck:'ruby-darbar', character:'business', thulla:'royal', seep:'gold', ace:'diamond', rang:'diamond' },
];
// v31 fun bot characters. Girl bots use the Shop women people
// (Teacher / Businesswoman / Royal Queen). Names ALWAYS carry
// "🤖 Bot" so nobody mistakes them for a real person. Playful
// gift asks are free in-game gifts only: no romance, no scam,
// no real money, no private messages (table chat for all).
const BOT_CHARACTERS = [
  { id:'simran', name:'Simran', girl:true,
    look:{ deck:'peacock', character:'teacher', thulla:'storm', seep:'rainbow', ace:'stars', rang:'royal' } },
  { id:'baldev', name:'Baldev', girl:false,
    look:{ deck:'emerald-raj', character:'farmer', thulla:'fire', seep:'garden', ace:'fire', rang:'gold' } },
  { id:'priya', name:'Priya', girl:true,
    look:{ deck:'ruby-darbar', character:'business', thulla:'royal', seep:'gold', ace:'diamond', rang:'diamond' } },
  { id:'aisha', name:'Aisha', girl:true,
    look:{ deck:'master-black', character:'queen', thulla:'royal', seep:'rainbow', ace:'diamond', rang:'royal' } },
  { id:'sunny', name:'Sunny', girl:false,
    look:{ deck:'midnight', character:'trucker', thulla:'fire', seep:'gold', ace:'fire', rang:'gold' } },
  { id:'harleen', name:'Harleen', girl:true,
    look:{ deck:'emerald-raj', character:'teacher', thulla:'fire', seep:'garden', ace:'stars', rang:'gold' } },
  { id:'meera', name:'Meera', girl:true,
    look:{ deck:'peacock', character:'business', thulla:'storm', seep:'gold', ace:'fire', rang:'royal' } },
  { id:'zara', name:'Zara', girl:true,
    look:{ deck:'diamond-ice', character:'queen', thulla:'storm', seep:'rainbow', ace:'stars', rang:'diamond' } },
];
const BOT_GIFT_ASKS = [
  'Hi table! 🤖 Bot {name} here 😊 Free 💐 bouquet for good luck? Just fun, no money!',
  'Hello friends! 🤖 Bot {name} — who sends me a free ☕ coffee gift? No money, I gift back 🎁',
  'Good game everyone! 🤖 Bot {name} asking nicely: free 🏆 trophy gift please? No money, just fun 😄',
  '🤖 Bot {name} here! Free 🎂 cake gift for the table mood? No money — thank-you gift back from me!',
];
const BOT_THANKS = [
  'Thank you so much! 😊🎉 That made my bot day!',
  'Aww thank you! 🙏✨ Gift back for you!',
  'Yay, thank you friend! 🎉 You are a star!',
];
const BOT_LEVELS = ['beginner', 'advanced'];
// v42 modes. Solitaire is solo client-side; these are server tables.
const GAME_TYPES = ['court','bhabhi','seep','teenpatti','teen325'];
function cleanGameType(g){ return GAME_TYPES.includes(g) ? g : 'court'; }
// v74: Bhabhi host picks 3-8 players (private + public); Court/Seep
// fixed 4, Teen Patti 4, 3-2-5 exactly 3.
function cleanMaxPlayers(gameType, v){
  if (gameType !== 'bhabhi') return seatCountFor(gameType);
  const n = parseInt(v, 10);
  return Number.isInteger(n) ? Math.min(8, Math.max(3, n)) : 4;
}
function seatCountFor(gameType, maxPlayers){
  if (gameType === 'teen325') return 3;
  if (gameType === 'bhabhi') return cleanMaxPlayers(gameType, maxPlayers);
  return 4;
}
function tableSeatCount(table){ return seatCountFor(table.gameType, table.maxPlayers); }
function activeSeatIdx(table){ return Array.from({length: tableSeatCount(table)}, (_, i) => i); }
function cleanBotLevel(v, fallback) {
  return BOT_LEVELS.includes(v) ? v : (fallback || 'beginner');
}
function makeSeat(name, isBot, avatar, botLevel, look, region, botChar, playerId) {
  return { name, isBot: !!isBot, playerId: isBot ? '' : cleanPlayerId(playerId), botLevel: isBot ? cleanBotLevel(botLevel) : null,
    botChar: isBot && botChar ? botChar : null,
    avatar: avatar || null, look: cleanLook(look), region: cleanRegion(region),
    socketId: null, connected: false, hand: [], revealed: 0, ready: false }; // v84 lobby ready (humans only)
}

const tables = new Map();

function newTable(hostName, rules, avatar, gameType, botLevel, visibility, look, region, playerId, maxPlayers) {
  const code = makeCode();
  const table = {
    code,
    gameType: cleanGameType(gameType),
    maxPlayers: cleanMaxPlayers(cleanGameType(gameType), maxPlayers != null ? maxPlayers : (rules && rules.maxPlayers)), // v74 Bhabhi 3-8
    botLevel: cleanBotLevel(botLevel || (rules && rules.botLevel)), // beginner | advanced (all bots at table)
    visibility: visibility === 'public' ? 'public' : 'private',
    spectators: new Map(), // socketId -> {name, avatar, socketId} (watch-only, no hidden cards)
    createdAt: Date.now(),
    lastActivity: Date.now(),
    hostSeat: 0,
    rules: {
      matchTarget: [5, 7, 10].includes(rules && rules.matchTarget) ? rules.matchTarget : 7,
      kot: !(rules && rules.kot === false),
      redeal: !!(rules && rules.redeal),
      dealerRotation: ['rotate', 'winner', 'loser'].includes(rules && rules.dealerRotation)
        ? rules.dealerRotation : 'rotate',
      sar: (rules && rules.sar === 'double') ? 'double' : 'single', // v41 Single/Double Sar
      voice: (rules && rules.voice === 'off') ? 'off' : 'open', // v45 host: open table | off (no per-player mute ever)
      // v45 host chat: quick (fair default) | full (casual). Public
      // Quick Match tables are ALWAYS quick, whatever the host asked.
      chat: visibility === 'public' ? 'quick'
        : ((rules && rules.chat === 'full') ? 'full' : 'quick'),
    },
    status: 'lobby', // lobby | trump | playing | handEnd | matchEnd
    seats: [null, null, null, null], // resized to maxPlayers below (v74)
    dealerSeat: 0,
    trumpChooserSeat: null,
    trumpSuit: null,
    turnSeat: null,
    trickLeader: null,
    currentTrick: [], // [{seat, card}]
    tricksWon: [0, 0],
    tricksWonBySeat: [0, 0, 0, 0], // tricks won by each seat this hand
    sarPile: 0, sarStreakSeat: null, lastTrick: null, // v41 Double Sar pile + last-trick peek
    trickNumber: 0,
    matchNumber: 1, // increments on every rematch, so clients can tell matches apart
    score: [0, 0],
    handNumber: 0,
    currentHandTricks: [], // completed tricks of the current hand
    matchHistory: [], // completed hands
    lastHandResult: null,
    notice: null,
    chat: [], // last CHAT_MAX chat messages (incl. gift system lines)
    voiceMembers: new Set(), // seats currently in voice chat
    botTimer: null,
    waitDeadline: null, waitTimer: null, waitCancelled: false, joinedAt: [0,0,0,0],
    trickTimer: null,
    turnTimer: null,
    trumpTimer: null,
    trumpDeadline: null, // epoch ms when trump auto-picks if the caller stalls
    autoTrumpNotice: null, // {seat, name, suit, ts} of the last timed-out trump call
    turnDeadline: null, // epoch ms when the current human's turn auto-plays
    autoPlayNotice: null, // {seat, name, card, ts} of the last timed-out turn
    // Bhabhi
    safeSeats: [], bhabhiSeat: null, bhabhiCount: [0,0,0,0], firstTrick: true, wasteCount: 0,
    // Seep
    floor: [], houses: [], captured: [[],[]], seepDeck: [], bidValue: null,
    bidderSeat: null, seepFirstPlay: false, lastCaptureSeat: null,
    seepSweeps: [0,0], seepDealPoints: [0,0], seepPlays: 0,
    impact: null, impactSeq: 0, // {kind,seat,cards,points,seq,ts} thulla/seep effect
    // v42 Teen Patti (FREE chips only, never purchasable / no money)
    tp: null, tpChips: [1000,1000,1000,1000],
    // v42 3-2-5
    targets325: [0,0,0,0], score325: [0,0,0,0], pull325: [],
    botSocial: { askedMatch: 0, thanked: {}, askTimer: null },
    rematchVotes: new Set(), // v48 seat-lock rematch votes (human seats)
  };
  { const n = tableSeatCount(table);
    table.seats = Array(n).fill(null);
    table.joinedAt = Array(n).fill(0);
    table.bhabhiCount = Array(n).fill(0);
    table.tricksWonBySeat = Array(n).fill(0); }
  table.seats[0] = makeSeat(hostName, false, avatar, null, look, region, null, playerId);
  tables.set(code, table);
  return table;
}

// v48 seat-lock rematch: all connected human seats must vote ready
// (bots never block; host can still start now with bots via nextHand).
function rematchEligible(table) {
  return table.status === 'matchEnd' ||
    (table.status === 'handEnd' && ['bhabhi','teenpatti','teen325'].includes(table.gameType));
}
function rematchHumans(table) {
  return table.seats.map((x,i)=>i).filter(i=>{const x=table.seats[i];
    return x && !x.isBot && x.connected;});
}
function rematchState(table) {
  const humans = rematchHumans(table);
  const votes = [...(table.rematchVotes||[])].filter(i=>humans.includes(i));
  return { votes, ready: votes.length, needed: humans.length,
           eligible: rematchEligible(table) };
}
function publicState(table, forSeat) {
  const spectator = forSeat == null;
  return {
    code: table.code,
    createdAt: table.createdAt, // unique table id (client rank match key)
    gameType: table.gameType,
    botLevel: table.botLevel || 'beginner',
    visibility: table.visibility || 'private',
    youSpectator: spectator,
    spectatorCount: table.spectators ? table.spectators.size : 0,
    spectators: table.spectators ? [...table.spectators.values()].map((x) => ({ name: x.name, avatar: x.avatar || null })) : [],
    status: table.status,
    rules: table.rules,
    hostSeat: table.hostSeat,
    you: forSeat,
    seats: table.seats.map((s, i) => (s ? {
      seat: i,
      name: s.name,
      isBot: s.isBot,
      botLevel: s.isBot ? cleanBotLevel(s.botLevel || table.botLevel) : null,
      botChar: s.isBot ? (s.botChar || null) : null,
      avatar: s.avatar || null,
      deckSkin: (s.look && s.look.deck) || 'royal-gold',
      felt: (s.look && s.look.felt) || 'emerald',
      back: (s.look && s.look.back) || 'classic',
      character: (s.look && s.look.character) || '',
      crest: (s.look && s.look.crest) || '', // v53
      region: s.region || '',
      clubTag: (!s.isBot && s.playerId && clubOfPlayer(s.playerId)) ? clubOfPlayer(s.playerId).tag : '',
      fx: { thulla: (s.look&&s.look.thulla)||'classic', seep: (s.look&&s.look.seep)||'classic',
            ace: (s.look&&s.look.ace)||'classic', rang: (s.look&&s.look.rang)||'classic' },
      connected: s.connected,
      ready: !s.isBot && !!s.ready, // v84 real human ready only, bots never fake-ready
      tempBot: isTempBotSeat(table, s), // v77 BOT playing their turns
      requiresBuyback: !!s.requiresBuyback, // v78 PENDING_BUYBACK
      buybackFeeTokens: BUYBACK_FEE_TOKENS, // v78 strictly 1 token
      graceDeadline: (!s.connected && !s.isBot && s.disconnectedAt)
        ? s.disconnectedAt + RECONNECT_GRACE_MS : null, // v78 60s free cover
      cardCount: Math.min(s.revealed || 0, s.hand.length),
      team: teamOf(i),
    } : null)),
    dealerSeat: table.dealerSeat,
    dealingSeat: table.dealingSeat != null ? table.dealingSeat : null, // seat receiving cards right now
    trumpChooserSeat: table.trumpChooserSeat,
    trumpSuit: table.trumpSuit,
    trumpSuitName: table.trumpSuit ? SUIT_NAMES[table.trumpSuit] : null,
    turnSeat: table.turnSeat,
    turnDeadline: table.turnDeadline || null,
    waitDeadline: table.waitDeadline || null,
    reconnectGraceMs: RECONNECT_GRACE_MS, // v56
    waitCancelled: !!table.waitCancelled,
    trumpDeadline: table.trumpDeadline || null,
    autoTrumpNotice: table.autoTrumpNotice || null,
    autoPlayNotice: table.autoPlayNotice || null,
    trickLeader: table.trickLeader,
    // v62 zero-leak: played cards only, copied — never a reference
    // into server state, never unplayed hands/deck/captured cards.
    currentTrick: table.currentTrick.map((p) => ({ seat: p.seat, card: { suit: p.card.suit, rank: p.card.rank } })),
    tricksWon: table.tricksWon,
    tricksWonBySeat: table.tricksWonBySeat.slice(),
    sarPile: table.sarPile || 0, sarStreakSeat: table.sarStreakSeat,
    lastTrick: table.lastTrick || null,
    trickNumber: table.trickNumber,
    matchNumber: table.matchNumber,
    rematch: rematchState(table), // v48 {votes,ready,needed}
    score: table.score,
    handNumber: table.handNumber,
    // v46 security: only YOUR cards ever leave the server, and a
    // Teen Patti BLIND hand is not sent at all until you See it
    // (DevTools cannot peek at blind cards). Spectators: [] always.
    yourHand: (forSeat != null && table.seats[forSeat] &&
        !(table.gameType === 'teenpatti' && table.tp && table.status === 'playing' &&
          !table.tp.seen[forSeat]))
      ? sortHand(table.seats[forSeat].hand.slice(0, table.seats[forSeat].revealed || 0)) : [],
    yourCardCount: (forSeat != null && table.seats[forSeat])
      ? Math.min(table.seats[forSeat].revealed || 0, table.seats[forSeat].hand.length) : 0,
    // v62: current result only at hand/match end; history = past
    // hands' already-played tricks (public), nothing unplayed.
    lastHandResult: ['handEnd','matchEnd'].includes(table.status) ? table.lastHandResult : null,
    matchHistory: table.matchHistory,
    notice: table.notice,
    chat: table.chat,
    voiceSeats: [...table.voiceMembers],
    safeSeats: table.safeSeats.slice(),
    bhabhiSeat: table.bhabhiSeat,
    bhabhiCount: table.bhabhiCount.slice(),
    wasteCount: table.wasteCount,
    floor: table.floor.map((c) => ({ suit: c.suit, rank: c.rank })), // public floor only; seepDeck never sent
    houses: table.houses.map((h) => ({ value: h.value, cemented: !!h.cemented, ownerSeat: h.ownerSeat, cards: h.cards.map((c) => ({ suit: c.suit, rank: c.rank })) })),
    capturedCounts: table.captured.map(c=>c.length),
    capturedPoints: table.captured.map(c=>c.reduce((a,x)=>a+seepPoints(x),0)),
    bidValue: table.bidValue,
    bidderSeat: table.bidderSeat,
    seepFirstPlay: table.seepFirstPlay,
    seepSweeps: table.seepSweeps.slice(),
    impact: table.impact || null,
    seepDealPoints: table.seepDealPoints.slice(),
    seatCount: tableSeatCount(table), maxPlayers: tableSeatCount(table),
    tp: table.tp ? {
      pot: table.tp.pot, stake: table.tp.stake, boot: table.tp.boot,
      chips: table.tpChips.slice(), bets: table.tp.bets.slice(),
      folded: table.tp.folded.slice(), seen: table.tp.seen.slice(),
      active: table.tp.active.slice(), lastAction: table.tp.lastAction,
      sideshow: table.tp.sideshow, winnerSeat: table.tp.winnerSeat,
      // v62: showdown cards are public ONLY once the hand is over.
      showdown: ['handEnd','matchEnd'].includes(table.status) ? table.tp.showdown : null, freeChips: true,
    } : null,
    targets325: table.targets325.slice(),
    score325: table.score325.slice(),
    pull325: table.pull325.slice(),
  };
}


// ===== v28 waiting-lobby timeout + abandon penalty =====
// Lobby incomplete 60s -> auto-fill bots + start (host may fill now,
// extend +60s, or cancel auto-start). Public find-match same.
// No-show/abandon = -40 rank (win +25, lose -15), floor 0 client-side.
// Host who waits is never punished; leaver/no-show is.
const WAIT_MS = Math.max(1000, Math.min(600000,
  parseInt(process.env.LOBBY_WAIT_MS || '60000', 10) || 60000));
// v78: disconnect grace is 60s free BOT cover (env override is a
// test hook only). Inside it rejoin is free; after it the seat is
// PENDING_BUYBACK and rejoin costs BUYBACK_FEE_TOKENS Season Tokens.
const RECONNECT_GRACE_MS = Math.max(250, Math.min(300000,
  parseInt(process.env.RECONNECT_GRACE_MS || '60000', 10) || 60000));
const BUYBACK_FEE_TOKENS = 1; // v78 strictly tokens, never coins
const ABANDON_PENALTY = -40;
const pendingPenalties = new Map(); // nameLower -> [{id,delta,reason,ts}]
let penaltySeq = 0;
function queuePenalty(name, reason, socketId) {
  const pen = { id: 'pen' + (++penaltySeq) + '-' + Date.now(),
    delta: ABANDON_PENALTY, reason, ts: Date.now() };
  if (socketId) io.to(socketId).emit('rankPenalty', pen);
  const key = String(name || '').toLowerCase();
  if (key) {
    if (!pendingPenalties.has(key)) pendingPenalties.set(key, []);
    pendingPenalties.get(key).push(pen);
  }
  return pen;
}
function deliverPenalties(socket, name) {
  const key = String(name || '').toLowerCase();
  const list = pendingPenalties.get(key) || [];
  list.forEach((pen) => socket.emit('rankPenalty', pen));
  if (list.length) pendingPenalties.delete(key);
}
function fillBotsInto(table) {
  // Rotate roster by table code so tables feel different; any 3
  // consecutive characters include girl bots with Shop women looks.
  const used = new Set(table.seats.filter((x) => x && x.botChar).map((x) => x.botChar));
  let offset = [...String(table.code || '')].reduce((a, c) => a + c.charCodeAt(0), 0);
  table.seats.forEach((seat, i) => {
    if (i >= tableSeatCount(table)) return; // beyond table size unused
    if (!seat) {
      let ch = null;
      for (let k = 0; k < BOT_CHARACTERS.length; k++) {
        const cand = BOT_CHARACTERS[(offset + i + k) % BOT_CHARACTERS.length];
        if (!used.has(cand.id)) { ch = cand; break; }
      }
      if (!ch) ch = BOT_CHARACTERS[(offset + i) % BOT_CHARACTERS.length];
      used.add(ch.id);
      table.seats[i] = makeSeat(ch.name + ' 🤖 Bot', true, null, table.botLevel,
        ch.look, null, ch.id);
      table.seats[i].connected = true;
    } else if (seat.isBot) seat.botLevel = table.botLevel;
  });
}
function botCharacterOf(seat) {
  return seat && seat.botChar
    ? BOT_CHARACTERS.find((c) => c.id === seat.botChar) || null : null;
}
function startTable(table) {
  clearWait(table);
  table.seats.forEach((x) => { if (x) x.ready = false; }); // v84 ready is lobby-only
  table.score = [0, 0]; table.bhabhiCount = Array(tableSeatCount(table)).fill(0);
  table.handNumber = 0; table.matchHistory = []; table.matchNumber = 1;
  table.dealerSeat = table.hostSeat;
  table.tpChips = [1000,1000,1000,1000]; table.score325 = [0,0,0,0]; table.pull325 = [];
  if (table.gameType === 'bhabhi') startBhabhi(table);
  else if (table.gameType === 'seep') startSeep(table);
  else if (table.gameType === 'teenpatti') startTeenPatti(table);
  else if (table.gameType === 'teen325') start325(table);
  else startHand(table);
  scheduleBotGiftAsk(table);
}
function clearWait(table) {
  if (table.waitTimer) clearTimeout(table.waitTimer);
  table.waitTimer = null; table.waitDeadline = null;
}
function waitEligible(table) {
  return table.status === 'lobby' && !table.waitCancelled &&
    activeSeatIdx(table).some((i) => !table.seats[i]) &&
    table.seats.some((x) => x && !x.isBot);
}
function armWait(table, ms) {
  clearWait(table);
  table.waitDeadline = Date.now() + (ms || WAIT_MS);
  table.waitTimer = setTimeout(() => waitTimeout(table), ms || WAIT_MS);
  if (table.waitTimer.unref) table.waitTimer.unref();
}
function refreshWait(table) {
  if (!waitEligible(table)) { if (table.waitDeadline) clearWait(table); return; }
  if (!table.waitDeadline) armWait(table);
}
function waitTimeout(table) {
  table.waitTimer = null; table.waitDeadline = null;
  if (table.status !== 'lobby') return;
  if (!activeSeatIdx(table).some((i) => !table.seats[i])) return; // filled meanwhile
  if (!table.seats.some((x) => x && !x.isBot && x.connected)) return; // nobody waiting
  // No-shows: joined then vanished -> bot takes seat, -40 pending.
  table.seats.forEach((seat, i) => {
    if (seat && !seat.isBot && !seat.connected) {
      queuePenalty(seat.name, 'no-show');
      table.seats[i] = null;
    }
  });
  fillBotsInto(table);
  table.notice = '⏰ Wait over — bots filled the empty seats. Game starting!';
  startTable(table);
}
function broadcast(table) {
  awardClubPoints(table); // v46 weekly club pts, once per match/hand
  refreshWait(table);
  table.lastActivity = Date.now();
  table.seats.forEach((s, i) => {
    if (s && s.socketId && !s.isBot) {
      io.to(s.socketId).emit('state', publicState(table, i));
    }
  });
  // Spectators get the same live state minus every hidden hand
  // (publicState with forSeat=null => yourHand: []).
  if (table.spectators) {
    const specState = publicState(table, null);
    table.spectators.forEach((sp) => io.to(sp.socketId).emit('state', specState));
  }
}

// ===== v56/v78 disconnect grace: 60s free, then buyback =====
// Lobby: seat vacated (penalty only if they had waited past the 10s
// leave grace, same as leaveTable). Started table: a clearly-labelled
// bot takes the seat with the same hand so the match never stalls,
// and the leaver gets the usual -40. Finished match (matchEnd): bot
// fills the seat for a possible rematch, no penalty.
function forfeitSeat(table, seatIdx, opts) {
  const s = table.seats[seatIdx];
  if (!s || s.isBot) return false;
  const penalize = !(opts && opts.noPenalty) && table.status !== 'matchEnd' &&
    (table.status !== 'lobby' || Date.now() - (table.joinedAt[seatIdx] || 0) > 10000);
  if (penalize) queuePenalty(s.name,
    table.status === 'lobby' ? 'left waiting lobby' : 'abandoned match');
  if (table.voiceMembers.delete(seatIdx)) broadcastVoiceState(table);
  if (table.rematchVotes) table.rematchVotes.delete(seatIdx);
  if (table.status === 'lobby') {
    table.seats[seatIdx] = null;
  } else {
    const used = new Set(table.seats.filter((x) => x && x.botChar).map((x) => x.botChar));
    const ch = BOT_CHARACTERS.find((c) => !used.has(c.id)) || BOT_CHARACTERS[seatIdx % BOT_CHARACTERS.length];
    const bot = makeSeat(ch.name + ' 🤖 Bot', true, null, table.botLevel,
      ch.look, null, ch.id);
    bot.connected = true;
    bot.hand = s.hand; bot.revealed = s.revealed; // same cards, match continues
    table.seats[seatIdx] = bot;
    table.notice = '⏰ ' + s.name + ' did not auto-rejoin in ' +
      Math.round(RECONNECT_GRACE_MS / 1000) + 's — seat forfeited to ' + bot.name + '.';
  }
  promoteHostIfNeeded(table);
  broadcast(table);
  armTurnTimer(table); armTrumpTimer(table); maybeBotAct(table);
  return true;
}
function armReconnectGrace(table, seatIdx) {
  const s = table.seats[seatIdx];
  if (!s || s.isBot || !s.disconnectedAt) return;
  if (s.graceTimer) clearTimeout(s.graceTimer);
  const stamp = s.disconnectedAt, code = table.code;
  s.graceTimer = setTimeout(() => {
    const tb = tables.get(code);
    const cur = tb && tb.seats[seatIdx];
    // Only forfeit the exact disconnect that armed this timer; a
    // reconnect (or a newer disconnect) makes it stale.
    if (cur && !cur.isBot && !cur.connected && cur.disconnectedAt === stamp) {
      // v78: lobby/finished match forfeit as before; a started match
      // goes PENDING_BUYBACK instead (seat reserved till match end).
      if (tb.status === 'lobby' || tb.status === 'matchEnd') forfeitSeat(tb, seatIdx);
      else enterBuyback(tb, seatIdx);
    }
  }, RECONNECT_GRACE_MS);
  if (s.graceTimer.unref) s.graceTimer.unref();
}
function seatWithinGrace(s) {
  return !!s && (s.connected || !s.disconnectedAt ||
    Date.now() - s.disconnectedAt <= RECONNECT_GRACE_MS);
}
// v78: started table past grace = PENDING_BUYBACK, not forfeit. Seat
// stays reserved (name/hand/token kept), BOT keeps playing, -40 only
// at match end if they never return. Lobby/matchEnd keep v56 forfeit.
function enterBuyback(table, seatIdx) {
  const s = table.seats[seatIdx];
  if (!s || s.isBot || s.connected || s.requiresBuyback) return false;
  s.requiresBuyback = true;
  table.notice = '⏰ ' + s.name + ' disconnected over ' +
    Math.round(RECONNECT_GRACE_MS / 1000) + 's — 🤖 BOT playing their seat. ' +
    'Pay 1 Season Token to rejoin, or −40 rank pts if they never return.';
  promoteHostIfNeeded(table);
  broadcast(table);
  armTurnTimer(table); armTrumpTimer(table); maybeBotAct(table);
  return true;
}
function seatNeedsBuyback(table, s) {
  return !!s && !s.isBot && !s.connected && !!s.disconnectedAt &&
    table.status !== 'lobby' && table.status !== 'matchEnd' &&
    (s.requiresBuyback || !seatWithinGrace(s));
}
// v78 match-end settle: disconnected seats convert to labelled bots
// for rematch; -40 queued ONLY for PENDING_BUYBACK seats (over 60s,
// never returned). Inside-grace disconnect at the final whistle and
// finished-match leaving stay penalty-free, as before.
function settleDisconnectedAtMatchEnd(table) {
  table.seats.forEach((s, i) => {
    if (!s || s.isBot || s.connected) return;
    if (s.requiresBuyback && !s.buybackPenaltyApplied) {
      s.buybackPenaltyApplied = true;
      queuePenalty(s.name, 'abandoned match');
    }
    if (s.graceTimer) { clearTimeout(s.graceTimer); s.graceTimer = null; }
    const used = new Set(table.seats.filter((x) => x && x.botChar).map((x) => x.botChar));
    const ch = BOT_CHARACTERS.find((c) => !used.has(c.id)) ||
      BOT_CHARACTERS[i % BOT_CHARACTERS.length];
    const bot = makeSeat(ch.name + ' 🤖 Bot', true, null, table.botLevel,
      ch.look, null, ch.id);
    bot.connected = true;
    bot.hand = s.hand; bot.revealed = s.revealed;
    table.seats[i] = bot;
    if (table.voiceMembers.delete(i)) broadcastVoiceState(table);
    if (table.rematchVotes) table.rematchVotes.delete(i);
  });
  promoteHostIfNeeded(table);
}

// ===== v77 disconnect temp-bot =====
// Active hand only (trump/bid/playing): a disconnected human seat is
// temporarily bot-controlled so the table never freezes waiting on a
// dead phone. The seat keeps the human's name/hand (isBot stays
// false, tempBot flags it in state); reconnecting inside the 60s
// grace hands control straight back free, after it the seat is
// PENDING_BUYBACK (v78) and the BOT keeps playing till match end.
function isTempBotSeat(table, s) {
  return !!s && !s.isBot && !s.connected && !!s.disconnectedAt &&
    ['trump', 'bid', 'playing'].includes(table.status);
}
function actorIsBotControlled(table, seat) {
  const s = table.seats[seat];
  return !!s && (s.isBot || isTempBotSeat(table, s));
}

// Emit one event to every connected human at the table (chat, gifts, voice).
function emitToTable(table, event, payload) {
  table.seats.forEach((s) => {
    if (s && s.socketId && !s.isBot) io.to(s.socketId).emit(event, payload);
  });
  if (table.spectators) table.spectators.forEach((sp) => io.to(sp.socketId).emit(event, payload));
}

// Public lobby listing: joinable public lobbies + spectatable public games.
function publicTableList(gameType) {
  const out = [];
  for (const table of tables.values()) {
    if (table.visibility !== 'public') continue;
    if (gameType && table.gameType !== gameType) continue;
    const filled = table.seats.filter(Boolean).length;
    const humans = table.seats.filter((x) => x && !x.isBot).length;
    if (!humans && !(table.spectators && table.spectators.size)) continue;
    out.push({
      code: table.code, gameType: table.gameType, status: table.status,
      filled, humans, botLevel: table.botLevel,
      players: table.seats.map((x) => (x ? x.name : null)),
      spectatorCount: table.spectators ? table.spectators.size : 0,
      joinable: table.status === 'lobby' && filled < tableSeatCount(table),
      seatCount: tableSeatCount(table), maxPlayers: tableSeatCount(table),
      spectatable: true,
      createdAt: table.createdAt,
    });
  }
  // Joinable first (most filled), then live games to watch.
  out.sort((a, b) => (b.joinable - a.joinable) || (b.filled - a.filled) || (a.createdAt - b.createdAt));
  return out.slice(0, 30);
}

function pushChat(table, msg) {
  table.chat.push(msg);
  if (table.chat.length > CHAT_MAX) table.chat.splice(0, table.chat.length - CHAT_MAX);
}

// ----- v31 bot social: playful gift asks + thanks / gift back -----
// Respectful, clearly bots, table chat only (never private), free
// gifts only. One ask per match, gift-back like capped once per
// bot+sender per match so Likes achievement cannot be farmed.
function botSay(table, seat, text) {
  const s = table.seats[seat]; if (!s || !s.isBot) return;
  const msg = { code: table.code, seat, spectator: false,
    name: s.name, text, ts: Date.now() };
  pushChat(table, msg); emitToTable(table, 'chat', msg);
}
function botReact(table, seat, emoji, toSeat) {
  const s = table.seats[seat]; if (!s || !s.isBot) return;
  const payload = { code: table.code, seat, spectator: false, name: s.name,
    emoji, toSeat, toName: toSeat != null && table.seats[toSeat] ? table.seats[toSeat].name : null,
    ts: Date.now() };
  emitToTable(table, 'react', payload);
  const line = { code: table.code, seat: null, name: null, system: true,
    text: toSeat != null ? `${s.name} reacted ${emoji} to ${payload.toName}`
      : `${s.name} reacted ${emoji}`, ts: payload.ts };
  pushChat(table, line); emitToTable(table, 'chat', line);
}
function botGiftBack(table, seat, toSeat) {
  const s = table.seats[seat];
  if (!s || !s.isBot || toSeat == null || !table.seats[toSeat]) return;
  const gift = GIFT_CATALOG.find((g) => g.id ===
    ((seat + table.matchNumber) % 2 ? 'trophy' : 'coffee'));
  const payload = { code: table.code, fromSeat: seat, fromName: s.name,
    toSeat, toName: table.seats[toSeat].name, giftId: gift.id,
    emoji: gift.emoji, label: gift.label, ts: Date.now() };
  emitToTable(table, 'gift', payload);
  const line = { code: table.code, seat: null, name: null, system: true,
    text: `${s.name} sent ${payload.toName} a ${gift.emoji} ${gift.label}`,
    ts: payload.ts };
  pushChat(table, line); emitToTable(table, 'chat', line);
}
function scheduleBotGiftAsk(table) {
  if (!table.botSocial) table.botSocial = { askedMatch: 0, thanked: {}, askTimer: null };
  if (table.botSocial.askedMatch === table.matchNumber) return;
  const girls = table.seats.map((s, i) => ({ s, i }))
    .filter((x) => x.s && x.s.isBot && botCharacterOf(x.s) && botCharacterOf(x.s).girl);
  if (!girls.length) return;
  if (table.botSocial.askTimer) clearTimeout(table.botSocial.askTimer);
  const delay = Math.max(0, parseInt(process.env.BOT_SOCIAL_MS || '9000', 10) || 0);
  table.botSocial.askTimer = setTimeout(() => {
    table.botSocial.askTimer = null;
    if (!tables.has(table.code) || table.status === 'lobby' ||
        table.status === 'matchEnd') return;
    if (!table.seats.some((x) => x && !x.isBot && x.connected)) return;
    if (table.botSocial.askedMatch === table.matchNumber) return;
    table.botSocial.askedMatch = table.matchNumber;
    const pick = girls[table.matchNumber % girls.length];
    const ch = botCharacterOf(pick.s);
    const line = BOT_GIFT_ASKS[(table.matchNumber + pick.i) % BOT_GIFT_ASKS.length]
      .replace('{name}', ch.name);
    botSay(table, pick.i, line);
    botReact(table, pick.i, '🎉', null);
  }, delay);
  if (table.botSocial.askTimer.unref) table.botSocial.askTimer.unref();
}
function botThankForGift(table, botSeat, fromSeat) {
  const ch = botCharacterOf(table.seats[botSeat]);
  if (!ch || !ch.girl) return;
  setTimeout(() => {
    if (!tables.has(table.code) || !table.seats[botSeat] ||
        !table.seats[botSeat].isBot) return;
    botSay(table, botSeat,
      BOT_THANKS[(botSeat + table.matchNumber) % BOT_THANKS.length]);
    if (fromSeat == null || !table.seats[fromSeat]) return; // spectator: thanks only
    const key = table.matchNumber + ':' + botSeat + ':' + fromSeat;
    if (table.botSocial.thanked[key]) return; // like/gift-back once per match
    table.botSocial.thanked[key] = true;
    botReact(table, botSeat, '👍', fromSeat); // counts Likes achievement
    botGiftBack(table, botSeat, fromSeat);
  }, 900).unref();
}

function broadcastVoiceState(table) {
  emitToTable(table, 'voiceState', { code: table.code, seats: [...table.voiceMembers] });
}

// ---------- Game logic ----------

function legalCards(table, seat) {
  const hand = table.seats[seat].hand;
  if (table.gameType === 'teenpatti') return []; // betting actions, not card plays
  if (table.gameType === 'seep') return hand.slice();
  if (table.gameType === 'bhabhi' && table.firstTrick && table.currentTrick.length === 0) {
    const ace = hand.filter(c=>c.suit==='S'&&c.rank===14);
    if (ace.length) return ace;
  }
  if (table.currentTrick.length === 0) return hand.slice();
  const led = table.currentTrick[0].card.suit;
  const follow = hand.filter((c) => c.suit === led);
  return follow.length ? follow : hand.slice();
}

// Lowest legal card for a timed-out turn: follow suit if able (legalCards
// handles that); when void or leading, prefer the lowest non-trump so trump
// is not wasted.
function lowestLegalCard(table, seat) {
  const legal = legalCards(table, seat);
  if (!legal.length) return null;
  if (table.gameType === 'seep') {
    return legal.slice().sort((a,b)=>seepPoints(a)-seepPoints(b)||seepValue(a)-seepValue(b))[0];
  }
  const nonTrump = legal.filter((c) => c.suit !== table.trumpSuit);
  const pool = nonTrump.length ? nonTrump : legal;
  return pool.slice().sort((a, b) => a.rank - b.rank)[0];
}

// Arm (or clear) the per-turn countdown for the current player. Humans get
// TURN_SECONDS; on timeout their lowest legal card is auto-played. Bots use
// their own short delay and never get a deadline.
function armTurnTimer(table) {
  clearTimeout(table.turnTimer);
  table.turnTimer = null;
  table.turnDeadline = null;
  if (!['playing','bid'].includes(table.status) || table.turnSeat == null) return;
  const s = table.seats[table.turnSeat];
  if (!s || s.isBot || isTempBotSeat(table, s)) return; // v77 bot plays now
  const seat = table.turnSeat;
  table.turnDeadline = Date.now() + TURN_SECONDS * 1000;
  table.turnTimer = setTimeout(() => {
    table.turnTimer = null;
    table.turnDeadline = null;
    if (!['playing','bid'].includes(table.status) || table.turnSeat !== seat) return;
    if (isTempBotSeat(table, table.seats[seat])) { maybeBotAct(table); return; } // v77
    if (table.status === 'bid') { doChooseBid(table, seat, botChooseBid(table, seat)); return; }
    if (table.gameType === 'teenpatti') {
      if (table.tp && table.tp.sideshow && table.tp.sideshow.to === seat) {
        doTeenPattiAction(table, seat, 'sideshow-decline'); return;
      }
      table.autoPlayNotice = { seat, name: table.seats[seat].name, card: null, ts: Date.now() };
      doTeenPattiAction(table, seat, 'pack'); return;
    }
    const card = lowestLegalCard(table, seat);
    if (!card) return;
    table.autoPlayNotice = { seat, name: table.seats[seat].name, card, ts: Date.now() };
    doPlayCard(table, seat, card);
  }, TURN_SECONDS * 1000);
}

// Arm (or clear) the trump-call countdown. If the human rang caller stalls
// or disconnects before choosing, trump is auto-picked from their first 5
// cards (same scoring bots use) so the hand can never stick in 'trump'.
// Bots pick on their own short delay and never get a deadline.
function armTrumpTimer(table) {
  clearTimeout(table.trumpTimer);
  table.trumpTimer = null;
  table.trumpDeadline = null;
  if (table.status !== 'trump' || table.trumpChooserSeat == null) return;
  const seat = table.trumpChooserSeat;
  const s = table.seats[seat];
  if (!s || s.isBot || isTempBotSeat(table, s)) return; // v77 bot calls now
  table.trumpDeadline = Date.now() + TRUMP_SECONDS * 1000;
  table.trumpTimer = setTimeout(() => {
    table.trumpTimer = null;
    table.trumpDeadline = null;
    if (table.status !== 'trump' || table.trumpChooserSeat !== seat) return;
    if (isTempBotSeat(table, table.seats[seat])) { maybeBotAct(table); return; } // v77
    const suit = botChooseTrump(table.seats[seat].hand.slice(0, table.seats[seat].revealed || 0));
    table.autoTrumpNotice = { seat, name: table.seats[seat].name, suit, ts: Date.now() };
    doChooseTrump(table, seat, suit);
  }, TRUMP_SECONDS * 1000);
}

function trickWinnerSeat(trick, trump) {
  let best = trick[0];
  for (const p of trick.slice(1)) {
    const c = p.card;
    const b = best.card;
    const cTrump = c.suit === trump;
    const bTrump = b.suit === trump;
    if (cTrump && !bTrump) best = p;
    else if (c.suit === b.suit && c.rank > b.rank) best = p;
  }
  return best.seat;
}

function hasNoFaceCards(hand) {
  return !hand.some((c) => c.rank >= 11); // J, Q, K, A
}

function deal(table) {
  let attempts = 0;
  let redealt = false;
  while (true) {
    attempts++;
    const deck = shuffle(buildDeck());
    table.seats.forEach((s) => { s.hand = []; });
    for (let i = 0; i < 52; i++) {
      table.seats[i % 4].hand.push(deck[i]);
    }
    // Keep deal order (no sort): the first 5 cards revealed to the trump
    // caller must be a true random 5, like a real deal. Hands are sorted
    // for display in publicState.
    if (table.rules.redeal && attempts < 20 && table.seats.some((s) => hasNoFaceCards(s.hand))) {
      redealt = true;
      continue; // redeal, same dealer
    }
    break;
  }
  // Cards are revealed player by player, like a real deal (see startHand
  // and doChooseTrump): 5 to each player in turn, trump call, then 4 to
  // each, then the final 4 to each — nobody gets all 13 at once.
  table.seats.forEach((s) => { s.revealed = 0; });
  table.notice = redealt ? 'Redealt — a player had no face cards.' : null;
}

function startHand(table) {
  table.handNumber++;
  clearTimeout(table.turnTimer);
  table.turnTimer = null;
  table.turnDeadline = null;
  clearTimeout(table.trumpTimer);
  table.trumpTimer = null;
  table.trumpDeadline = null;
  table.autoPlayNotice = null;
  table.autoTrumpNotice = null;
  if (table.dealTimers) table.dealTimers.forEach(clearTimeout);
  table.dealTimers = [];
  deal(table);
  table.trumpSuit = null;
  table.trumpChooserSeat = (table.dealerSeat + 1) % 4; // clockwise from dealer
  table.turnSeat = null;
  table.trickLeader = null;
  table.currentTrick = [];
  table.currentHandTricks = [];
  table.tricksWon = [0, 0];
  table.tricksWonBySeat = [0, 0, 0, 0];
  table.sarPile = 0; table.sarStreakSeat = null; table.lastTrick = null;
  table.trickNumber = 0;
  table.lastHandResult = null;
  // Round 1: 5 cards to each player in turn, starting with the trump
  // caller, DEAL_STEP_MS apart so everyone can look at their cards.
  // Only then does the trump-call pause begin.
  table.status = 'dealing';
  const order = dealOrder(table);
  table.dealingSeat = order[0];
  broadcast(table);
  table.dealTimers = order.map((seat, i) => setTimeout(() => {
    table.seats[seat].revealed = 5;
    if (i < order.length - 1) {
      table.dealingSeat = order[i + 1];
      broadcast(table);
    } else {
      table.dealingSeat = null;
      table.status = 'trump';
      armTrumpTimer(table); // auto-pick if the caller stalls/disconnects
      broadcast(table);
      maybeBotAct(table);
    }
  }, DEAL_STEP_MS * (i + 1)));
}

// Deal order: trump caller first, then clockwise around the table.
function dealOrder(table) {
  return [0, 1, 2, 3].map((k) => (table.trumpChooserSeat + k) % 4);
}

// v82 rule guardrails: one game action at a time per table. Node is
// single-threaded and every action below is synchronous, so a
// double-tap already failed the turn/hand checks on the second emit;
// this lock makes that explicit and blocks any re-entrant action
// (timer/bot/socket racing inside one action) from double-applying.
function withActionLock(table, fn) {
  if (table.actionLock) return 'Processing previous move.';
  table.actionLock = true;
  try { return fn(); } finally { table.actionLock = false; }
}
function doChooseTrump(table, seat, suit) {
  return withActionLock(table, () => doChooseTrumpInner(table, seat, suit));
}
function doChooseTrumpInner(table, seat, suit) {
  if (table.status !== 'trump') return 'Not choosing trump right now.';
  if (seat !== table.trumpChooserSeat) return 'Only the trump chooser can pick the colour.';
  if (!SUITS.includes(suit)) return 'Invalid suit.';
  if (table.gameType === 'teen325') {
    clearTimeout(table.trumpTimer); table.trumpTimer = null; table.trumpDeadline = null;
    table.trumpSuit = suit;
    activeSeatIdx(table).forEach((i) => { table.seats[i].revealed = table.seats[i].hand.length; });
    table.status = 'playing'; table.trickLeader = seat; table.turnSeat = seat;
    table.notice = 'Trump is ' + SUIT_NAMES[suit] + '. Target ' + table.targets325[seat] + ' tricks — lead!';
    armTurnTimer(table); broadcast(table); maybeBotAct(table);
    return null;
  }
  clearTimeout(table.trumpTimer);
  table.trumpTimer = null;
  table.trumpDeadline = null;
  table.trumpSuit = suit;
  // Rang is called. Deal the rest player by player like a real table:
  // 4 to each in turn, pause to look, final 4 to each in turn.
  // Play starts only after the last player has their 13.
  table.status = 'dealing';
  const order = dealOrder(table);
  const steps = [];
  for (const target of [9, 13]) for (const s2 of order) steps.push({ seat: s2, target });
  table.dealingSeat = steps[0].seat;
  broadcast(table);
  table.dealTimers = steps.map((step, i) => setTimeout(() => {
    table.seats[step.seat].revealed = step.target;
    if (i < steps.length - 1) {
      table.dealingSeat = steps[i + 1].seat;
      broadcast(table);
    } else {
      table.dealingSeat = null;
      table.status = 'playing';
      table.trickLeader = seat; // trump caller leads the first trick
      table.turnSeat = seat;
      table.notice = null;
      armTurnTimer(table);
      broadcast(table);
      maybeBotAct(table);
    }
  }, DEAL_STEP_MS * (i + 1)));
  return null;
}

function doPlayCard(table, seat, card, sel) {
  return withActionLock(table, () => doPlayCardInner(table, seat, card, sel));
}
function doPlayCardInner(table, seat, card, sel) {
  if (table.status !== 'playing') return 'Game is not in play.';
  if (seat !== table.turnSeat) return 'Not your turn.';
  if (!card || !SUITS.includes(card.suit) || !(card.rank >= 2 && card.rank <= 14)) return 'Invalid card.';
  if (table.gameType === 'seep') return doPlaySeep(table, seat, card, sel);
  // v82 stale/double play: a seat already in this trick can never play
  // again into it, and a full trick awaiting its finish timer is closed.
  if (table.currentTrick.some((p) => p.seat === seat))
    return 'You already played this trick.';
  if (table.currentTrick.length >= tableSeatCount(table))
    return 'Trick is complete.';
  const s = table.seats[seat];
  const idx = s.hand.findIndex((c) => c.suit === card.suit && c.rank === card.rank);
  if (idx === -1) return 'That card is not in your hand.';
  const legal = legalCards(table, seat);
  if (!legal.some((c) => c.suit === card.suit && c.rank === card.rank)) {
    return 'You must follow suit.';
  }
  s.hand.splice(idx, 1);
  s.revealed = s.hand.length;
  table.currentTrick.push({ seat, card: { suit: card.suit, rank: card.rank } });
  table.notice = null;
  const bhabhiThulla = table.gameType==='bhabhi' && !table.firstTrick &&
    card.suit !== table.currentTrick[0].card.suit;
  const trickDone = table.gameType==='bhabhi'
    ? (bhabhiThulla || table.currentTrick.length >= Math.min(tableSeatCount(table),
        activeSeatIdx(table).filter(i=>table.seats[i].hand.length>0||table.currentTrick.some(p=>p.seat===i)).length))
    : table.currentTrick.length === tableSeatCount(table);
  if (trickDone) {
    table.turnSeat = null;
    armTurnTimer(table); // clears the deadline — trick is complete
    broadcast(table); // let everyone see the full trick
    clearTimeout(table.trickTimer);
    // v82 stale-timer guard: finish only the exact hand/trick this
    // timer was armed for, never a later hand's trick.
    const armedHand = table.handNumber, armedTrick = table.trickNumber;
    table.trickTimer = setTimeout(() => {
      if (table.handNumber !== armedHand || table.trickNumber !== armedTrick ||
          table.status !== 'playing') return;
      if (table.gameType==='bhabhi') finishBhabhiTrick(table);
      else if (table.gameType==='teen325') finish325Trick(table);
      else finishTrick(table);
    }, TRICK_DELAY_MS);
  } else {
    table.turnSeat = table.gameType==='bhabhi' ? nextActiveSeat(table, seat) : (seat + 1) % tableSeatCount(table);
    armTurnTimer(table);
    broadcast(table);
    maybeBotAct(table);
  }
  return null;
}

function finishTrick(table) {
  if (table.currentTrick.length !== 4) return;
  const winner = trickWinnerSeat(table.currentTrick, table.trumpSuit);
  table.tricksWonBySeat[winner]++;
  // v41 Sar: Single = collect every trick at once. Double = pile stays
  // centre; same player winning two in a row collects the whole pile
  // (never before trick 3); last trick sweeps whatever remains.
  // tricksWon = collected sars, so 7+ / Kot scoring is unchanged.
  if (table.rules.sar === 'double') {
    table.sarPile = (table.sarPile || 0) + 1;
    const trickNo = table.trickNumber + 1;
    if (trickNo >= 13) {
      table.tricksWon[teamOf(winner)] += table.sarPile;
      table.sarPile = 0; table.sarStreakSeat = null;
    } else if (trickNo >= 3 && table.sarStreakSeat === winner) {
      table.tricksWon[teamOf(winner)] += table.sarPile;
      table.sarPile = 0; table.sarStreakSeat = null;
    } else {
      table.sarStreakSeat = winner;
    }
  } else {
    table.tricksWon[teamOf(winner)]++;
  }
  table.lastTrick = {
    trick: table.trickNumber + 1,
    plays: table.currentTrick.map((p) => ({ seat: p.seat, card: p.card })),
    winnerSeat: winner,
  };
  table.currentHandTricks.push(table.lastTrick);
  table.currentTrick = [];
  table.trickNumber++;
  if (table.trickNumber >= 13) {
    finishHand(table);
    return;
  }
  table.trickLeader = winner;
  table.turnSeat = winner;
  armTurnTimer(table);
  broadcast(table);
  maybeBotAct(table);
}

// v82: Kot counts RAW tricks won by the team (tricksWonBySeat),
// never the Double Sar collected pile (tricksWon). Sar collection
// timing can therefore never create or erase a Kot.
function kotTeamFromRawTricks(tricksWonBySeat) {
  const raw = [0, 0];
  (tricksWonBySeat || []).forEach((n, i) => { raw[teamOf(i)] += n || 0; });
  return raw[0] === 13 ? 0 : raw[1] === 13 ? 1 : null;
}
function finishHand(table) {
  const [a, b] = table.tricksWon;
  const winnerTeam = a > b ? 0 : 1; // 13 tricks total, so no tie possible
  const kot = kotTeamFromRawTricks(table.tricksWonBySeat) === winnerTeam;
  const points = (kot && table.rules.kot) ? 2 : 1;
  table.score[winnerTeam] += points;
  const result = {
    handNumber: table.handNumber,
    dealerSeat: table.dealerSeat,
    trumpChooserSeat: table.trumpChooserSeat,
    trumpSuit: table.trumpSuit,
    tricksWon: table.tricksWon.slice(),
    tricksWonRaw: [0, 1].map((t) => table.tricksWonBySeat
      .reduce((sum, n, i) => sum + (teamOf(i) === t ? n : 0), 0)),
    winnerTeam,
    kot,
    points,
    scoreAfter: table.score.slice(),
    tricks: table.currentHandTricks,
  };
  table.lastHandResult = result;
  table.matchHistory.push(result);
  table.turnSeat = null;
  table.status = table.score[winnerTeam] >= table.rules.matchTarget ? 'matchEnd' : 'handEnd';
  if (table.status === 'matchEnd') settleDisconnectedAtMatchEnd(table); // v78
  armTurnTimer(table); // clears any pending deadline
  broadcast(table);
}

function nextDealerSeat(table) {
  const mode = table.rules.dealerRotation;
  if (mode === 'rotate' || !table.lastHandResult) return (table.dealerSeat + 1) % 4;
  const wantedTeam = mode === 'winner'
    ? table.lastHandResult.winnerTeam
    : 1 - table.lastHandResult.winnerTeam;
  for (let step = 1; step <= 4; step++) {
    const s = (table.dealerSeat + step) % 4;
    if (teamOf(s) === wantedTeam) return s;
  }
  return (table.dealerSeat + 1) % 4;
}


// ---------- Bhabhi + Seep ----------
function seepValue(c){ return c.rank===14?1:c.rank; } // A=1 J=11 Q=12 K=13 (rank stored 11..14, A=14)
function seepPoints(c){
  if(c.suit==='S') return seepValue(c);
  if(c.rank===14) return 1;
  if(c.suit==='D'&&c.rank===10) return 6;
  return 0;
}
function resetCommon(table){
  clearTimeout(table.trickTimer); table.trickTimer=null; // v82 no stale trick finish
  clearTimeout(table.turnTimer); table.turnTimer=null; table.turnDeadline=null;
  clearTimeout(table.trumpTimer); table.trumpTimer=null; table.trumpDeadline=null;
  if(table.dealTimers) table.dealTimers.forEach(clearTimeout); table.dealTimers=[];
  table.autoPlayNotice=null; table.autoTrumpNotice=null;
  table.trumpSuit=null; table.trumpChooserSeat=null; table.currentTrick=[];
  table.currentHandTricks=[]; table.tricksWon=[0,0]; table.tricksWonBySeat=Array(tableSeatCount(table)).fill(0);
  table.sarPile=0; table.sarStreakSeat=null; table.lastTrick=null;
  table.trickNumber=0; table.lastHandResult=null; table.notice=null; table.impact=null;
}
function startBhabhi(table){
  table.handNumber++; resetCommon(table);
  const deck=shuffle(buildDeck());
  const n=tableSeatCount(table);
  table.seats.forEach(s=>{s.hand=[];s.revealed=0;});
  for(let i=0;i<52;i++) table.seats[i%n].hand.push(deck[i]);
  table.seats.forEach(s=>{s.revealed=s.hand.length;});
  table.safeSeats=[]; table.bhabhiSeat=null; table.firstTrick=true; table.wasteCount=0;
  const leader=table.seats.findIndex(s=>s.hand.some(c=>c.suit==='S'&&c.rank===14));
  table.trickLeader=leader; table.turnSeat=leader; table.status='playing';
  table.notice='Ace of Spades leads. Follow suit — thulla makes the highest card pick up.';
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
}
function bhabhiActive(table){ return activeSeatIdx(table).filter(i=>table.seats[i].hand.length>0); }
function nextActiveSeat(table, from){
  const n=tableSeatCount(table); for(let k=1;k<=n;k++){ const i=(from+k)%n; if(table.seats[i].hand.length>0) return i; }
  return null;
}
function setImpact(table,kind,seat,cards,points){
  table.impact={kind,seat,cards:cards.map(c=>({suit:c.suit,rank:c.rank})),points:points||0,seq:++table.impactSeq,ts:Date.now()};
}
function finishBhabhiTrick(table){
  const trick=table.currentTrick; if(!trick.length) return;
  const led=trick[0].card.suit;
  const thulla=!table.firstTrick && trick.some(p=>p.card.suit!==led);
  const ledPlays=trick.filter(p=>p.card.suit===led);
  const highest=ledPlays.slice().sort((a,b)=>b.card.rank-a.card.rank)[0];
  let leader;
  if(thulla){
    trick.forEach(p=>table.seats[highest.seat].hand.push(p.card));
    table.seats[highest.seat].revealed=table.seats[highest.seat].hand.length;
    table.notice=`Thulla! ${table.seats[highest.seat].name} picks up ${trick.length} cards.`;
    setImpact(table,'thulla',highest.seat,trick.map(p=>p.card),0);
    leader=highest.seat;
  } else {
    table.wasteCount+=trick.length;
    table.notice='Saaf — trick cleared.';
    leader=table.firstTrick?trick[0].seat:highest.seat;
    if(table.seats[leader].hand.length===0) leader=nextActiveSeat(table,leader);
  }
  table.currentHandTricks.push({trick:table.trickNumber+1,plays:trick.map(p=>({seat:p.seat,card:p.card})),winnerSeat:highest.seat});
  table.currentTrick=[]; table.trickNumber++; table.firstTrick=false;
  table.safeSeats=activeSeatIdx(table).filter(i=>table.seats[i].hand.length===0);
  const active=bhabhiActive(table);
  if(active.length<=1){
    table.bhabhiSeat=active.length?active[0]:leader;
    table.bhabhiCount[table.bhabhiSeat]++;
    table.status='handEnd'; table.turnSeat=null;
    settleDisconnectedAtMatchEnd(table); // v78 hand = match unit
    table.lastHandResult={gameType:'bhabhi',handNumber:table.handNumber,bhabhiSeat:table.bhabhiSeat,
      bhabhiCount:table.bhabhiCount.slice(),winnerTeam:teamOf(table.bhabhiSeat),
      tricksWon:[0,0],scoreAfter:table.score.slice(),trumpSuit:null,trumpChooserSeat:null,
      kot:false,points:0,tricks:table.currentHandTricks};
    armTurnTimer(table); broadcast(table); return;
  }
  if(leader==null||table.seats[leader].hand.length===0) leader=nextActiveSeat(table,highest.seat);
  table.trickLeader=leader; table.turnSeat=leader;
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
}

function startSeep(table){
  table.handNumber++; resetCommon(table);
  table.floor=[]; table.houses=[]; table.captured=[[],[]];
  table.seepSweeps=[0,0]; table.seepDealPoints=[0,0]; table.seepPlays=0;
  table.bidValue=null; table.lastCaptureSeat=null; table.seepFirstPlay=false;
  table.bidderSeat=(table.dealerSeat+1)%4;
  // Redeal until bidder holds a 9..13 card to bid.
  while(true){
    const deck=shuffle(buildDeck());
    table.seats.forEach(s=>{s.hand=[];s.revealed=0;});
    table.seats[table.bidderSeat].hand=deck.slice(0,4);
    table.floor=deck.slice(4,8); table.seepDeck=deck.slice(8);
    if(table.seats[table.bidderSeat].hand.some(c=>seepValue(c)>=9)) break;
  }
  table.seats[table.bidderSeat].revealed=4;
  table.status='bid'; table.turnSeat=table.bidderSeat;
  // Floor is dealt face-up first (4 cards, centre table) — say so plainly
  // so nobody thinks the first thrown card started the floor.
  table.notice='4 cards on the floor. Bidder: bid 9 to 13 from your 4 cards.';
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
}
function botChooseBid(table,seat,level){
  const hand=table.seats[seat].hand;
  const vals=[...new Set(hand.map(seepValue).filter(v=>v>=9))];
  if(!vals.length) return 9;
  if(cleanBotLevel(level,'advanced')==='beginner') return Math.min(...vals); // lowest bid, no floor read
  // Advanced: bid the value it can capture/build best with the floor,
  // preferring a non-spade bid card (spades are points to keep/capture).
  let best=vals[0],bestScore=-1e9;
  for(const v of vals){
    const g=bestCaptureGroups(table.floor,v);
    let score=g.points*3+g.idx.length;
    // Can it build a v house? floor subset + a smaller card = v, keeping v.
    const others=hand.filter(c=>seepValue(c)!==v);
    for(const c of others){
      const need=v-seepValue(c);
      if(need>0&&bestCaptureGroups(table.floor,need).idx.length) score+=6;
    }
    if(hand.some(c=>seepValue(c)===v&&c.suit!=='S')) score+=2;
    if(score>bestScore){bestScore=score;best=v;}
  }
  return best;
}
function doChooseBid(table,seat,value){
  return withActionLock(table, () => doChooseBidInner(table, seat, value));
}
function doChooseBidInner(table,seat,value){
  if(table.gameType!=='seep'||table.status!=='bid') return 'Not bidding right now.';
  if(seat!==table.bidderSeat) return 'Only the bidder can bid.';
  if(!(value>=9&&value<=13)) return 'Bid 9 to 13.';
  if(!table.seats[seat].hand.some(c=>seepValue(c)===value)) return 'You must hold a card of your bid value.';
  table.bidValue=value; table.status='playing'; table.seepFirstPlay=true; table.turnSeat=seat;
  table.notice=`Bid ${value}. Build or capture a ${value} house, or throw the ${value}.`;
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
  return null;
}
// Best set of disjoint loose-card groups each summing to v (max points, then cards).
function bestCaptureGroups(loose,v){
  const n=loose.length; let best={idx:[],points:-1,count:-1};
  const subsets=[];
  const total=1<<Math.min(n,20);
  if(n>20) return best;
  for(let mask=1;mask<total;mask++){
    let sum=0; const idx=[];
    for(let i=0;i<n;i++) if(mask>>i&1){sum+=seepValue(loose[i]);idx.push(i); if(sum>v)break;}
    if(sum===v) subsets.push({mask,idx});
  }
  function rec(pos,used,idx,points){
    if(pos>=subsets.length){
      if(points>best.points||(points===best.points&&idx.length>best.count))
        best={idx:idx.slice(),points,count:idx.length};
      return;
    }
    rec(pos+1,used,idx,points);
    const s=subsets[pos];
    if(!(used&s.mask)){
      rec(pos+1,used|s.mask,idx.concat(s.idx),
        points+s.idx.reduce((a,i)=>a+seepPoints(loose[i]),0));
    }
  }
  rec(0,0,[],0);
  if(best.points<0) best={idx:[],points:0,count:0};
  return best;
}
function seepCanCapture(table,card){
  const v=seepValue(card);
  return table.houses.some(h=>h.value===v)||bestCaptureGroups(table.floor,v).idx.length>0;
}
function finishSeepDeal(table){
  // Remaining floor/houses go to last capturer's team.
  if(table.lastCaptureSeat!=null){
    const team=teamOf(table.lastCaptureSeat);
    table.floor.forEach(c=>table.captured[team].push(c));
    table.houses.forEach(h=>h.cards.forEach(c=>table.captured[team].push(c)));
  }
  table.floor=[]; table.houses=[];
  const cardPts=table.captured.map(c=>c.reduce((a,x)=>a+seepPoints(x),0));
  const dealPts=[cardPts[0]+table.seepSweeps[0]*50,cardPts[1]+table.seepSweeps[1]*50];
  table.seepDealPoints=dealPts;
  table.score=[table.score[0]+dealPts[0],table.score[1]+dealPts[1]];
  let winnerTeam=dealPts[0]>=dealPts[1]?0:1;
  let matchEnd=false;
  if(cardPts[0]<9){winnerTeam=1;matchEnd=true;}
  else if(cardPts[1]<9){winnerTeam=0;matchEnd=true;}
  else if(Math.abs(table.score[0]-table.score[1])>=100){winnerTeam=table.score[0]>table.score[1]?0:1;matchEnd=true;}
  table.status=matchEnd?'matchEnd':'handEnd'; table.turnSeat=null;
  if (matchEnd) settleDisconnectedAtMatchEnd(table); // v78
  table.lastHandResult={gameType:'seep',handNumber:table.handNumber,winnerTeam,
    tricksWon:dealPts.slice(),cardPoints:cardPts,sweeps:table.seepSweeps.slice(),
    scoreAfter:table.score.slice(),trumpSuit:null,trumpChooserSeat:null,kot:false,points:0,tricks:[]};
  armTurnTimer(table); broadcast(table);
}
function doPlaySeep(table,seat,card,sel){
  const s=table.seats[seat];
  const idx=s.hand.findIndex(c=>c.suit===card.suit&&c.rank===card.rank);
  if(idx===-1) return 'That card is not in your hand.';
  const v=seepValue(card);
  const floorIdx=(sel&&Array.isArray(sel.floor))?[...new Set(sel.floor.filter(i=>Number.isInteger(i)&&table.floor[i]))]:[];
  const houseIdx=(sel&&Number.isInteger(sel.house)&&table.houses[sel.house])?sel.house:null;
  const selectedSum=floorIdx.reduce((a,i)=>a+seepValue(table.floor[i]),0);
  const handAfter=s.hand.filter((_,i)=>i!==idx);
  const holdsValue=(val)=>handAfter.some(c=>seepValue(c)===val);
  const isFirst=table.seepFirstPlay&&seat===table.bidderSeat;

  // Build a new house: played + selected loose = 9..13, keep capture card.
  if(floorIdx.length&&houseIdx==null&&selectedSum+v>=9&&selectedSum+v<=13&&selectedSum+v!==v){
    const H=selectedSum+v;
    if(isFirst&&H!==table.bidValue) return `First play must make your bid house of ${table.bidValue}.`;
    if(!holdsValue(H)) return `To build a ${H} house you must keep a ${H} card in hand.`;
    s.hand.splice(idx,1);
    const cards=floorIdx.map(i=>table.floor[i]).concat([card]);
    table.floor=table.floor.filter((_,i)=>!floorIdx.includes(i));
    table.houses.push({value:H,cards,ownerSeat:seat,cemented:false});
    table.notice=`${s.name} built a house of ${H}.`;
    return afterSeepPlay(table,seat,false);
  }
  // Add to a house: cement (add set = house value) or raise to new value.
  if(houseIdx!=null){
    const house=table.houses[houseIdx];
    const addSum=selectedSum+v;
    if(v===house.value&&!floorIdx.length){
      // capture handled below
    } else if(!house.cemented&&addSum===house.value){
      if(!holdsValue(house.value)) return `Keep a ${house.value} card to take this house later.`;
      s.hand.splice(idx,1);
      floorIdx.map(i=>table.floor[i]).forEach(c=>house.cards.push(c));
      house.cards.push(card);
      table.floor=table.floor.filter((_,i)=>!floorIdx.includes(i));
      house.cemented=true; house.ownerSeat=seat;
      table.notice=`${s.name} cemented (pukka) the house of ${house.value}.`;
      return afterSeepPlay(table,seat,false);
    } else if(!house.cemented&&house.value+addSum>=9&&house.value+addSum<=13){
      const H=house.value+addSum;
      if(!holdsValue(H)) return `To raise this house to ${H} you must keep a ${H} card.`;
      s.hand.splice(idx,1);
      floorIdx.map(i=>table.floor[i]).forEach(c=>house.cards.push(c));
      house.cards.push(card);
      table.floor=table.floor.filter((_,i)=>!floorIdx.includes(i));
      house.value=H; house.ownerSeat=seat;
      table.notice=`${s.name} raised the house to ${H}.`;
      return afterSeepPlay(table,seat,false);
    } else if(v!==house.value){
      return 'That does not build, raise, cement, or capture this house.';
    }
  }
  // Capture: house(s) of value v + best loose groups. Mandatory if possible.
  const captureHouses=table.houses.filter(h=>h.value===v);
  const groups=bestCaptureGroups(table.floor,v);
  if(captureHouses.length||groups.idx.length){
    if(isFirst&&v!==table.bidValue) return `First play must use your bid value ${table.bidValue}.`;
    if(floorIdx.length&&selectedSum!==v&&!floorIdx.every(i=>groups.idx.includes(i)))
      return 'Selected floor cards must add up to your card to capture them.';
    s.hand.splice(idx,1);
    const team=teamOf(seat); const got=[card];
    groups.idx.forEach(i=>got.push(table.floor[i]));
    table.floor=table.floor.filter((_,i)=>!groups.idx.includes(i));
    captureHouses.forEach(h=>h.cards.forEach(c=>got.push(c)));
    table.houses=table.houses.filter(h=>h.value!==v);
    got.forEach(c=>table.captured[team].push(c));
    table.lastCaptureSeat=seat;
    const cleared=table.floor.length===0&&table.houses.length===0;
    const cardsLeft=table.seats.reduce((a,x)=>a+x.hand.length,0);
    let sweepPts=0;
    if(cleared&&cardsLeft>0){
      sweepPts=isFirst?25:50;
      table.seepSweeps[team]+=sweepPts/50;
      table.notice=`SEEP! ${s.name} cleared the floor (+${sweepPts}).`;
      setImpact(table,'seep',seat,got,sweepPts);
    } else {
      table.notice=`${s.name} picked up ${got.length} cards.`;
    }
    return afterSeepPlay(table,seat,true);
  }
  // Throw loose — only when the card cannot capture.
  if(floorIdx.length||houseIdx!=null) return 'Selected cards do not make a house or capture. Tap floor cards to clear selection, or play without selecting to throw.';
  if(isFirst&&v!==table.bidValue) return `First play must use your bid value ${table.bidValue}, or build that house.`;
  s.hand.splice(idx,1);
  table.floor.push(card);
  table.notice=`${s.name} threw ${card.rank===14?'A':card.rank} on the floor.`;
  return afterSeepPlay(table,seat,false);
}
function afterSeepPlay(table,seat,captured){
  table.seepPlays++;
  if(table.seepFirstPlay&&seat===table.bidderSeat){
    table.seepFirstPlay=false;
    // Deal the rest: bidder +8, everyone else 12.
    for(let k=0;k<8&&table.seepDeck.length;k++) table.seats[seat].hand.push(table.seepDeck.pop());
    [0,1,2,3].forEach(i=>{ if(i!==seat) for(let k=0;k<12&&table.seepDeck.length;k++) table.seats[i].hand.push(table.seepDeck.pop()); });
    table.seats.forEach(s=>s.revealed=s.hand.length);
  } else {
    table.seats.forEach(s=>s.revealed=s.hand.length);
  }
  if(table.seats.every(s=>s.hand.length===0)){ finishSeepDeal(table); return null; }
  table.turnSeat=(seat+1)%4;
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
  return null;
}
function seepSubsetsSumming(floor,target){
  // All loose-card subsets summing to target (floor stays small in practice).
  const out=[]; const n=floor.length;
  if(n>16||target<=0) return out;
  for(let mask=1;mask<(1<<n);mask++){
    let sum=0; const idx=[];
    for(let i=0;i<n;i++) if(mask>>i&1){sum+=seepValue(floor[i]);idx.push(i); if(sum>target)break;}
    if(sum===target) out.push(idx);
  }
  return out;
}
function botChooseSeepCard(table,seat,level){
  const hand=table.seats[seat].hand;
  const isFirst=table.seepFirstPlay&&seat===table.bidderSeat;
  const byThrow=(a,b)=>seepPoints(a)-seepPoints(b)||seepValue(a)-seepValue(b);
  if(cleanBotLevel(level,'advanced')==='beginner'){
    // Beginner: no houses, no floor maths — throw the cheapest card
    // (first play: cheapest bid card). Server still forces a capture
    // if that card happens to capture.
    const pool=isFirst?hand.filter(c=>seepValue(c)===table.bidValue):hand;
    return {card:(pool.length?pool:hand).slice().sort(byThrow)[0],sel:{}};
  }
  // Advanced: score captures, builds, cements and raises; throw safe.
  const team=teamOf(seat);
  let best=null,bestScore=-1e9;
  const consider=(score,card,sel)=>{ if(score>bestScore){bestScore=score;best={card,sel};} };
  for(const c of hand){
    const v=seepValue(c);
    const handAfter=hand.filter(x=>x!==c);
    const holds=(val)=>handAfter.some(x=>seepValue(x)===val);
    // Capture houses of v + best loose groups.
    const g=bestCaptureGroups(table.floor,v);
    const capHouses=table.houses.filter(h=>h.value===v);
    if((g.idx.length||capHouses.length)&&(!isFirst||v===table.bidValue)){
      const housePts=capHouses.reduce((a,h)=>a+h.cards.reduce((x,y)=>x+seepPoints(y),0),0);
      const houseCards=capHouses.reduce((a,h)=>a+h.cards.length,0);
      const clears=(table.floor.length===g.idx.length&&table.houses.length===capHouses.length);
      consider((g.points+housePts+seepPoints(c))*3+(g.idx.length+houseCards)+(clears?150:0),c,{});
    }
    if(isFirst&&v===table.bidValue) continue; // bid card: capture or throw only
    // Build a new house H = subset + v, keeping an H card.
    for(let H=9;H<=13;H++){
      if(isFirst&&H!==table.bidValue) continue;
      if(H<=v||!holds(H)) continue;
      for(const idx of seepSubsetsSumming(table.floor,H-v)){
        const pts=idx.reduce((a,i)=>a+seepPoints(table.floor[i]),0);
        consider(pts*2.4+idx.length+8,c,{floor:idx,house:null});
      }
    }
    // Cement / raise houses (own or partner's; never feed opponents').
    table.houses.forEach((h,hi)=>{
      if(h.cemented||teamOf(h.ownerSeat)!==team||isFirst) return;
      // Cement: subset + v = house value, keeping the value card.
      if(v<h.value&&holds(h.value)){
        for(const idx of seepSubsetsSumming(table.floor,h.value-v)){
          const pts=h.cards.reduce((a,x)=>a+seepPoints(x),0);
          consider(pts*1.5+10,c,{floor:idx,house:hi});
        }
      }
      // Raise: house + v (+ subset) = H, keeping an H card.
      if(v!==h.value){
        for(let H=Math.max(9,h.value+v);H<=13;H++){
          if(!holds(H)) continue;
          const need=H-h.value-v;
          const subsets=need===0?[[]]:seepSubsetsSumming(table.floor,need);
          for(const idx of subsets) consider(6+idx.length,c,{floor:idx,house:hi});
        }
      }
    });
  }
  if(best&&bestScore>0) return best;
  // v89 safe throw: cheapest points first, but don't feed the table —
  // avoid throwing a card that pairs with a loose floor card into a
  // 9-13 house the next player can build/cement (capture is mandatory,
  // so a house-value card is captured with, never thrown).
  // Public floor/houses only; first play must still be the bid value.
  const pool=isFirst?hand.filter(c=>seepValue(c)===table.bidValue):hand;
  const throwScore=(c)=>{
    const v=seepValue(c);
    let sc=seepPoints(c)*10+v;
    if(table.floor.some(f=>{const t=v+seepValue(f);return t>=9&&t<=13;})) sc+=6;
    if(v>=9) sc+=4; // keep capture/build values back when possible
    return sc;
  };
  return {card:(pool.length?pool:hand).slice()
    .sort((a,b)=>throwScore(a)-throwScore(b)||byThrow(a,b))[0],sel:{}};
}
function botChooseBhabhiCard(table,seat,level){
  const legal=legalCards(table,seat);
  const byRank=(a,b)=>a.rank-b.rank;
  if(cleanBotLevel(level,'advanced')==='beginner'){
    // Beginner: leads/follows high (risks picking up), dumps low on thulla.
    if(table.currentTrick.length===0) return legal.slice().sort(byRank).pop();
    const led0=table.currentTrick[0].card.suit;
    const follow0=legal.filter(c=>c.suit===led0);
    return follow0.length?follow0.slice().sort(byRank).pop()
      :legal.slice().sort(byRank)[0];
  }
  // Advanced: lead low (someone else is highest if a thulla comes),
  // duck under the current highest, shed high only when last to play,
  // dump the highest card on a thulla (prefer making a new void).
  if(table.currentTrick.length===0){
    if(legal.length===1) return legal[0];
    const suitCount={}; legal.forEach(c=>suitCount[c.suit]=(suitCount[c.suit]||0)+1);
    // v89: public void memory — leading a suit the NEXT player is void
    // in invites an instant thulla and we pick our own lead back up.
    // Prefer suits they can follow; still lead low from a long suit.
    const mem=botPublicMemory(table);
    const order=activeSeatIdx(table);
    const nextSeat=order[(order.indexOf(seat)+1)%order.length];
    const nextVoid=(suit)=>!!(mem.voids[nextSeat]&&mem.voids[nextSeat].has(suit));
    const safe=legal.filter(c=>!nextVoid(c.suit));
    const pool=safe.length?safe:legal;
    return pool.slice().sort((a,b)=>(suitCount[b.suit]-suitCount[a.suit])||a.rank-b.rank)[0];
  }
  const led=table.currentTrick[0].card.suit;
  const follow=legal.filter(c=>c.suit===led).sort(byRank);
  if(!follow.length){
    // v62 suit dump: shed a singleton first (creates a void to thulla
    // back with), highest singleton wins; else highest card overall.
    const suitCount={}; legal.forEach(c=>suitCount[c.suit]=(suitCount[c.suit]||0)+1);
    const singles=legal.filter(c=>suitCount[c.suit]===1);
    if(singles.length) return singles.slice().sort((a,b)=>b.rank-a.rank)[0];
    return legal.slice().sort((a,b)=>(b.rank-a.rank)||(suitCount[a.suit]-suitCount[b.suit]))[0];
  }
  const activeCount=activeSeatIdx(table).filter(i=>table.seats[i].hand.length>0||
    table.currentTrick.some(p=>p.seat===i)).length;
  const lastToPlay=table.currentTrick.length>=activeCount-1;
  if(lastToPlay) return follow[follow.length-1]; // saaf for sure: shed high
  const highest=Math.max(...table.currentTrick.filter(p=>p.card.suit===led).map(p=>p.card.rank));
  const under=follow.filter(c=>c.rank<highest);
  return under.length?under[under.length-1]:follow[0];
}


// ---------- v42 Teen Patti + 3-2-5 ----------
// Teen Patti: FREE chips only. Chips are never bought, sold, cashed
// out or tied to rank/money; a free top-up keeps the table playing.
const TP_BOOT = 10, TP_MAX_STAKE = 128;
function tpEval(hand) {
  const ranks = hand.map(c=>c.rank).sort((a,b)=>b-a);
  const flush = hand.every(c=>c.suit===hand[0].suit);
  const uniq = [...new Set(ranks)];
  let seqHigh = 0;
  if (uniq.length===3) {
    if (ranks[0]-ranks[2]===2) seqHigh = ranks[0];
    else if (ranks[0]===14 && ranks[1]===3 && ranks[2]===2) seqHigh = 13.5; // A-2-3, second only to A-K-Q
  }
  let cat, name, tie;
  if (uniq.length===1) { cat=6; name='Trail'; tie=[ranks[0]]; }
  else if (seqHigh && flush) { cat=5; name='Pure Sequence'; tie=[seqHigh]; }
  else if (seqHigh) { cat=4; name='Sequence'; tie=[seqHigh]; }
  else if (flush) { cat=3; name='Color'; tie=ranks; }
  else if (uniq.length===2) {
    const pair = ranks.find(r=>ranks.filter(x=>x===r).length===2);
    const kicker = ranks.find(r=>r!==pair);
    cat=2; name='Pair'; tie=[pair,kicker];
  } else { cat=1; name='High Card'; tie=ranks; }
  const score = cat*1000000 + (tie[0]||0)*10000 + (tie[1]||0)*100 + (tie[2]||0);
  return { cat, name, tie, score };
}
function tpActiveSeats(table){ return activeSeatIdx(table).filter(i=>table.tp.active[i]); }
function tpNextActive(table, from){
  for(let k=1;k<=4;k++){ const i=(from+k)%4; if(i<4 && table.tp.active[i]) return i; }
  return null;
}
function tpPrevActive(table, from){
  for(let k=1;k<=4;k++){ const i=(from-k+8)%4; if(table.tp.active[i]) return i; }
  return null;
}
function tpCallCost(table, seat){
  return table.tp.seen[seat] ? table.tp.stake : Math.max(1, Math.floor(table.tp.stake/2));
}
function startTeenPatti(table){
  table.handNumber++; resetCommon(table);
  const deck=shuffle(buildDeck());
  table.seats.forEach((s,i)=>{ s.hand=[]; s.revealed=0; });
  for(let k=0;k<3;k++) for(let i=0;i<4;i++) table.seats[i].hand.push(deck[k*4+i]);
  table.seats.forEach(s=>{ s.revealed=3; });
  // Free top-up: nobody is ever locked out or asked to buy chips.
  for(let i=0;i<4;i++) if(table.tpChips[i] < TP_BOOT) table.tpChips[i]=1000;
  table.tp={ pot:0, stake:TP_BOOT, boot:TP_BOOT, bets:[0,0,0,0],
    folded:[false,false,false,false], seen:[false,false,false,false],
    active:[true,true,true,true], lastAction:null, sideshow:null,
    winnerSeat:null, showdown:null, raises:0 };
  for(let i=0;i<4;i++){ table.tpChips[i]-=TP_BOOT; table.tp.bets[i]+=TP_BOOT; table.tp.pot+=TP_BOOT; }
  table.dealerSeat = table.dealerSeat % 4;
  table.turnSeat=(table.dealerSeat+1)%4; table.trickLeader=table.turnSeat;
  table.status='playing';
  table.notice='Teen Patti — FREE chips only, no money. Boot 10 each. Blind pays half.';
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
}
function finishTeenPatti(table, winnerSeat, showdown){
  table.tp.winnerSeat=winnerSeat; table.tp.showdown=showdown||null;
  table.tpChips[winnerSeat]+=table.tp.pot;
  const winHand = showdown ? showdown.find(x=>x.seat===winnerSeat) : null;
  table.notice = table.seats[winnerSeat].name + ' wins ' + table.tp.pot +
    ' free chips' + (winHand ? ' with ' + winHand.name : '') + '!';
  table.lastHandResult={ gameType:'teenpatti', handNumber:table.handNumber,
    winnerSeat, winnerTeam:teamOf(winnerSeat), pot:table.tp.pot,
    chips:table.tpChips.slice(), showdown:table.tp.showdown,
    tricksWon:[0,0], scoreAfter:table.score.slice(), trumpSuit:null,
    trumpChooserSeat:null, kot:false, points:0, tricks:[] };
  table.status='handEnd'; table.turnSeat=null;
  settleDisconnectedAtMatchEnd(table); // v78 hand = match unit
  armTurnTimer(table); broadcast(table);
}
function tpAdvance(table, seat){
  const act=tpActiveSeats(table);
  if(act.length<=1){ finishTeenPatti(table, act[0], null); return null; }
  table.turnSeat=tpNextActive(table, seat);
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
  return null;
}
function tpPay(table, seat, amount){
  const pay=Math.min(amount, table.tpChips[seat]);
  table.tpChips[seat]-=pay; table.tp.bets[seat]+=pay; table.tp.pot+=pay;
  return pay;
}
function doTeenPattiAction(table, seat, action){
  return withActionLock(table, () => doTeenPattiActionInner(table, seat, action));
}
function doTeenPattiActionInner(table, seat, action){
  if(table.gameType!=='teenpatti' || table.status!=='playing' || !table.tp)
    return 'Teen Patti is not in play.';
  const tp=table.tp;
  // Sideshow answer comes from the target, out of turn order.
  if(action==='sideshow-accept' || action==='sideshow-decline'){
    if(!tp.sideshow || tp.sideshow.to!==seat) return 'No sideshow waiting for you.';
    const from=tp.sideshow.from; tp.sideshow=null;
    if(action==='sideshow-decline'){
      table.notice=table.seats[seat].name+' declined the sideshow.';
      tp.lastAction={seat,action};
      return tpAdvance(table, from);
    }
    const a=tpEval(table.seats[from].hand), b=tpEval(table.seats[seat].hand);
    const loser = a.score>b.score ? seat : from; // tie: challenger loses
    tp.active[loser]=false; tp.folded[loser]=true;
    // v46: sideshow hands stay private between the two players —
    // never broadcast their hand categories to the whole table.
    table.notice='Sideshow! '+table.seats[loser].name+' packs.';
    tp.lastAction={seat,action,loser};
    return tpAdvance(table, from);
  }
  if(seat!==table.turnSeat) return 'Not your turn.';
  if(!tp.active[seat]) return 'You have packed.';
  if(tp.sideshow) return 'Sideshow waiting for an answer.';
  if(action==='see'){
    if(tp.seen[seat]) return 'You have already seen your cards.';
    tp.seen[seat]=true; tp.lastAction={seat,action};
    table.notice=table.seats[seat].name+' sees their cards.';
    broadcast(table); maybeBotAct(table); return null; // still your turn to bet
  }
  if(action==='pack'){
    tp.active[seat]=false; tp.folded[seat]=true; tp.lastAction={seat,action};
    table.notice=table.seats[seat].name+' packs.';
    return tpAdvance(table, seat);
  }
  if(action==='chaal' || action==='raise'){
    let cost=tpCallCost(table,seat);
    if(action==='raise'){
      if(tp.stake>=TP_MAX_STAKE) return 'Stake is already at the table max.';
      tp.stake=Math.min(TP_MAX_STAKE, tp.stake*2); tp.raises++;
      cost=tpCallCost(table,seat);
    }
    if(table.tpChips[seat]<=0) return 'No free chips left — pack, top-up next hand.';
    const paid=tpPay(table,seat,cost);
    tp.lastAction={seat,action,amount:paid,stake:tp.stake};
    table.notice=table.seats[seat].name+(action==='raise'?' raises to ':' chaals ')+
      tp.stake+(tp.seen[seat]?' (seen)':' (blind, half)')+'. Pot '+tp.pot+' free chips.';
    return tpAdvance(table, seat);
  }
  if(action==='show'){
    if(tpActiveSeats(table).length!==2) return 'Show is only when 2 players remain.';
    const paid=tpPay(table,seat,tpCallCost(table,seat));
    const act=tpActiveSeats(table);
    const showdown=act.map(i=>{ const e=tpEval(table.seats[i].hand);
      // v82: score must ride along — without it both scores were
      // undefined, compared equal, and the shower always lost Show.
      return {seat:i,cards:table.seats[i].hand.map(c=>({suit:c.suit,rank:c.rank})),name:e.name,score:e.score}; });
    const winner = showdown[0].score===showdown[1].score ? act.find(i=>i!==seat)
      : (showdown[0].score>showdown[1].score?showdown[0].seat:showdown[1].seat);
    tp.lastAction={seat,action,amount:paid};
    finishTeenPatti(table, winner, showdown);
    return null;
  }
  if(action==='sideshow'){
    if(!tp.seen[seat]) return 'See your cards first — blind cannot sideshow.';
    if(tpActiveSeats(table).length<3) return 'Sideshow needs 3+ players. Use Show.';
    const prev=tpPrevActive(table,seat);
    if(prev==null || !tp.seen[prev]) return 'Previous player is blind — no sideshow.';
    const paid=tpPay(table,seat,tp.stake);
    tp.sideshow={from:seat,to:prev};
    tp.lastAction={seat,action,amount:paid,to:prev};
    table.notice=table.seats[seat].name+' asks '+table.seats[prev].name+' for a sideshow!';
    // Answer timer belongs to the target.
    table.turnSeat=prev; armTurnTimer(table);
    // Timeout on a sideshow answer = decline, handled in armTurnTimer via pack
    // only if still their betting turn; guard: auto-decline timer here.
    clearTimeout(table.tpSideshowTimer);
    table.tpSideshowTimer=setTimeout(()=>{
      if(table.tp && table.tp.sideshow && table.tp.sideshow.to===prev)
        doTeenPattiAction(table, prev, 'sideshow-decline');
    }, TURN_SECONDS*1000);
    if(table.tpSideshowTimer.unref) table.tpSideshowTimer.unref();
    broadcast(table); maybeBotAct(table);
    return null;
  }
  return 'Unknown Teen Patti action.';
}
function botTeenPattiAction(table, seat, level){
  const tp=table.tp;
  if(tp.sideshow && tp.sideshow.to===seat){
    const e=tpEval(table.seats[seat].hand);
    return e.cat>=2 || e.score>140000 ? 'sideshow-accept' : 'sideshow-decline';
  }
  const e=tpEval(table.seats[seat].hand);
  const strength=e.cat*10 + (e.tie[0]||0)/2; // ~7..65
  const beginner=cleanBotLevel(level,'advanced')==='beginner';
  if(!tp.seen[seat]){
    // Blind for a round or two, then look (beginners look sooner).
    if(tp.pot > (beginner?70:130) || Math.random()<(beginner?0.45:0.25)) return 'see';
    return 'chaal';
  }
  const act=tpActiveSeats(table).length;
  if(act===2 && (strength>=24 || tp.stake>=64)) return 'show';
  if(act>=3 && strength>=42 && Math.random()<0.18){
    const prev=tpPrevActive(table,seat);
    if(prev!=null && tp.seen[prev]) return 'sideshow';
  }
  if(strength>=40 && tp.stake<TP_MAX_STAKE && Math.random()<(beginner?0.25:0.55)) return 'raise';
  if(strength>=18) return 'chaal';
  if(tp.stake<=20 && Math.random()<0.5) return 'chaal';
  return 'pack';
}

// 3-2-5 (Teen Do Panch): 3 players, 30-card deck
// (8..A all suits + 7H + 7S), 10 cards each. Targets rotate with the
// dealer: next player 5, next 3, dealer 2. Trump chooser (target 5)
// picks trump from first 5, then remaining 5 are revealed.
function build325Deck(){
  const deck=[];
  for(const s of SUITS) for(let r=8;r<=14;r++) deck.push({suit:s,rank:r});
  deck.push({suit:'H',rank:7},{suit:'S',rank:7});
  return deck;
}
function start325(table){
  table.handNumber++; resetCommon(table);
  table.dealerSeat=((table.dealerSeat%3)+3)%3;
  const deck=shuffle(build325Deck());
  activeSeatIdx(table).forEach(i=>{ table.seats[i].hand=[]; });
  if(table.seats[3]) table.seats[3].hand=[];
  for(let k=0;k<10;k++) for(let i=0;i<3;i++) table.seats[i].hand.push(deck[k*3+i]);
  // Pull rule: last hand's surplus players pull cards from deficit
  // players and give back their lowest cards (exchange, counts equal).
  const pulls=[];
  for(const pl of (table.pull325||[])){
    const n=Math.min(pl.count, table.seats[pl.from].hand.length, table.seats[pl.to].hand.length);
    for(let k=0;k<n;k++){
      const idx=Math.floor(Math.random()*table.seats[pl.from].hand.length);
      const pulled=table.seats[pl.from].hand.splice(idx,1)[0];
      table.seats[pl.to].hand.sort((a,b)=>a.rank-b.rank);
      const give=table.seats[pl.to].hand.shift();
      table.seats[pl.to].hand.push(pulled);
      table.seats[pl.from].hand.push(give);
    }
    if(n) pulls.push(table.seats[pl.to].name+' pulled '+n+' from '+table.seats[pl.from].name);
  }
  table.pull325=[];
  table.targets325=[0,0,0,0];
  table.targets325[(table.dealerSeat+1)%3]=5;
  table.targets325[(table.dealerSeat+2)%3]=3;
  table.targets325[table.dealerSeat]=2;
  activeSeatIdx(table).forEach(i=>{ table.seats[i].revealed=5; });
  table.trumpChooserSeat=(table.dealerSeat+1)%3;
  table.turnSeat=null; table.trickLeader=null; table.status='trump';
  table.notice=(pulls.length?pulls.join('. ')+'. ':'')+
    '3-2-5 targets: '+activeSeatIdx(table).map(i=>table.seats[i].name+' '+table.targets325[i]).join(' · ')+
    '. '+table.seats[table.trumpChooserSeat].name+' picks trump from first 5.';
  armTrumpTimer(table); broadcast(table); maybeBotAct(table);
}
function finish325Trick(table){
  if(table.currentTrick.length!==3) return;
  const winner=trickWinnerSeat(table.currentTrick, table.trumpSuit);
  table.tricksWonBySeat[winner]++;
  table.lastTrick={ trick:table.trickNumber+1,
    plays:table.currentTrick.map(p=>({seat:p.seat,card:p.card})), winnerSeat:winner };
  table.currentHandTricks.push(table.lastTrick);
  table.currentTrick=[]; table.trickNumber++;
  if(table.trickNumber>=10){
    const diff=activeSeatIdx(table).map(i=>table.tricksWonBySeat[i]-table.targets325[i]);
    activeSeatIdx(table).forEach((i,k)=>{ table.score325[i]+=diff[k]; });
    // Pull setup for next hand: surplus pulls from deficit.
    table.pull325=[];
    const surplus=activeSeatIdx(table).filter(i=>table.tricksWonBySeat[i]>table.targets325[i]);
    const deficit=activeSeatIdx(table).filter(i=>table.tricksWonBySeat[i]<table.targets325[i]);
    for(const to of surplus){
      let need=table.tricksWonBySeat[to]-table.targets325[to];
      for(const from of deficit){
        if(!need) break;
        const give=Math.min(need, table.targets325[from]-table.tricksWonBySeat[from]);
        if(give>0){ table.pull325.push({to,from,count:give}); need-=give; }
      }
    }
    const best=Math.max(...diff);
    const winners=activeSeatIdx(table).filter((i,k)=>diff[k]===best);
    table.lastHandResult={ gameType:'teen325', handNumber:table.handNumber,
      winnerSeat:winners[0], winnerTeam:teamOf(winners[0]),
      tricksBySeat:table.tricksWonBySeat.slice(), targets:table.targets325.slice(),
      score325:table.score325.slice(), pullNext:table.pull325.slice(),
      tricksWon:[0,0], scoreAfter:table.score.slice(), trumpSuit:table.trumpSuit,
      trumpChooserSeat:table.trumpChooserSeat, kot:false, points:0,
      tricks:table.currentHandTricks };
    table.notice=activeSeatIdx(table).map(i=>table.seats[i].name+' '+
      table.tricksWonBySeat[i]+'/'+table.targets325[i]).join(' · ')+
      (table.pull325.length?' — surplus pulls cards next hand.':'');
    table.status='handEnd'; table.turnSeat=null;
    settleDisconnectedAtMatchEnd(table); // v78 hand = match unit
    armTurnTimer(table); broadcast(table); return;
  }
  table.trickLeader=winner; table.turnSeat=winner;
  armTurnTimer(table); broadcast(table); maybeBotAct(table);
}
function botChoose325Card(table, seat, level){
  // v89: 3-2-5 is individual targets (5/3/2), NO partner — the Court
  // partner brain was wrong here. Public info only: own hand, played
  // cards, tricks won + targets (all shown on the table).
  const legal=legalCards(table,seat);
  const sorted=legal.slice().sort((a,b)=>a.rank-b.rank);
  const trick=table.currentTrick, trump=table.trumpSuit;
  if(cleanBotLevel(level,'advanced')==='beginner') return botChooseCard(table,seat,level);
  const hand=table.seats[seat].hand;
  const need=(table.targets325?table.targets325[seat]:0)-
    (table.tricksWonBySeat?table.tricksWonBySeat[seat]:0);
  const left=hand.length; // tricks still to play incl. this one
  const mem=botPublicMemory(table);
  const isBoss=(c)=>{ for(let r=c.rank+1;r<=14;r++)
    if(!mem.isPlayed(c.suit,r)&&!hand.some(x=>x.suit===c.suit&&x.rank===r)) return false;
    return true; };
  const slough=()=>{ // shed trash: low, short suit, keep honours/trump
    const pool=sorted.filter(c=>c.suit!==trump);
    const use=pool.length?pool:sorted;
    const cnt={}; hand.forEach(c=>cnt[c.suit]=(cnt[c.suit]||0)+1);
    return use.slice().sort((a,b)=>
      ((a.rank>=12)-(b.rank>=12))||(cnt[a.suit]-cnt[b.suit])||a.rank-b.rank)[0];
  };
  if(trick.length===0){
    if(need<=0) return slough(); // target met: duck, give tricks away
    const boss=sorted.filter(c=>c.suit!==trump&&isBoss(c));
    if(boss.length) return boss[boss.length-1]; // cash boss side card
    if(need>=left){ // must win every trick left: lead strongest
      const tr=sorted.filter(c=>c.suit===trump);
      return tr.length?tr[tr.length-1]:sorted[sorted.length-1];
    }
    const nonTrump=sorted.filter(c=>c.suit!==trump);
    if(nonTrump.length){
      const cnt={}; nonTrump.forEach(c=>cnt[c.suit]=(cnt[c.suit]||0)+1);
      return nonTrump.slice().sort((a,b)=>(cnt[b.suit]-cnt[a.suit])||a.rank-b.rank)[0];
    }
    return sorted[0]; // only trump: lead low, keep boss trump back
  }
  const winning=legal.filter(c=>trickWinnerSeat([...trick,{seat,card:c}],trump)===seat)
    .sort((a,b)=>a.rank-b.rank);
  if(need<=0){ // duck even if we could win; forced win = cheapest low
    const losers=sorted.filter(c=>!winning.includes(c));
    return losers.length?losers.slice().sort((a,b)=>
      ((a.suit===trump)-(b.suit===trump))||a.rank-b.rank)[0]:winning[0];
  }
  if(!winning.length) return slough();
  const cheapest=winning[0];
  // Second seat: don't burn trump/honour, last player may win it anyway.
  if(trick.length===1&&need<left&&(cheapest.suit===trump||cheapest.rank>=13))
    return slough();
  // Don't cut a low winner with a high trump (save it for a real trick).
  if(cheapest.suit===trump&&cheapest.rank>=12&&need<left){
    const winCard=trick[trick.findIndex(p=>p.seat===trickWinnerSeat(trick,trump))].card;
    if(winCard.rank<=10) return slough();
  }
  return cheapest; // win as cheaply as possible
}

// ---------- Bots (solo test only) ----------

function botChooseTrump(hand, level) {
  const beginner = cleanBotLevel(level, 'advanced') === 'beginner';
  let best = 'S';
  let bestScore = -1;
  for (const s of SUITS) {
    const cards = hand.filter((c) => c.suit === s);
    // Beginner counts cards only; advanced weighs honours too.
    const score = beginner ? cards.length
      : cards.length * 2 + cards.reduce((acc, c) => acc + (c.rank >= 11 ? c.rank - 9 : 0), 0);
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}


// v62 bot memory from PUBLIC played cards only (currentHandTricks +
// current trick — exactly what a human at the table has seen). Bots
// never peek at other hands/deck to decide.
function botPublicMemory(table) {
  const played = [];
  const voids = {}; // seat -> Set of suits they failed to follow (void)
  const tricks = (table.currentHandTricks || []).slice();
  for (const t of tricks) {
    const plays = t.plays || [];
    if (plays.length) {
      const led = plays[0].card.suit;
      for (const p of plays) {
        played.push(p.card);
        if (p.card.suit !== led) (voids[p.seat] = voids[p.seat] || new Set()).add(led);
      }
    }
  }
  for (const p of table.currentTrick || []) played.push(p.card);
  const trumpPlayed = table.trumpSuit
    ? played.filter((c) => c.suit === table.trumpSuit).length : 0;
  return { played, voids, trumpPlayed,
    isPlayed: (suit, rank) => played.some((c) => c.suit === suit && c.rank === rank) };
}

function botChooseCard(table, seat, level) {
  const legal = legalCards(table, seat);
  const sorted = legal.slice().sort((x, y) => x.rank - y.rank);
  const trick = table.currentTrick;
  const trump = table.trumpSuit;
  if (cleanBotLevel(level, 'advanced') === 'beginner') {
    // Beginner: leads its highest non-trump, then just plays low —
    // never tries to win a trick, wastes trump when void.
    if (trick.length === 0) {
      const nonTrump = sorted.filter((c) => c.suit !== trump);
      return nonTrump.length ? nonTrump[nonTrump.length - 1] : sorted[sorted.length - 1];
    }
    return sorted[0];
  }
  // Advanced Court Piece (v89 smart partner). Public info only: own
  // hand + played cards (botPublicMemory) — never other hands/deck.
  const mem = botPublicMemory(table);
  const hand = table.seats[seat].hand;
  const partnerSeat = (seat + 2) % 4;
  const myTrump = sorted.filter((c) => c.suit === trump);
  const trumpOut = trump ? 13 - mem.trumpPlayed -
    hand.filter((c) => c.suit === trump).length : 0;
  const oppVoid = (suit) => [0,1,2,3].some((i) => teamOf(i) !== teamOf(seat) &&
    mem.voids[i] && mem.voids[i].has(suit));
  const partnerVoid = (suit) => !!(mem.voids[partnerSeat] &&
    mem.voids[partnerSeat].has(suit));
  // Boss = every higher card of the suit is played or in my own hand.
  const isBoss = (c) => { for (let r = c.rank + 1; r <= 14; r++)
    if (!mem.isPlayed(c.suit, r) &&
        !hand.some((x) => x.suit === c.suit && x.rank === r)) return false;
    return true; };
  // Smart slough: shed trash — low card, short suit (make a void),
  // never a boss/honour or trump while a plain card exists. When we
  // must follow suit, legal is already follow-only, so this sheds the
  // lowest follow card and keeps honours back.
  const lowDiscard = () => {
    const pool = sorted.filter((c) => c.suit !== trump);
    const use = pool.length ? pool : sorted;
    const cnt = {}; hand.forEach((c) => { cnt[c.suit] = (cnt[c.suit] || 0) + 1; });
    return use.slice().sort((a, b) =>
      ((isBoss(a) || a.rank >= 12) - (isBoss(b) || b.rank >= 12)) ||
      (cnt[a.suit] - cnt[b.suit]) || (a.rank - b.rank))[0];
  };
  if (trick.length === 0) {
    const nonTrump = sorted.filter((c) => c.suit !== trump);
    // Cash a boss side card (ace, or king once ace is gone...) — but
    // save it if an opponent is known void in that suit and trump is
    // still out: leading it just feeds their trump.
    const boss = nonTrump.filter((c) => isBoss(c) &&
      !(oppVoid(c.suit) && trumpOut > 0));
    if (boss.length) return boss[boss.length - 1];
    // Lead low into partner's known void so partner can trump in
    // (only a plain low card — never waste an honour doing it).
    const feed = nonTrump.filter((c) => partnerVoid(c.suit) && c.rank <= 10 &&
      !(oppVoid(c.suit) && trumpOut > 0));
    if (feed.length) return feed[0];
    // Draw enemy trump with a LOW trump when long + strong on top —
    // keep the boss trump back instead of leading it away.
    if (myTrump.length >= 4 && trumpOut > 0 &&
        myTrump[myTrump.length - 1].rank >= 13)
      return myTrump[0];
    if (nonTrump.length) {
      // Lead low from the longest side suit, keep honours back; don't
      // lead a suit an opponent is void in while trump is still out.
      const suitCount = {};
      nonTrump.forEach((c) => { suitCount[c.suit] = (suitCount[c.suit] || 0) + 1; });
      const safe = nonTrump.filter((c) => !(oppVoid(c.suit) && trumpOut > 0));
      const pool = safe.length ? safe : nonTrump;
      return pool.slice().sort((a, b) =>
        (suitCount[b.suit] - suitCount[a.suit]) || (a.rank - b.rank))[0];
    }
    return sorted[0]; // only trump left: lead low trump
  }
  const currentWinner = trickWinnerSeat(trick, trump);
  const partnerWinning = currentWinner === partnerSeat;
  const winning = legal.filter((c) => trickWinnerSeat([...trick, { seat, card: c }], trump) === seat)
    .sort((x, y) => x.rank - y.rank);
  if (partnerWinning) {
    // NEVER over-trump / overtake partner. One exception in spirit:
    // third hand, partner's winner is low and beatable, opponent still
    // to play — secure it by following suit HIGH (highest under the
    // ace, so the ace stays boss), forcing their ace/trump out.
    const winCard = trick.find((p) => p.seat === partnerSeat).card;
    const oppYetToPlay = trick.length < 3;
    const led = trick[0].card.suit;
    const follow = legal.filter((c) => c.suit === led && c.suit !== trump)
      .sort((a, b) => a.rank - b.rank);
    if (oppYetToPlay && winCard.suit === led && winCard.suit !== trump &&
        !isBoss(winCard) && follow.length &&
        follow[follow.length - 1].rank > winCard.rank) {
      const underAce = follow.filter((c) => c.rank < 14);
      const secure = underAce.length ? underAce[underAce.length - 1]
        : follow[follow.length - 1];
      if (secure.rank >= 11) return secure; // only secure with an honour
    }
    return lowDiscard();
  }
  if (winning.length) {
    const cheapest = winning[0];
    // Second seat, partner still to play last: don't burn trump or an
    // honour (not even trump over their ace) — partner may win it
    // cheaper, and our trump/honour stays for a trick that needs it.
    if (trick.length === 1 && (cheapest.suit === trump || cheapest.rank >= 13))
      return lowDiscard();
    // Cutting in: don't waste a high trump on a low winner while an
    // opponent still plays after us (they may over-trump anyway).
    if (cheapest.suit === trump && cheapest.rank >= 12 && trick.length < 3) {
      const winCard = trick.find((p) => p.seat === currentWinner).card;
      if (winCard.rank <= 10) return lowDiscard();
    }
    return cheapest; // win as cheaply as possible (cut cheap)
  }
  return lowDiscard(); // can't win: slough trash, keep trump/honours
}

function maybeBotAct(table) {
  clearTimeout(table.botTimer);
  let actor = null;
  if (table.status === 'trump') actor = table.trumpChooserSeat;
  else if (table.status === 'bid' || table.status === 'playing') actor = table.turnSeat;
  if (table.gameType==='teenpatti' && table.tp && table.tp.sideshow)
    actor = table.tp.sideshow.to;
  if (actor == null) return;
  const s = table.seats[actor];
  if (!actorIsBotControlled(table, actor)) return; // v77 incl. temp-bot
  // Seep opening (bid, then bidder's first play): hold longer so the
  // 4 dealt floor cards stay visible before the bot touches them.
  const isSeepOpening = table.gameType === 'seep' &&
    (table.status === 'bid' || (table.status === 'playing' && table.seepFirstPlay));
  const delay = isSeepOpening ? Math.max(botDelayMs(), SEEP_OPENING_DELAY_MS) : botDelayMs(); // v62
  table.botTimer = setTimeout(() => {
    // v77: reconnected during the bot's think time -> human is back
    // in control, bot must not play their card. Arm their timers.
    if (!actorIsBotControlled(table, actor)) {
      armTurnTimer(table); armTrumpTimer(table); return;
    }
    const level = cleanBotLevel(table.botLevel);
    if (table.status === 'trump' && table.trumpChooserSeat === actor) {
      doChooseTrump(table, actor, botChooseTrump(table.seats[actor].hand.slice(0, table.seats[actor].revealed || 0), level));
    } else if (table.status === 'bid' && table.turnSeat === actor) {
      doChooseBid(table, actor, botChooseBid(table, actor, level));
    } else if (table.gameType==='teenpatti' && table.status==='playing' &&
        (table.turnSeat===actor || (table.tp && table.tp.sideshow && table.tp.sideshow.to===actor))) {
      let act=botTeenPattiAction(table, actor, level);
      let err=doTeenPattiAction(table, actor, act);
      if (err) err=doTeenPattiAction(table, actor, 'pack');
      // 'see' keeps the turn: act again shortly.
      if (!err && act==='see') maybeBotAct(table);
    } else if (table.status === 'playing' && table.turnSeat === actor) {
      let err;
      if (table.gameType === 'seep') { const m=botChooseSeepCard(table,actor,level); err=doPlayCard(table, actor, m.card, m.sel); }
      else if (table.gameType === 'teen325') err=doPlayCard(table, actor, botChoose325Card(table, actor, level));
      else if (table.gameType === 'bhabhi') err=doPlayCard(table, actor, botChooseBhabhiCard(table, actor, level));
      else err=doPlayCard(table, actor, botChooseCard(table, actor, level));
      if (err) {
        // Safety net: a bot move must never stall the table — fall back
        // to the first card the server accepts.
        for (const c of table.seats[actor].hand.slice()) {
          if (!doPlayCard(table, actor, c, table.gameType==='seep'?{}:undefined)) break;
        }
      }
    }
  }, delay);
}

// ---------- Socket handling ----------

function seatOf(socket) {
  const { code, seat } = socket.data || {};
  if (!code || seat == null) return { table: null, seat: null };
  const table = tables.get(code);
  if (!table) return { table: null, seat: null };
  // v82 anti-spoof: identity comes only from server-side socket.data
  // (client-sent seat fields are never read), and this socket must
  // still be the seat's live socket — a replaced/stale socket (seat
  // reclaimed on another device) can no longer act for the seat.
  const s = table.seats[seat];
  if (!s || s.isBot || s.socketId !== socket.id)
    return { table: null, seat: null };
  return { table, seat };
}

// Spectator identity for this socket, if it is watching a table.
function spectatorOf(socket) {
  const code = socket.data && socket.data.spectateCode;
  if (!code) return { table: null, spectator: null };
  const table = tables.get(code);
  if (!table || !table.spectators) return { table: null, spectator: null };
  return { table, spectator: table.spectators.get(socket.id) || null };
}

function leaveSpectating(socket) {
  const { table } = spectatorOf(socket);
  if (socket.data) socket.data.spectateCode = null;
  if (table && table.spectators && table.spectators.delete(socket.id)) broadcast(table);
}

// If the host seat is empty, a bot, or disconnected, hand host to the next
// connected human (wrapping around) so the match can always continue —
// next hand, rematch, and lobby controls never wait on a dead phone.
// A host who reconnects later stays a regular player; the HOST badge in
// state shows everyone who is host now.
function promoteHostIfNeeded(table) {
  const host = table.seats[table.hostSeat];
  if (host && !host.isBot && host.connected) return;
  const n = tableSeatCount(table);
  for (let step = 1; step <= n; step++) {
    const i = (table.hostSeat + step) % n;
    const s = table.seats[i];
    if (s && !s.isBot && s.connected) { table.hostSeat = i; return; }
  }
}

// Detach this socket from whatever table it is currently seated at.
// Lobby: the seat is vacated. Mid-game: the seat is kept (marked offline)
// so the player can rejoin it later, exactly like a disconnect. Either way
// the socket stops receiving that table's state/chat, and host is promoted
// if needed. Used by leaveTable and before create/join so a socket is
// never seated at two tables at once.
function leaveCurrentSeat(socket, opts) {
  leaveSpectating(socket);
  const { table, seat } = seatOf(socket);
  socket.data.code = null;
  socket.data.seat = null;
  if (!table || seat == null) return;
  const s = table.seats[seat];
  if (s && s.socketId === socket.id) {
    if (opts && opts.immediateForfeit) {
      // v56 explicit Leave: seat forfeits now (penalty queued by the
      // leaveTable handler), no saved-code rejoin afterwards.
      s.connected = false; s.socketId = null;
      forfeitSeat(table, seat, { noPenalty: true });
      return;
    }
    if (table.status === 'lobby') {
      // Intentional switch (create/join/findMatch): vacate now. Only a
      // real socket disconnect holds the lobby seat for auto-rejoin.
      table.seats[seat] = null;
    } else {
      s.connected = false;
      s.ready = false; // v84 offline is not ready
      s.disconnectedAt = Date.now(); // v78 60s free BOT cover starts
      s.socketId = null;
      armReconnectGrace(table, seat);
    }
    if (table.voiceMembers.delete(seat)) broadcastVoiceState(table);
    promoteHostIfNeeded(table);
    broadcast(table);
    armTurnTimer(table); armTrumpTimer(table); maybeBotAct(table); // v77
  }
}

io.on('connection', (socket) => {
  // v83: server issues / resumes the economy session. Any balance or
  // free-rename claim in `data` is ignored, except the downgrade-only
  // legacy flag (already-used free rename) on a brand-new session.
  socket.on('sessionHello', (data, ack) => {
    let found = getSession(data && data.sessionToken);
    if (!found)
      found = issueSession(!!(data && data.legacyFreeRenameUsed));
    socket.data.sessionToken = found.token;
    ack && ack({ ok: true, sessionToken: found.token,
      economy: economyOf(found.sess), quest: questOf(found.sess) });
  });
  // v83: profile rename when NOT seated (seated renames go through
  // renameSeat, same server charge). Validates + charges server-side;
  // ack carries the authoritative economy for the client to sync.
  socket.on('profileRename', (data, ack) => {
    const found = getSession((data && data.sessionToken) ||
      socket.data.sessionToken);
    if (!found) return ack && ack({ error:
      'Session expired — reconnect and try again.' });
    const name = cleanName(data && data.name);
    if (!name || name.length < 2)
      return ack && ack({ error: 'Name must be at least 2 characters.',
        economy: economyOf(found.sess) });
    const err = chargeRename(found.sess, data && data.spend);
    if (err) return ack && ack({ error: err,
      economy: economyOf(found.sess) });
    ack && ack({ ok: true, name, economy: economyOf(found.sess) });
  });
  // TEST ONLY (CP_TEST_GRANT_TOKENS=1, never set in production):
  // lets tests exercise token deduction. No production grant path.
  if (TEST_GRANT_TOKENS) socket.on('testGrantToken', (data, ack) => {
    const found = getSession((data && data.sessionToken) ||
      socket.data.sessionToken);
    if (!found) return ack && ack({ error: 'No session.' });
    found.sess.seasonTokens += 1;
    ack && ack({ ok: true, economy: economyOf(found.sess) });
  });
  // v94: payment status is server-reported; keys are never exposed,
  // only whether checkout could ever be configured. live stays
  // false until webhook-verified grants are implemented.
  socket.on('paymentStatus', (_data, ack) => {
    ack && ack({ ok: true, live: false, configured: paymentsConfigured(),
      products: Object.keys(PAYMENT_PRODUCTS).map((id) =>
        ({ id, label: PAYMENT_PRODUCTS[id].label,
           priceCents: PAYMENT_PRODUCTS[id].priceCents })) });
  });
  socket.on('createCheckout', (data, ack) => {
    const product = PAYMENT_PRODUCTS[data && data.productId];
    const found = getSession((data && data.sessionToken) ||
      socket.data.sessionToken);
    if (!product)
      return ack && ack({ ok: false, code: 'unknown_product',
        error: 'Unknown item — nothing was charged.',
        economy: found ? economyOf(found.sess) : null });
    // Not live: no session created, no charge, no grant. Economy is
    // returned unchanged so the client mirror stays honest.
    return ack && ack({ ok: false, code: 'payments_not_live',
      error: 'Payments are not live yet — nothing was charged and nothing was granted.',
      economy: found ? economyOf(found.sess) : null });
  });
  socket.on('createTable', (data, ack) => {
    const name = cleanName(data && data.name);
    if (!name) return ack && ack({ error: 'Enter your name.' });
    leaveCurrentSeat(socket); // never seated at two tables at once
    markOnline(socket, data && data.playerId);
    const table = newTable(name, data && data.rules, cleanAvatar(data && data.avatar), data && data.gameType, data && data.botLevel, data && data.visibility, data && data.look, data && data.region, data && data.playerId, data && (data.maxPlayers != null ? data.maxPlayers : (data.rules && data.rules.maxPlayers)));
    table.seats[0].socketId = socket.id;
    table.seats[0].connected = true;
    table.joinedAt[0] = Date.now();
    deliverPenalties(socket, name);
    socket.data.code = table.code;
    socket.data.seat = 0;
    ack && ack({ ok: true, code: table.code, seat: 0, gameType: table.gameType, visibility: table.visibility, seatCount: tableSeatCount(table), maxPlayers: tableSeatCount(table) });
    broadcast(table);
  });

  // v56/v78: client auto-rejoins on load/reconnect iff the saved seat
  // is still live AND inside the 60s grace (free), or PENDING_BUYBACK
  // (joinTable then answers buybackRequired -> modal). Finished /
  // foreign seats answer inactive so the client clears its code.
  socket.on('checkTable', (data, ack) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const name = cleanName(data && data.name);
    const playerId = cleanPlayerId(data && data.playerId);
    const table = tables.get(code);
    const live = table && ['lobby', 'dealing', 'trump', 'bid', 'playing', 'handEnd']
      .includes(table.status);
    const seatIdx = (live && name) ? table.seats.findIndex(
      (s) => s && !s.isBot && s.name.toLowerCase() === name.toLowerCase()) : -1;
    const seat = seatIdx >= 0 ? table.seats[seatIdx] : null;
    const deviceOk = !seat || !seat.playerId || !playerId ||
      seat.playerId === playerId;
    const buyback = !!(seat && deviceOk && seatNeedsBuyback(table, seat));
    const active = !!(seat && deviceOk && (seatWithinGrace(seat) || buyback));
    ack && ack({ ok: true, active, buybackRequired: buyback,
      feeTokens: BUYBACK_FEE_TOKENS, penalty: ABANDON_PENALTY,
      code: table ? table.code : code,
      gameType: table ? table.gameType : null,
      status: table ? table.status : null,
      reconnectGraceMs: RECONNECT_GRACE_MS,
      graceDeadline: (seat && !seat.connected && seat.disconnectedAt)
        ? seat.disconnectedAt + RECONNECT_GRACE_MS : null });
  });

  socket.on('joinTable', (data, ack) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const name = cleanName(data && data.name);
    const playerId = markOnline(socket, data && data.playerId);
    const table = tables.get(code);
    if (!table) return ack && ack({ error: 'Table not found. Check the code.' });
    // v73: no name = temporary guest (invite link / manual code).
    // Seat is assigned below as Player N; rename via renameSeat.
    // v56: penalties delivered only on a successful seat (below), so a
    // rejected late rejoin cannot swallow the -40.

    // Rejoin: same name reclaims the seat (reconnect-and-resume).
    const findExisting = () => {
      if (name) {
        const byName = table.seats.findIndex(
          (s) => s && !s.isBot && s.name.toLowerCase() === name.toLowerCase());
        if (byName !== -1) return byName;
      }
      // Same device reclaiming its seat (guest refresh / invite re-tap).
      if (playerId) return table.seats.findIndex(
        (s) => s && !s.isBot && s.playerId && s.playerId === playerId);
      return -1;
    };
    let existing = findExisting();

    // v78: past the 60s grace in a started match the seat is
    // PENDING_BUYBACK — never restored free, never forfeited yet.
    // Answer buybackRequired so the client shows the landscape modal
    // (Pay 1 Season Token & Rejoin / Leave −40 at match end).
    if (existing !== -1 && seatNeedsBuyback(table, table.seats[existing])) {
      const bs = table.seats[existing];
      if (bs.playerId && playerId && bs.playerId !== playerId)
        return ack && ack({ error: 'That seat belongs to another device. Join with your own name.' });
      enterBuyback(table, existing); // covers timer race
      return ack && ack({ ok: false, buybackRequired: true, code,
        seat: existing, name: bs.name, gameType: table.gameType,
        feeTokens: BUYBACK_FEE_TOKENS, penalty: ABANDON_PENALTY });
    }
    if (existing !== -1 && !seatWithinGrace(table.seats[existing])) {
      // Lobby (or finished match) past grace: v56 forfeit stands.
      forfeitSeat(table, existing); // vacate; fresh lobby join below
      existing = -1;
      if (table.status !== 'lobby')
        return ack && ack({ error: 'That match already ended.' });
    }
    // Validate before leaving any current table, so a failed join never
    // costs the player the seat they already have.
    if (existing === -1 && table.status !== 'lobby') {
      return ack && ack({ error: 'This game already started. Seated players can rejoin with the same name.' });
    }
    if (existing === -1 && activeSeatIdx(table).every((i) => table.seats[i]) && socket.data.code !== code) {
      return ack && ack({ error: 'This table is full.' });
    }
    // v46 seat security: a seat bound to a device id can only be
    // reclaimed from that device (name alone no longer hijacks it).
    if (existing !== -1 && table.seats[existing].playerId && playerId &&
        table.seats[existing].playerId !== playerId) {
      return ack && ack({ error: 'That seat belongs to another device. Join with your own name.' });
    }
    // v46 public fairness: no same-club opponents via public list join.
    if (existing === -1 && table.visibility === 'public' && playerId) {
      const emptySeat = activeSeatIdx(table).find((i) => !table.seats[i]);
      if (emptySeat !== undefined && clubSeatConflict(table, playerId, emptySeat)) {
        return ack && ack({ error: 'A clubmate is at this public table — clubmates only play as partners in Quick Match. Use a private table together.' });
      }
    }

    // Leave the previous table first (unless this is a same-seat rejoin),
    // so this socket stops receiving the old table's state and chat.
    if (!(socket.data.code === code && socket.data.seat === existing && existing !== -1)) {
      leaveCurrentSeat(socket);
      existing = findExisting(); // leaving may have freed/changed seats here
    }

    if (existing !== -1) {
      const s = table.seats[existing];
      if (s.socketId && s.socketId !== socket.id) {
        const old = io.sockets.sockets.get(s.socketId);
        if (old) old.disconnect(true);
      }
      s.socketId = socket.id;
      s.connected = true;
      s.disconnectedAt = null;
      s.requiresBuyback = false; s.leftBuyback = false; // v78
      if (s.graceTimer) { clearTimeout(s.graceTimer); s.graceTimer = null; } // v56
      const av = cleanAvatar(data && data.avatar);
      if (av) s.avatar = av;
      if (data && data.look) s.look = cleanLook(data.look);
      if (data && data.region) s.region = cleanRegion(data.region);
      if (!s.playerId && playerId) s.playerId = playerId;
      socket.data.code = code;
      socket.data.seat = existing;
      deliverPenalties(socket, s.name);
      promoteHostIfNeeded(table); // e.g. host left the lobby while all were offline
      ack && ack({ ok: true, code, seat: existing, rejoined: true,
        name: s.name, guest: /^Player \d+$/.test(s.name), gameType: table.gameType });
      broadcast(table);
      // v77: control back to the human; maybeBotAct clears any
      // pending temp-bot move for their seat.
      armTurnTimer(table); armTrumpTimer(table); maybeBotAct(table);
      return;
    }

    const empty = activeSeatIdx(table).find((i) => !table.seats[i]);
    if (empty === undefined || empty === -1) return ack && ack({ error: 'This table is full.' });
    let seatName = name;
    if (!seatName) { // v73 guest: Player 2/3/4 by seat, kept unique
      let n = empty + 1;
      while (table.seats.some((x) => x && !x.isBot &&
          x.name.toLowerCase() === ('player ' + n))) n++;
      seatName = 'Player ' + n;
    }
    table.seats[empty] = makeSeat(seatName, false, cleanAvatar(data && data.avatar), null, data && data.look, data && data.region, null, playerId);
    table.seats[empty].socketId = socket.id;
    table.seats[empty].connected = true;
    table.joinedAt[empty] = Date.now();
    deliverPenalties(socket, seatName);
    socket.data.code = code;
    socket.data.seat = empty;
    promoteHostIfNeeded(table);
    ack && ack({ ok: true, code, seat: empty, name: seatName,
      guest: !name, gameType: table.gameType });
    broadcast(table);
  });

  // v78 buyback, v83 server economy: explicit pay event only, and
  // the SERVER session must actually hold the token — client-claimed
  // balances (payToken / seasonTokens in data) are ignored. Server
  // deducts from its own record; ack carries the synced economy.
  socket.on('payAndRejoin', (data, ack) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const name = cleanName(data && data.name);
    const playerId = cleanPlayerId(data && data.playerId);
    const table = tables.get(code);
    if (!table || table.status === 'matchEnd')
      return ack && ack({ error: 'Match already ended.' });
    const seatIdx = table.seats.findIndex((x) => x && !x.isBot &&
      ((name && x.name.toLowerCase() === name.toLowerCase()) ||
       (playerId && x.playerId && x.playerId === playerId)));
    const s = seatIdx >= 0 ? table.seats[seatIdx] : null;
    if (!s) return ack && ack({ error: 'Seat not found.' });
    if (s.playerId && playerId && s.playerId !== playerId)
      return ack && ack({ error: 'That seat belongs to another device.' });
    if (!seatNeedsBuyback(table, s))
      return ack && ack({ error: 'No buyback needed — rejoin normally.' });
    const found = getSession((data && data.sessionToken) ||
      socket.data.sessionToken);
    if (!found) return ack && ack({ error:
      'Session expired — reconnect and try again.' });
    if (found.sess.seasonTokens < BUYBACK_FEE_TOKENS)
      return ack && ack({ error: 'Not enough Season Tokens (' +
        found.sess.seasonTokens + ') — token payments are not live yet.',
        economy: economyOf(found.sess) });
    found.sess.seasonTokens -= BUYBACK_FEE_TOKENS; // server-side deduction
    socket.data.sessionToken = found.token;
    enterBuyback(table, seatIdx);
    leaveCurrentSeat(socket);
    if (s.socketId && s.socketId !== socket.id) {
      const old = io.sockets.sockets.get(s.socketId);
      if (old) old.disconnect(true);
    }
    s.socketId = socket.id; s.connected = true; s.disconnectedAt = null;
    s.requiresBuyback = false; s.leftBuyback = false;
    if (s.graceTimer) { clearTimeout(s.graceTimer); s.graceTimer = null; }
    if (!s.playerId && playerId) s.playerId = playerId;
    socket.data.code = code; socket.data.seat = seatIdx;
    deliverPenalties(socket, s.name);
    promoteHostIfNeeded(table);
    ack && ack({ ok: true, code, seat: seatIdx, rejoined: true,
      paidToken: true, feeTokens: BUYBACK_FEE_TOKENS, name: s.name,
      economy: economyOf(found.sess), gameType: table.gameType });
    table.notice = s.name + ' paid 1 Season Token and rejoined.';
    broadcast(table);
    armTurnTimer(table); armTrumpTimer(table); maybeBotAct(table);
  });

  // v78 Leave choice in buyback modal: seat stays BOT-reserved, -40
  // still applies ONLY at match end if they never return (they may
  // still come back and pay before then to avoid it).
  socket.on('abandonBuyback', (data, ack) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const name = cleanName(data && data.name);
    const playerId = cleanPlayerId(data && data.playerId);
    const table = tables.get(code);
    const seatIdx = table ? table.seats.findIndex((x) => x && !x.isBot &&
      ((name && x.name.toLowerCase() === name.toLowerCase()) ||
       (playerId && x.playerId && x.playerId === playerId))) : -1;
    const s = seatIdx >= 0 ? table.seats[seatIdx] : null;
    if (s && seatNeedsBuyback(table, s)) {
      enterBuyback(table, seatIdx);
      s.leftBuyback = true;
      broadcast(table);
    }
    ack && ack({ ok: true, penalty: ABANDON_PENALTY, appliesAtMatchEnd: true });
  });

  // v73 seat rename, v83 server economy: Profile-only flow, own seat
  // only, never mid-hand, and the free/token charge is validated +
  // deducted server-side (client claims ignored). All checks run
  // BEFORE charging so a rejected rename never costs anything.
  socket.on('renameSeat', (data, ack) => {
    const { table, seat: seatIdx } = seatOf(socket); // v82 ownership-checked
    if (!table || seatIdx == null || !table.seats[seatIdx] ||
        table.seats[seatIdx].isBot)
      return ack && ack({ error: 'You are not seated at a table.' });
    if (!['lobby', 'handEnd', 'matchEnd'].includes(table.status))
      return ack && ack({ error: 'Rename between hands, not during play.' });
    const name = cleanName(data && data.name);
    if (!name || name.length < 2)
      return ack && ack({ error: 'Name must be at least 2 characters.' });
    if (table.seats.some((x, i) => x && !x.isBot && i !== seatIdx &&
        x.name.toLowerCase() === name.toLowerCase()))
      return ack && ack({ error: 'That name is taken at this table.' });
    const found = getSession((data && data.sessionToken) ||
      socket.data.sessionToken);
    if (!found) return ack && ack({ error:
      'Session expired — reconnect and try again.' });
    const err = chargeRename(found.sess, data && data.spend);
    if (err) return ack && ack({ error: err,
      economy: economyOf(found.sess) });
    table.seats[seatIdx].name = name;
    ack && ack({ ok: true, name, economy: economyOf(found.sess) });
    broadcast(table);
  });

  // Public matchmaking (real humans, no fake players): join the
  // most-filled public lobby for this game with an open seat; if none,
  // create a public table and wait there for others to find it.
  socket.on('findMatch', (data, ack) => {
    const name = cleanName(data && data.name);
    if (!name) return ack && ack({ error: 'Enter your name.' });
    const playerId = markOnline(socket, data && data.playerId);
    const gameType = cleanGameType(data && data.gameType);
    const candidates = [...tables.values()]
      .filter((t) => t.visibility === 'public' && t.gameType === gameType &&
        t.status === 'lobby' && activeSeatIdx(t).some((i) => !t.seats[i]) &&
        // not a table we already sit at / a name already seated there
        !(socket.data.code === t.code) &&
        !t.seats.some((x) => x && !x.isBot && x.name.toLowerCase() === name.toLowerCase()) &&
        // v46: never seat clubmates as opponents in public Quick Match
        // (partner seat opposite a clubmate is fine in Court/Seep).
        activeSeatIdx(t).some((i) => !t.seats[i] && !clubSeatConflict(t, playerId, i)))
      .sort((a, b) => (b.seats.filter(Boolean).length - a.seats.filter(Boolean).length) ||
        (a.createdAt - b.createdAt));
    leaveCurrentSeat(socket);
    if (candidates.length) {
      const table = candidates[0];
      const empty = activeSeatIdx(table).find((i) => !table.seats[i] &&
        !clubSeatConflict(table, playerId, i));
      table.seats[empty] = makeSeat(name, false, cleanAvatar(data && data.avatar), null, data && data.look, data && data.region, null, playerId);
      table.seats[empty].socketId = socket.id;
      table.seats[empty].connected = true;
      socket.data.code = table.code;
      socket.data.seat = empty;
      promoteHostIfNeeded(table);
      ack && ack({ ok: true, code: table.code, seat: empty, gameType, visibility: 'public', matched: true });
      broadcast(table);
      return;
    }
    const table = newTable(name, data && data.rules, cleanAvatar(data && data.avatar),
      gameType, data && data.botLevel, 'public', data && data.look, data && data.region, playerId, data && (data.maxPlayers != null ? data.maxPlayers : (data.rules && data.rules.maxPlayers)));
    table.seats[0].socketId = socket.id;
    table.seats[0].connected = true;
    table.joinedAt[0] = Date.now();
    deliverPenalties(socket, name);
    socket.data.code = table.code;
    socket.data.seat = 0;
    ack && ack({ ok: true, code: table.code, seat: 0, gameType, visibility: 'public', matched: false, waiting: true });
    broadcast(table);
  });

  // v22 Leagues leaderboard: submit/update YOUR entry (device id key,
  // so re-submitting updates one row, never duplicates). Real only.
  socket.on('submitScore', (data, ack) => {
    const name = cleanName(data && data.name);
    if (!name) return ack && ack({ error: 'Enter your name.' });
    let id = String((data && data.id) || '').trim();
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) id = 'name:' + name.toLowerCase();
    const entry = { id, name, region: cleanRegion(data && data.region),
      points: cleanScoreNum(data && data.points),
      wins: cleanScoreNum(data && data.wins),
      losses: cleanScoreNum(data && data.losses), updatedAt: Date.now() };
    leaderboard.set(id, entry);
    const saved = saveLeaderboard();
    const rankIn = (filter) => boardRows(filter, id, 100000)
      .findIndex((r) => r.you) + 1;
    ack && ack({ ok: true, saved, league: leagueOf(entry.points).name,
      rankWorld: rankIn(() => true),
      rankRegion: entry.region ? rankIn((e) => e.region === entry.region) : 0,
      totalPlayers: leaderboard.size });
  });

  socket.on('getLeaderboard', (data, ack) => {
    const myId = String((data && data.id) || '').trim();
    const region = cleanRegion(data && data.region);
    const lg = leagueOf(cleanScoreNum(data && data.points));
    ack && ack({ ok: true, totalPlayers: leaderboard.size,
      league: lg.name,
      world: boardRows(() => true, myId),
      region: region ? boardRows((e) => e.region === region, myId) : [],
      leagueBoard: boardRows((e) => e.points >= lg.min && e.points <= lg.max, myId),
      regions: regionTotals().slice(0, 8) });
  });

  socket.on('listPublicTables', (data, ack) => {
    const gameType = GAME_TYPES.includes(data && data.gameType) ? data.gameType : null;
    ack && ack({ ok: true, tables: publicTableList(gameType) });
  });

  // Spectator mode: watch any table by code (private code = invite to
  // watch; public tables are listed). No seat, no hidden hands, no play.
  socket.on('spectateTable', (data, ack) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const name = cleanName(data && data.name) || 'Watcher';
    const table = tables.get(code);
    if (!table) return ack && ack({ error: 'Table not found. Check the code.' });
    if (socket.data.code === code && socket.data.seat != null) {
      return ack && ack({ error: 'You are already playing at this table.' });
    }
    leaveCurrentSeat(socket);
    if (!table.spectators) table.spectators = new Map();
    table.spectators.set(socket.id, { name, avatar: cleanAvatar(data && data.avatar), socketId: socket.id });
    socket.data.spectateCode = code;
    ack && ack({ ok: true, code, spectator: true, gameType: table.gameType, visibility: table.visibility });
    broadcast(table);
  });


  // ===== v46 Clubs / Mandli =====
  socket.on('clubHello', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const mine = clubOfPlayer(id);
    ack && ack({ ok: true, club: mine ? clubDetail(mine, id) : null,
      board: clubBoard(id), weekKey: weekKeyOf() });
  });
  socket.on('clubList', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const mine = clubOfPlayer(id);
    ack && ack({ ok: true, club: mine ? clubDetail(mine, id) : null,
      board: clubBoard(id), weekKey: weekKeyOf() });
  });
  socket.on('clubCreate', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const name = cleanName(data && data.name);
    const clubName = String((data && data.clubName) || '').trim().replace(/\s+/g, ' ').slice(0, 28);
    const tag = String((data && data.tag) || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    if (!id || !name) return ack && ack({ error: 'Set your name first.' });
    if (clubName.length < 3) return ack && ack({ error: 'Club name needs 3+ letters.' });
    if (tag.length < 3) return ack && ack({ error: 'Tag needs 3-4 letters/numbers.' });
    if (clubOfPlayer(id)) return ack && ack({ error: 'Leave your current club first.' });
    if ([...clubs.values()].some((c) => c.tag === tag))
      return ack && ack({ error: 'That tag is taken — pick another.' });
    if ([...clubs.values()].some((c) => c.name.toLowerCase() === clubName.toLowerCase()))
      return ack && ack({ error: 'That club name is taken.' });
    const club = { id: 'club-' + Date.now().toString(36) + '-' +
        Math.random().toString(36).slice(2, 8),
      name: clubName, tag, region: cleanRegion(data && data.region),
      open: !(data && data.open === false), ownerId: id, createdAt: Date.now(),
      members: [{ id, name, joinedAt: Date.now(), weekKey: weekKeyOf(),
        weeklyPoints: 0, weeklyWins: 0 }],
      requests: [], chat: [] };
    clubs.set(club.id, club); saveClubs();
    ack && ack({ ok: true, club: clubDetail(club, id), board: clubBoard(id) });
  });
  socket.on('clubJoin', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const name = cleanName(data && data.name);
    const club = clubs.get(String((data && data.clubId) || ''));
    if (!id || !name) return ack && ack({ error: 'Set your name first.' });
    if (!club) return ack && ack({ error: 'Club not found.' });
    if (clubOfPlayer(id)) return ack && ack({ error: 'Leave your current club first.' });
    if (club.members.length >= CLUB_CAP) return ack && ack({ error: 'Club is full (30).' });
    if (!club.open) {
      club.requests = club.requests || [];
      if (!club.requests.some((r) => r.id === id))
        club.requests.push({ id, name, ts: Date.now() });
      saveClubs();
      return ack && ack({ ok: true, requested: true, board: clubBoard(id),
        club: null, message: 'Request sent — club owner must accept.' });
    }
    club.members.push({ id, name, joinedAt: Date.now(), weekKey: weekKeyOf(),
      weeklyPoints: 0, weeklyWins: 0 });
    saveClubs();
    pushClubChat(club, { name: null, system: true,
      text: name + ' joined the club 🎉', ts: Date.now() });
    ack && ack({ ok: true, club: clubDetail(club, id), board: clubBoard(id) });
  });
  socket.on('clubLeave', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const club = clubOfPlayer(id);
    if (!club) return ack && ack({ ok: true, club: null, board: clubBoard(id) });
    const me = club.members.find((m) => m.id === id);
    club.members = club.members.filter((m) => m.id !== id);
    if (!club.members.length) clubs.delete(club.id);
    else if (club.ownerId === id) club.ownerId = club.members[0].id;
    saveClubs();
    if (clubs.has(club.id)) pushClubChat(club, { name: null, system: true,
      text: (me ? me.name : 'A member') + ' left the club.', ts: Date.now() });
    ack && ack({ ok: true, club: null, board: clubBoard(id) });
  });
  socket.on('clubRequestDecide', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const club = clubOfPlayer(id);
    if (!club || club.ownerId !== id) return ack && ack({ error: 'Only the club owner decides.' });
    const reqId = String((data && data.requestId) || '');
    const req = (club.requests || []).find((r) => r.id === reqId);
    club.requests = (club.requests || []).filter((r) => r.id !== reqId);
    if (req && data && data.accept) {
      if (club.members.length >= CLUB_CAP) { saveClubs();
        return ack && ack({ error: 'Club is full (30).' }); }
      if (clubOfPlayer(req.id)) { saveClubs();
        return ack && ack({ error: 'They already joined another club.' }); }
      club.members.push({ id: req.id, name: req.name, joinedAt: Date.now(),
        weekKey: weekKeyOf(), weeklyPoints: 0, weeklyWins: 0 });
      saveClubs();
      pushClubChat(club, { name: null, system: true,
        text: req.name + ' joined the club 🎉', ts: Date.now() });
    } else saveClubs();
    ack && ack({ ok: true, club: clubDetail(club, id), board: clubBoard(id) });
  });
  socket.on('clubChat', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const club = clubOfPlayer(id);
    if (!club) return ack && ack({ error: 'Join a club first.' });
    const text = String((data && data.text) || '').trim().slice(0, CHAT_TEXT_MAX);
    if (!text) return ack && ack({ error: 'Type a message first.' });
    if (!clubChatRateOk(id))
      return ack && ack({ error: 'Slow down — too many Mandli messages. Wait a few seconds.' });
    const me = club.members.find((m) => m.id === id);
    const msg = { name: me ? me.name : cleanName(data && data.name), text, ts: Date.now() };
    pushClubChat(club, msg); saveClubs();
    ack && ack({ ok: true });
  });
  // v86: host broadcasts a Join Table card to ONLINE clubmates.
  // Host-only, private-table lobby only, open seat required, 30s
  // cooldown. The lounge keeps the invite card in chat history;
  // online members also get a clubTableInvite pop-up card.
  // Reached count = real online members (excluding host), never
  // invented. Invite goes to the host's own club only.
  socket.on('clubInvite', (data, ack) => {
    const id = markOnline(socket, data && data.playerId);
    const club = clubOfPlayer(id);
    if (!club) return ack && ack({ error: 'Join a club first.' });
    const { table, seat } = seatOf(socket);
    if (!table || seat == null || table.visibility !== 'private')
      return ack && ack({ error: 'Create a private table first, then invite.' });
    if (seat !== table.hostSeat)
      return ack && ack({ error: 'Only the host can invite the Mandli.' });
    if (table.status !== 'lobby')
      return ack && ack({ error: 'Invite from the lobby, before the game starts.' });
    const seatCount = tableSeatCount(table);
    const filled = activeSeatIdx(table).filter((i) => table.seats[i]).length;
    const openSeats = seatCount - filled;
    if (openSeats < 1)
      return ack && ack({ error: 'Table is full — no open seat to invite to.' });
    const now = Date.now();
    const last = clubInviteLast.get(id) || 0;
    if (now - last < CLUB_INVITE_COOLDOWN_MS) {
      const wait = Math.ceil((CLUB_INVITE_COOLDOWN_MS - (now - last)) / 1000);
      return ack && ack({ error: 'Mandli already invited — wait ' + wait + 's to invite again.' });
    }
    clubInviteLast.set(id, now);
    if (clubInviteLast.size > 5000)
      clubInviteLast.delete(clubInviteLast.keys().next().value);
    const me = club.members.find((m) => m.id === id);
    const hostName = me ? me.name : 'Clubmate';
    const msg = { name: hostName, system: false, invite: true,
      code: table.code, gameType: table.gameType,
      clubTag: club.tag, clubName: club.name,
      filled, seatCount, openSeats,
      text: '🎴 ' + hostName + ' opened a private ' + table.gameType +
        ' table (' + filled + '/' + seatCount + ') — tap Join Table! Code ' + table.code,
      ts: now };
    pushClubChat(club, msg); saveClubs();
    const mates = onlineClubmates(club, id);
    const card = { clubId: club.id, clubName: club.name, clubTag: club.tag,
      hostName, code: table.code, gameType: table.gameType,
      filled, seatCount, openSeats, ts: now };
    mates.forEach((m) => {
      const set = onlinePlayers.get(m.id);
      if (set) set.forEach((sid) => io.to(sid).emit('clubTableInvite', card));
    });
    ack && ack({ ok: true, reached: mates.length, code: table.code,
      openSeats, cooldownMs: CLUB_INVITE_COOLDOWN_MS });
  });

  // v74: Bhabhi host seat selector 3-8 (private + public lobby).
  // Court/Seep fixed 4 — rejected here, never silently resized.
  socket.on('setMaxPlayers', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host can change player count.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Player count can only change in the lobby.' });
    if (table.gameType !== 'bhabhi') return ack && ack({ error: 'Player count is fixed for this game.' });
    const n = cleanMaxPlayers('bhabhi', data && data.maxPlayers);
    if (table.seats.slice(n).some((x) => x && !x.isBot))
      return ack && ack({ error: 'A player is seated there — pick a bigger table or ask them to leave.' });
    table.maxPlayers = n;
    table.seats.length = n;
    for (let i = 0; i < n; i++) if (!(i in table.seats)) table.seats[i] = null;
    table.joinedAt.length = n; table.bhabhiCount.length = n;
    table.tricksWonBySeat.length = n;
    for (let i = 0; i < n; i++) {
      if (table.joinedAt[i] == null) table.joinedAt[i] = 0;
      if (table.bhabhiCount[i] == null) table.bhabhiCount[i] = 0;
      if (table.tricksWonBySeat[i] == null) table.tricksWonBySeat[i] = 0;
    }
    ack && ack({ ok: true, maxPlayers: n, seatCount: n });
    broadcast(table);
  });

  socket.on('fillBots', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host can add bots.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Bots can only be added in the lobby.' });
    if (data && BOT_LEVELS.includes(data.botLevel)) table.botLevel = data.botLevel;
    fillBotsInto(table);
    ack && ack({ ok: true, botLevel: table.botLevel });
    broadcast(table);
  });

  // Host picks beginner/advanced bots in the table lobby (applies to
  // every bot seat; can be changed until the game starts).
  socket.on('setBotLevel', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host can change bot level.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Bot level can only be changed in the lobby.' });
    if (!data || !BOT_LEVELS.includes(data.botLevel)) return ack && ack({ error: 'Pick beginner or advanced.' });
    table.botLevel = data.botLevel;
    table.seats.forEach((s) => { if (s && s.isBot) s.botLevel = table.botLevel; });
    ack && ack({ ok: true, botLevel: table.botLevel });
    broadcast(table);
  });

  socket.on('removeBots', (_data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host can remove bots.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Bots can only be removed in the lobby.' });
    table.seats.forEach((s, i) => { if (s && s.isBot) table.seats[i] = null; });
    table.waitCancelled = false; clearWait(table);
    ack && ack({ ok: true });
    broadcast(table);
  });

  // v84 lobby ready pill: seated connected human toggles own ready.
  // Server-owned real state only — bots/spectators/empty seats can
  // never be marked ready, and ready never starts the game by itself
  // (host still presses Start).
  socket.on('lobbyReady', (_data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table || seat == null) return ack && ack({ error: 'Not at a table.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Ready is lobby-only.' });
    const s = table.seats[seat];
    if (!s || s.isBot || !s.connected) return ack && ack({ error: 'Only a seated player can ready up.' });
    s.ready = !s.ready;
    ack && ack({ ok: true, ready: s.ready });
    broadcast(table);
  });

  socket.on('startGame', (_data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host can start the game.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Game already started.' });
    if (activeSeatIdx(table).some((i) => !table.seats[i])) return ack && ack({ error: 'Need ' + tableSeatCount(table) + ' players (or fill empty seats with bots for a solo test).' });
    ack && ack({ ok: true });
    startTable(table);
  });

  socket.on('chooseTrump', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    const err = doChooseTrump(table, seat, data && data.suit);
    // v93: count only a real human Rang call this server witnessed.
    let quest = null;
    if (!err && table.seats[seat] && !table.seats[seat].isBot) {
      const found = getSession(socket.data.sessionToken);
      if (found) { questOf(found.sess); found.sess.quest.rangCalls++; quest = questOf(found.sess); }
    }
    ack && ack(err ? { error: err } : { ok: true, quest });
  });
  // v93: claim the Rang quest token. Server verifies its OWN count
  // (>=2 today, not yet claimed) and grants into the v83 session.
  socket.on('questClaimRang', (data, ack) => {
    const found = getSession((data && data.sessionToken) ||
      socket.data.sessionToken);
    if (!found) return ack && ack({ error: 'Session expired — reconnect and try again.' });
    const q = questOf(found.sess);
    if (q.rangClaimed)
      return ack && ack({ ok: true, alreadyClaimed: true,
        economy: economyOf(found.sess), quest: q });
    if (q.rangCalls < 2)
      return ack && ack({ error: 'Server verified ' + q.rangCalls +
        '/2 Rang calls today — claim pending.',
        economy: economyOf(found.sess), quest: q });
    found.sess.quest.rangClaimed = true;
    found.sess.seasonTokens += 1; // server-side grant, once/day
    ack && ack({ ok: true, economy: economyOf(found.sess),
      quest: questOf(found.sess) });
  });

  socket.on('playCard', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    const err = doPlayCard(table, seat, data && data.card, data && data.sel);
    ack && ack(err ? { error: err } : { ok: true });
  });

  socket.on('chooseBid', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    const err = doChooseBid(table, seat, data && data.value);
    ack && ack(err ? { error: err } : { ok: true });
  });

  socket.on('teenPattiAction', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    const err = doTeenPattiAction(table, seat, data && data.action);
    ack && ack(err ? { error: err } : { ok: true });
  });

  // ---------- Chat, gifts, voice (social features) ----------

  socket.on('chat', (data, ack) => {
    let { table, seat } = seatOf(socket);
    let spectatorName = null;
    if (!table || seat == null) {
      const sp = spectatorOf(socket);
      if (!sp.table || !sp.spectator) return ack && ack({ error: 'Not at a table.' });
      table = sp.table; seat = null; spectatorName = sp.spectator.name;
    }
    // v45 Quick chat enforcement (server, not client only): during an
    // active hand only the 8 canned phrases + quick emoji pass, so
    // partners cannot signal in text. Lobby / hand over = free chat.
    const QUICK_PHRASES_SRV = { wah:'Wah!', nice:'Nice play!', hurry:'Hurry up!',
      goodgame:'Good game!', wellplayed:'Well played!', oops:'Oops!',
      sorry:'Sorry!', thanks:'Thanks!' };
    const QUICK_EMOJIS_SRV = ['😂', '👍', '🔥', '😱', '🙏'];
    const phraseId = data && QUICK_PHRASES_SRV[data.phraseId] ? data.phraseId : null;
    let text = phraseId ? QUICK_PHRASES_SRV[phraseId]
      : String((data && data.text) || '').trim().slice(0, CHAT_TEXT_MAX);
    if (!text) return ack && ack({ error: 'Type a message first.' });
    const activeHand = ['dealing', 'trump', 'bid', 'playing'].includes(table.status);
    if (table.rules.chat !== 'full' && activeHand && !phraseId &&
        !QUICK_EMOJIS_SRV.includes(text)) {
      return ack && ack({ error: 'Quick phrases only during the hand — free chat in the lobby and after the hand.' });
    }
    const msg = { code: table.code, seat, spectator: !!spectatorName, phraseId,
      name: spectatorName ? ('👁 ' + spectatorName) : table.seats[seat].name, text, ts: Date.now() };
    pushChat(table, msg);
    emitToTable(table, 'chat', msg);
    ack && ack({ ok: true });
  });

  socket.on('gift', (data, ack) => {
    let { table, seat } = seatOf(socket);
    let spectatorName = null;
    if (!table || seat == null) {
      const sp = spectatorOf(socket);
      if (!sp.table || !sp.spectator) return ack && ack({ error: 'Not at a table.' });
      table = sp.table; seat = null; spectatorName = sp.spectator.name;
    }
    const gift = GIFT_CATALOG.find((g) => g.id === (data && data.giftId));
    if (!gift) return ack && ack({ error: 'Unknown gift.' });
    const toSeat = data && data.toSeat;
    if (!Number.isInteger(toSeat) || toSeat < 0 || toSeat >= tableSeatCount(table) || toSeat === seat || !table.seats[toSeat]) {
      return ack && ack({ error: 'Pick another player at the table.' });
    }
    const payload = {
      code: table.code,
      fromSeat: seat,
      fromName: spectatorName ? ('👁 ' + spectatorName) : table.seats[seat].name,
      toSeat,
      toName: table.seats[toSeat].name,
      giftId: gift.id,
      emoji: gift.emoji,
      label: gift.label,
      ts: Date.now(),
    };
    emitToTable(table, 'gift', payload);
    const line = {
      code: table.code, seat: null, name: null, system: true,
      text: `${payload.fromName} sent ${payload.toName} a ${gift.emoji} ${gift.label}`,
      ts: payload.ts,
    };
    pushChat(table, line);
    emitToTable(table, 'chat', line);
    ack && ack({ ok: true });
    if (table.seats[toSeat].isBot) botThankForGift(table, toSeat, seat);
  });

  socket.on('react', (data, ack) => {
    let { table, seat } = seatOf(socket);
    let spectatorName = null;
    if (!table || seat == null) {
      const sp = spectatorOf(socket);
      if (!sp.table || !sp.spectator) return ack && ack({ error: 'Not at a table.' });
      table = sp.table; seat = null; spectatorName = sp.spectator.name;
    }
    const emoji = data && data.emoji;
    const nowR = Date.now(); // v48 spectator/player reaction throttle
    if (spectatorName && socket.data && nowR - (socket.data.lastReactAt||0) < 700)
      return ack && ack({ error: 'Slow down a moment.' });
    if (socket.data) socket.data.lastReactAt = nowR;
    if (!REACT_EMOJIS.includes(emoji)) return ack && ack({ error: 'Unknown reaction.' });
    // Optional target (tap-a-player emoji): still broadcast to ALL seats
    // and written to table chat — aimed, never private.
    let toSeat = null;
    if (data && data.toSeat != null) {
      if (!Number.isInteger(data.toSeat) || data.toSeat < 0 || data.toSeat >= tableSeatCount(table) ||
          data.toSeat === seat || !table.seats[data.toSeat]) {
        return ack && ack({ error: 'Pick another player at the table.' });
      }
      toSeat = data.toSeat;
    }
    const payload = {
      code: table.code, seat, spectator: !!spectatorName,
      name: spectatorName ? ('👁 ' + spectatorName) : table.seats[seat].name, emoji,
      toSeat, toName: toSeat != null ? table.seats[toSeat].name : null,
      ts: Date.now(),
    };
    emitToTable(table, 'react', payload);
    const line = {
      code: table.code, seat: null, name: null, system: true,
      text: toSeat != null
        ? `${payload.name} reacted ${emoji} to ${payload.toName}`
        : `${payload.name} reacted ${emoji}`,
      ts: payload.ts,
    };
    pushChat(table, line);
    emitToTable(table, 'chat', line);
    ack && ack({ ok: true });
    if (toSeat != null && seat != null && table.seats[toSeat].isBot &&
        ['👍','👏','🔥','🎉'].includes(emoji)) {
      const ch = botCharacterOf(table.seats[toSeat]);
      const key = 'react:' + table.matchNumber + ':' + toSeat + ':' + seat;
      if (ch && ch.girl && !table.botSocial.thanked[key]) {
        table.botSocial.thanked[key] = true;
        setTimeout(() => {
          if (tables.has(table.code) && table.seats[toSeat] &&
              table.seats[toSeat].isBot) {
            botSay(table, toSeat, 'Thank you! 😊🎉');
            botReact(table, toSeat, '👏', seat);
          }
        }, 800).unref();
      }
    }
  });

  socket.on('voiceJoin', (_data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table || seat == null) return ack && ack({ error: 'Not at a table.' });
    if (table.rules.voice === 'off') return ack && ack({ error: 'Voice is off at this table (host setting).' });
    table.voiceMembers.add(seat);
    broadcastVoiceState(table);
    ack && ack({ ok: true, seats: [...table.voiceMembers] });
  });

  socket.on('voiceLeave', () => {
    const { table, seat } = seatOf(socket);
    if (!table || seat == null) return;
    if (table.voiceMembers.delete(seat)) broadcastVoiceState(table);
  });

  socket.on('voiceSignal', (data) => {
    const { table, seat } = seatOf(socket);
    if (!table || seat == null || !data) return;
    if (table.rules.voice === 'off') return; // v45 host voice off: no signaling
    if (!table.voiceMembers.has(seat)) return; // only open-table voice members signal
    const toSeat = data.toSeat;
    if (!table.voiceMembers.has(toSeat)) return;
    if (!Number.isInteger(toSeat) || toSeat === seat) return;
    const target = table.seats[toSeat];
    if (!target || !target.socketId || target.isBot) return;
    io.to(target.socketId).emit('voiceSignal', { fromSeat: seat, data: data.data });
  });

  // v48: shared next-round/rematch start. Seats/code preserved;
  // dealer rotates on rematch (matchEnd), existing per-game dealer
  // rules kept between hands.
  function startNextRound(table) {
    table.rematchVotes = new Set();
    if (table.status === 'handEnd') {
      if (table.gameType === 'bhabhi') {
        table.dealerSeat = table.bhabhiSeat!=null?table.bhabhiSeat:(table.dealerSeat+1)%tableSeatCount(table);
        startBhabhi(table);
      } else if (table.gameType === 'seep') {
        table.dealerSeat = (table.dealerSeat+1)%4; startSeep(table);
      } else if (table.gameType === 'teenpatti') {
        table.dealerSeat = (table.dealerSeat+1)%4; startTeenPatti(table);
      } else if (table.gameType === 'teen325') {
        table.dealerSeat = (table.dealerSeat+1)%3; start325(table);
      } else { table.dealerSeat = nextDealerSeat(table); startHand(table); }
      return true;
    }
    if (table.status === 'matchEnd') {
      table.score = [0, 0]; table.handNumber = 0; table.matchHistory = [];
      table.matchNumber++; table.bhabhiCount = Array(tableSeatCount(table)).fill(0);
      table.dealerSeat = (table.dealerSeat + 1) % tableSeatCount(table);
      table.tpChips=[1000,1000,1000,1000]; table.score325=[0,0,0,0]; table.pull325=[];
      if (table.gameType === 'bhabhi') startBhabhi(table);
      else if (table.gameType === 'seep') startSeep(table);
      else if (table.gameType === 'teenpatti') startTeenPatti(table);
      else if (table.gameType === 'teen325') start325(table);
      else startHand(table);
      scheduleBotGiftAsk(table);
      return true;
    }
    return false;
  }

  socket.on('nextHand', (_data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host can deal the next hand.' });
    if (!startNextRound(table)) return ack && ack({ error: 'Hand is still in progress.' });
    ack && ack({ ok: true });
  });

  // v48 1-tap seat-lock rematch vote: tap toggles ready. When every
  // connected human is ready the next match/round starts at once in
  // the same room, same seats, dealer rotated. Bots never block.
  socket.on('rematchVote', (_data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table || seat == null) return ack && ack({ error: 'Not at a table.' });
    if (!rematchEligible(table)) return ack && ack({ error: 'Rematch opens when the hand ends.' });
    if (!table.rematchVotes) table.rematchVotes = new Set();
    if (table.rematchVotes.has(seat)) table.rematchVotes.delete(seat);
    else table.rematchVotes.add(seat);
    const st = rematchState(table);
    ack && ack({ ok: true, rematch: st });
    if (st.needed > 0 && st.ready >= st.needed) { startNextRound(table); return; }
    broadcast(table);
  });

  socket.on('waitControl', (data, ack) => {
    const { table, seat } = seatOf(socket);
    if (!table) return ack && ack({ error: 'Not at a table.' });
    if (seat !== table.hostSeat) return ack && ack({ error: 'Only the host controls the wait.' });
    if (table.status !== 'lobby') return ack && ack({ error: 'Game already started.' });
    const action = data && data.action;
    if (action === 'fill') {
      if (data && BOT_LEVELS.includes(data.botLevel)) table.botLevel = data.botLevel;
      fillBotsInto(table); clearWait(table);
      ack && ack({ ok: true }); startTable(table); return;
    }
    if (action === 'extend') {
      table.waitCancelled = false;
      const left = table.waitDeadline ? Math.max(0, table.waitDeadline - Date.now()) : 0;
      armWait(table, left + WAIT_MS);
      ack && ack({ ok: true, waitDeadline: table.waitDeadline }); broadcast(table); return;
    }
    if (action === 'cancel') {
      table.waitCancelled = true; clearWait(table);
      ack && ack({ ok: true }); broadcast(table); return;
    }
    if (action === 'resume') {
      table.waitCancelled = false; armWait(table);
      ack && ack({ ok: true, waitDeadline: table.waitDeadline }); broadcast(table); return;
    }
    ack && ack({ error: 'Unknown wait action.' });
  });

  socket.on('leaveTable', () => {
    const { table, seat } = seatOf(socket);
    if (table && seat != null) {
      const s = table.seats[seat];
      const waited = Date.now() - (table.joinedAt[seat] || 0);
      // Abandon: leaving a started match, or a waiting lobby after
      // 10s grace, = -40. Host who waits out the timer: no penalty.
      if (s && !s.isBot && table.status !== 'matchEnd' && (table.status !== 'lobby' || waited > 10000)) { // v56 finished match: leaving is free
        queuePenalty(s.name, table.status === 'lobby' ? 'left waiting lobby' : 'left match', socket.id);
      }
    }
    leaveCurrentSeat(socket, { immediateForfeit: true }); // v56
  });

  socket.on('disconnect', () => {
    markOffline(socket); // v46 club online presence
    leaveSpectating(socket);
    const { table, seat } = seatOf(socket);
    if (!table || seat == null) return;
    const s = table.seats[seat];
    if (s && s.socketId === socket.id) {
      s.connected = false;
      s.ready = false; // v84 offline is not ready
      s.disconnectedAt = Date.now(); // v78 60s free BOT cover starts
      s.socketId = null;
      armReconnectGrace(table, seat); // expiry: PENDING_BUYBACK (v78)
      if (table.voiceMembers.delete(seat)) broadcastVoiceState(table);
      promoteHostIfNeeded(table); // match never waits on a disconnected host
      broadcast(table); // others see the 60s free-cover countdown
      // v77: BOT plays their turns during the grace, no frozen table.
      armTurnTimer(table); armTrumpTimer(table); maybeBotAct(table);
    }
  });
});

// Clean up abandoned tables (no connected humans for 2+ hours).
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, table] of tables) {
    const anyHumanConnected = table.seats.some((s) => s && !s.isBot && s.connected) || (table.spectators && table.spectators.size > 0);
    if (!anyHumanConnected && now - table.lastActivity > 2 * 60 * 60 * 1000) {
      clearTimeout(table.botTimer);
      clearTimeout(table.trickTimer);
      clearTimeout(table.turnTimer);
      clearTimeout(table.trumpTimer);
      clearTimeout(table.waitTimer);
      if (table.dealTimers) table.dealTimers.forEach(clearTimeout);
      tables.delete(code);
    }
  }
}, 10 * 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

if (require.main === module) server.listen(PORT, '0.0.0.0', () => {
  console.log(`Court Piece server listening on port ${PORT}`);
  console.log(`  This computer:  http://localhost:${PORT}`);
  for (const ip of lanAddresses()) {
    console.log(`  Same Wi-Fi:     http://${ip}:${PORT}`);
  }
});
module.exports = { tpEval, build325Deck, seatCountFor, cleanMaxPlayers, GAME_TYPES, weekKeyOf, clubSeatConflict, kotTeamFromRawTricks };
