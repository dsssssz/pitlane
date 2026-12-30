import { boardStatus, admitToBoard, hasDeviceProof } from './board-access.js';
import { PulseHub, pulseOp, PULSE_CID_RE } from './pulsehub.js';
import { passRoute, passPreCheckout, passSuccessfulPayment, isPassPayload, attachPass, passSalesOn, passRefunded } from './paddock.js'; // v192 Paddock Pass
import { runWeather, publicWx } from './wx.js';
import { sanitizeCarPhoto, publicCarPhoto, carPhotoKey, PCAR_BODY, PCAR_MAX } from './carphoto.js';
import { listFollows, setFollow, followImproveNotify, deleteFollowKeys, FOLLOW_MAX } from './follow.js';
import { TG_BANNER_URL, START_CAPTION, RULE as COPY_RULE, startKeyboard, startPayloadLine, simpleRoutes, BOT_TEXT, webAppBtn, BOT_COMMANDS, BOT_DESCRIPTION, BOT_SHORT_DESCRIPTION, msgRoomBest, msgDuelAccepted, msgDuelResult, msgFeedbackOwner, trackTitle } from './botcopy.js';
import { seasonRoute, seasonRecord0100, citySeasonRoute, citySeasonRecord } from './season.js';
import { chalRoute, chalOnDrag } from './chal.js'; // v280
import { stampRoute } from './stamp.js'; // v282
import { pnumRoute, pnumPreCheckout, pnumSuccessfulPayment, isPnumPayload, pnumOf, pnumRefunded } from './pnum.js'; // v280
import { funnelRoute } from './funnel.js'; // v280
import { notifyEvent, notifyCron, overtakeNotify, indexDuelEnd, msgChallenge, loadPrefs, savePrefs, markStarted, setChatStop, chatState, deleteNotifyKeys, NOTIFY_TYPES, NOTIFY_LABELS, NOTIFY_DAILY_MAX, NOTIFY_BOT_TEXT } from './notify.js';
import { musicRoute, musicFromBot, loadMusic, publicTrack, deleteAccountMusic } from './music.js';
import { gpsRoute, deleteAccountGps, GpsLive, chipAttest } from './gpslive.js';
import { shopRoute, deleteAccountShop } from './shop.js';
import { botCallback, botFlowMessage, botCommand, botStart, mainMenuRows, botTrackCommand } from './botshop.js';
import { ensureHub, updateHubForOrder, deleteHubKeys, TG_ALLOWED_UPDATES, MENU_BUTTON } from './bothub.js';
import { chalCard } from './botncard.js';
import { trackSuggestRoute, deleteAccountTrackSug } from './tracksug.js';
import { teamsRoute, teamsOnLap, teamsOnRoomDeleted, teamsOnMemberDeleted, syncTeamIndex, TEAM_RL_BUCKETS } from './teams.js';
import { ensurePaymentUpdates, roomsRoute, roomsPreCheckout, roomsSuccessfulPayment, roomsRefundedPayment, loadMyCar, carClassStamp, PREP_CLASSES, TYRE_TYPES, deleteAccountRooms, ROOM_RL_BUCKETS, ROOM_SEASON_DAYS, ROOM_SEASON_STARS } from './rooms.js';
/**
 * Pitlane shared tops API — Cloudflare Worker + KV
 * Bindings: PITLANE (KV namespace)
 * Env: SMS_DEMO ("0"=prod, no demoCode), TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM, EXTRA_ORIGINS
 * Prod: set SMS_DEMO=0 + Twilio secrets. Demo OTP only when SMS_DEMO explicitly "1".
 *
 * Env (Telegram): TELEGRAM_BOT_TOKEN (secret), TELEGRAM_BOT_USERNAME (var). ADMIN_TOKEN (secret, optional:
 * enables POST /admin/migrate-pilots; endpoint is 404 without it).
 *
 * Accounts (v76): opaque pilot id `p_<uuid>` per account.
 *   pilot:<uuid>            → { id, createdAt, providers:[{type:'phone'|'tg', id}], nick, photoRef, trialEnds, plan, paidUntil }
 *   auth:phone:<7XXXXXXXXXX> → <uuid>      auth:tg:<telegramId> → <uuid>
 *   sess:<token>            → { pilotId, nick, provider, at }   (legacy { phone } sessions are upgraded on use)
 *   sessidx:<uuid>          → [token…] (for account deletion)
 * Public responses NEVER include phone numbers: every public row goes through publicTopRow / publicPulse /
 * publicDuel / publicCrew which whitelist fields and drop phone-shaped ids/names.
 *
 * Auth: POST /auth/verify (SMS) · POST /auth/telegram (Login Widget payload) → { token, pilotId, nick, user }
 * GET /auth/config → { sms, telegram, telegramBot, telegramBotId } · GET /me · DELETE /account
 * X-Pilot-Id kept as soft guest id (dev_…) for duels/crews; writes to tops/pulse/garage require session.
 */
// v80: production origin only (Telegram Mini App loads the same GitHub Pages origin).
// Local dev: add origins via the EXTRA_ORIGINS var (never commit localhost into prod config).
import { decodeGhost, checkGhost, encodeGhost, GHOST_MAX_CHARS } from '../../ghost-codec.js';
import { verifyLap, verifyDrag, verifyLapLoose } from './verify.js';

const DEFAULT_ORIGINS = ['https://dsssssz.github.io']; // v250: только боевой origin; прочие — через EXTRA_ORIGINS

const SHARE_TTL = 30 * 24 * 60 * 60; // 30 days
const SESS_TTL = 90 * 24 * 60 * 60; // 90 days — индекс сессий и старые (до v104) токены
/* v104: cookie httpOnly невозможна (Pages ↔ workers.dev — кросс-сайт, Safari/Telegram режут сторонние
 * cookie), поэтому — короткий access-токен + ротируемый refresh-токен (оба случайные 192 бит, в KV). */
const ACCESS_TTL = 24 * 60 * 60;        // 24 ч
const REFRESH_TTL = 30 * 24 * 60 * 60;  // v307: 30 дней, одноразовый (ротация) — каждое обновление продлевает ещё на 30
/* v307: токены и OTP в KV — только как SHA-256 (ключи sess:h:<hash>, rt:h:<hash>). Старые ключи sess:<token>/rt:<token>
 * читаются как запасной путь и сразу переписываются в хэш (миграция при чтении, без разлогина). */
const sessKey = (t) => 'sess:h:' + sha256Hex('pl-sess:' + t);
const rtKey = (t) => 'rt:h:' + sha256Hex('pl-rt:' + t);
const otpHash = (phone, code) => sha256Hex('pl-otp:' + phone + ':' + code);

/** v307: сессия по access-токену: сначала хэш-ключ, затем старый открытый ключ → перенос в хэш. */
async function loadSess(kv, token) {
  if (!token) return null;
  const hk = sessKey(token);
  const raw = await kv.get(hk);
  if (raw) { try { return JSON.parse(raw); } catch (_) { return null; } }
  const legacy = await kv.get('sess:' + token);
  if (!legacy) return null;
  let s; try { s = JSON.parse(legacy); } catch (_) { return null; }
  if (s && s.pilotId) {
    if (s.rt && !s.rtk) { s.rtk = rtKey(s.rt); delete s.rt; }
    await kv.put(hk, JSON.stringify(s), { expirationTtl: s.rtk ? ACCESS_TTL : SESS_TTL });
    await kv.delete('sess:' + token);
    const idx = (await kvJson(kv, 'sessidx:' + s.pilotId)) || [];
    if (Array.isArray(idx)) await kv.put('sessidx:' + s.pilotId, JSON.stringify([...new Set(idx.map((x) => (x === token ? hk : x)))]), { expirationTtl: SESS_TTL });
  }
  return s;
}

/** v307: refresh-запись: хэш-ключ или старый открытый (старый удаляется вызывающим через вернувшийся key). */
async function loadRt(kv, rt) {
  const hk = rtKey(rt);
  const a = await kvJson(kv, hk);
  if (a) return { r: a, key: hk };
  const b = await kvJson(kv, 'rt:' + rt);
  if (b) return { r: b, key: 'rt:' + rt };
  return null;
}
const TERMS_VER = '07.10.2026';
const OTP_PHONE_LIMIT = 5; // per 15 min
const OTP_IP_LIMIT = 20; // soft per 15 min
const OTP_MAX_TRIES = 5; // bad verify attempts per code
const OTP_TTL_SEC = 600; // 10 min
const OTP_DAILY_CAP = 300; // real SMS sends per day, all numbers (toll-fraud guard)

/** decodeURIComponent that never throws (malformed % escapes → raw string). */
function safeDecode(v) {
  try { return decodeURIComponent(v); } catch { return String(v); }
}

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const extra = String(env.EXTRA_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const allow = new Set([...DEFAULT_ORIGINS, ...extra]);
  const ok = allow.has(origin) ? origin : DEFAULT_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': ok,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Pilot-Id, X-Pilot-Name, X-Device',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** v80: hardening headers on every API response (JSON only, never rendered as a document). */
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SEC_HEADERS, ...headers },
  });
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Body size caps (bytes) per route family — requests above are refused with 413 before parsing. */
const BODY_LIMITS = {
  default: 32 * 1024,
  auth: 16 * 1024,
  share: 8 * 1024,
  story: 220 * 1024,
  pulse: 256 * 1024,
  feedback: 720 * 1024,
  garage: 1_600_000,
  ghost: 34 * 1024,
  run: 400 * 1024, // v104: результат + сырой трек (до 8000 точек)
  banner: 210 * 1024,
};

/** Read a JSON body with a hard byte cap (streamed; Content-Length is checked first). Bad JSON → null. */
async function readJson(req, max = BODY_LIMITS.default) {
  const cl = Number(req.headers.get('Content-Length') || 0);
  if (cl && cl > max) throw new HttpError(413, 'payload too large');
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      try { await reader.cancel(); } catch (_) {}
      throw new HttpError(413, 'payload too large');
    }
    chunks.push(value);
  }
  if (!n) return null;
  const buf = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(buf)); } catch { return null; }
}

async function readList(kv, key) {
  const raw = await kv.get(key);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeList(kv, key, arr) {
  await kv.put(key, JSON.stringify(arr.slice(0, 200)));
}

/** Client IP as seen by Cloudflare. X-Forwarded-For is attacker-controlled → never trusted. */
function clientIp(req) {
  return String(req.headers.get('CF-Connecting-IP') || '0.0.0.0').slice(0, 64);
}

/** Crypto-random lowercase base36 string (ids, share keys). */
function randB36(len) {
  const a = new Uint8Array(len);
  crypto.getRandomValues(a);
  return [...a].map((b) => (b % 36).toString(36)).join('');
}

/** Strip control chars, bidi overrides and angle brackets; trim + cap. For short public labels. */
function cleanLabel(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>]/g, '')
    .trim()
    .slice(0, max);
}

/** Free text (feedback / pulse): keep newlines + tabs, drop other control chars and bidi overrides. */
function cleanText(v, max) {
  return String(v == null ? '' : v)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, max);
}

/** Track / car ids used in KV keys: short ASCII slug only (prevents unbounded / weird key creation). */
const SLUG_RE = /^[A-Za-z0-9_.-]{1,64}$/;
function slugOk(v) { return SLUG_RE.test(String(v || '')); }

/* Compact sync SHA-256 (for non-reversible public guest ids; not used for auth). */
const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
function sha256Hex(str) {
  const bytes = new TextEncoder().encode(String(str));
  const l = bytes.length;
  const nBlocks = ((l + 9 + 63) >> 6);
  const m = new Uint8Array(nBlocks * 64);
  m.set(bytes);
  m[l] = 0x80;
  const bits = l * 8;
  const dv = new DataView(m.buffer);
  dv.setUint32(m.length - 4, bits >>> 0);
  dv.setUint32(m.length - 8, Math.floor(bits / 0x100000000));
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let b = 0; b < nBlocks; b++) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(b * 64 + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, bb, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA_K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const mj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (S0 + mj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += bb; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return [...H].map((x) => x.toString(16).padStart(8, '0')).join('');
}

/**
 * Guest device ids (dev_…) act as a bearer credential for guest duels/crews, so they are never
 * published raw: public output shows g_<sha256('pitlane-guest:'+id)[0..16]>. The client computes the
 * same value for itself (api.js publicGuestId) to recognise its own rows.
 */
function publicGuestId(id) {
  return 'g_' + sha256Hex('pitlane-guest:' + String(id)).slice(0, 16);
}

/** Burst limiter via Workers Rate Limiting bindings (RL_READ / RL_WRITE); absent binding → allow. */
async function burstLimited(env, binding, key) {
  const rl = env && env[binding];
  if (!rl || typeof rl.limit !== 'function') return false;
  try {
    const { success } = await rl.limit({ key });
    return !success;
  } catch (_) {
    return false;
  }
}

function randomToken() {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ———————————————————— Opaque pilot ids / privacy helpers ———————————————————— */

const PILOT_UUID_RE = /^p_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function isPilotUuid(v) {
  return PILOT_UUID_RE.test(String(v || ''));
}

/** Whole value is phone-shaped (10–15 digits, optional +, separators). */
function isPhoneLike(v) {
  if (v == null) return false;
  const s = String(v).trim().replace(/[\s\-()]/g, '');
  return /^\+?\d{10,15}$/.test(s);
}

/** Text contains something that looks like a phone number. */
function containsPhone(v) {
  // opaque account ids (p_<uuid>) can contain 10+ digits across dashes — never treat them as phones
  if (isPilotUuid(String(v || ''))) return false;
  return /(?:\+?\d[\s\-()]?){10,}/.test(String(v || ''));
}

/** Pilot id safe for public output: uuid / guest ids pass, phone-ish ids are dropped. */
function pubId(v) {
  if (v == null || v === '') return null;
  const s = String(v).slice(0, 64);
  if (isPilotUuid(s)) return s;
  if (/^g_[0-9a-f]{16}$/.test(s)) return s;
  if (isPhoneLike(s) || /\d{10,}/.test(s) || containsPhone(s)) return null;
  // guest device ids / legacy guest:<nick> ids → non-reversible public form
  return publicGuestId(s);
}

/** Public display name: never a phone number. */
function safeName(v, fallback = 'пилот') {
  const s = cleanLabel(v, 48);
  if (!s || containsPhone(s)) return fallback;
  return s;
}

/** Guest (unauthenticated) id: device ids only — never a phone, never a real account uuid. */
function guestId(v) {
  const s = String(v || '').trim().slice(0, 64);
  // Only real client-generated device ids (api.js devicePilotId: dev_<base36>); 'dev_anon' is shared → refused.
  if (!/^dev_[a-z0-9]{8,40}$/.test(s)) return '';
  if (isPhoneLike(s) || containsPhone(s)) return '';
  return s;
}

function newPilotId() {
  return 'p_' + crypto.randomUUID();
}

function defaultNick(pid) {
  return 'пилот' + String(pid || '').replace(/^p_/, '').replace(/-/g, '').slice(0, 4);
}

/**
 * v315: ник — NFKC, без невидимых / нулевой ширины / управляющих символов, пробелы схлопнуты; нужна хоть одна буква/цифра.
 * (аудит: ники из одних невидимых символов и «двойники» с zero-width внутри)
 */
const NICK_INVIS_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\p{Cc}\p{Cf}\p{Co}\p{Cs}<>]/gu;
function cleanNickText(v) {
  let s = String(v == null ? '' : v);
  try { s = s.normalize('NFKC'); } catch (_) {}
  s = s.replace(NICK_INVIS_RE, '').replace(/\s+/gu, ' ').trim();
  return Array.from(s).slice(0, 24).join('').trim();
}
function sanitizeNick(v) {
  const s = cleanNickText(v);
  if (!s || !/[\p{L}\p{N}]/u.test(s) || containsPhone(s)) return '';
  return s;
}

/* —— v315: уникальные ники. KV nick:<ключ> → pilotId; ключ без регистра, диакритики и латинских «двойников» кириллицы —— */
const NICK_FOLD = { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', i: 'і', j: 'ј', k: 'к', m: 'м', o: 'о', p: 'р', s: 'ѕ', t: 'т', x: 'х', y: 'у', '0': 'о', 'ё': 'е', 'й': 'и', 'ї': 'і' };
function nickKey(v) {
  const s = sanitizeNick(v);
  if (!s) return '';
  return Array.from(s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')).map((ch) => NICK_FOLD[ch] || ch).join('');
}
const NICK_MIN = 2;
/** Свободен ли ключ для pid: нет владельца / это он / запись устарела (владелец удалён или сменил ник — индекс не почистился). */
async function nickOwner(kv, k) {
  const cur = await kv.get('nick:' + k);
  if (!cur) return null;
  const rec = await loadPilot(kv, cur);
  if (!rec || nickKey(rec.nick) !== k) return null;
  return cur;
}
async function claimNick(kv, pid, k) {
  const key = 'nick:' + k;
  const cur = await kv.get(key);
  if (cur === pid) return true;
  if (cur && (await nickOwner(kv, k))) return false;
  await kv.put(key, pid);
  return (await kv.get(key)) === pid; // перечитали: в гонке побеждает тот, чья запись осталась
}
async function releaseNick(kv, pid, k) {
  if (!k) return;
  try { if ((await kv.get('nick:' + k)) === pid) await kv.delete('nick:' + k); } catch (_) {}
}
/** Смена ника аккаунта (rec не сохраняет — это делает вызывающий). → { ok, changed } | { ok:false, code } */
async function setPilotNick(kv, rec, wanted) {
  const nick = sanitizeNick(wanted);
  if (!nick) return { ok: false, code: 'NICK_INVALID' };
  if (Array.from(nick).length < NICK_MIN) return { ok: false, code: 'NICK_SHORT' };
  const k = nickKey(nick);
  if (rec.nk === k && rec.nick === nick) return { ok: true, changed: false };
  if (!(await claimNick(kv, rec.id, k))) return { ok: false, code: 'NICK_TAKEN' };
  const oldK = rec.nk || nickKey(rec.nick);
  if (oldK && oldK !== k) await releaseNick(kv, rec.id, oldK);
  rec.nick = nick; rec.nk = k; delete rec.nkDup;
  return { ok: true, changed: true };
}
/** Ленивая дозапись индекса для старых аккаунтов: свободно → закрепляем; занят другим (дубль) → помечаем nkDup, аккаунт работает,
 *  но при следующем редактировании ник придётся сменить. Чтение/запись — только если состояние ещё не записано. → true, если rec изменился */
async function backfillNick(kv, rec) {
  const k = nickKey(rec && rec.nick);
  if (!k || rec.nk === k || rec.nkDup === k) return false;
  if (await claimNick(kv, rec.id, k)) { rec.nk = k; delete rec.nkDup; return true; }
  rec.nkDup = k; delete rec.nk;
  return true;
}

function isLegacyPhoneNick(nick, phone) {
  const p = String(phone || '');
  return !!p && String(nick || '') === 'пилот' + p.slice(-4);
}

async function kvJson(kv, key) {
  const raw = await kv.get(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function loadPilot(kv, id) {
  if (!isPilotUuid(id)) return null;
  return kvJson(kv, 'pilot:' + id);
}

async function savePilot(kv, rec) {
  await kv.put('pilot:' + rec.id, JSON.stringify(rec));
}

function providerKey(type, providerId) {
  return (type === 'tg' ? 'auth:tg:' : 'auth:phone:') + String(providerId);
}

/**
 * Map a login provider (phone / telegram id) to an opaque pilot uuid; create the account if new.
 * Legacy `user:<phone>` records (pre-v76) are folded into the new account record and removed.
 */
async function ensurePilotForProvider(kv, type, providerId, defaults = {}) {
  const akey = providerKey(type, providerId);
  let pid = await kv.get(akey);
  if (pid && isPilotUuid(pid)) {
    const rec = await loadPilot(kv, pid);
    if (rec) return { pilot: rec, created: false };
  } else {
    pid = null;
  }
  pid = pid || newPilotId();
  const now = Date.now();
  let legacy = null;
  if (type === 'phone') legacy = await kvJson(kv, 'user:' + providerId);
  const legacyNick = legacy?.nick && !isLegacyPhoneNick(legacy.nick, providerId) ? sanitizeNick(legacy.nick) : '';
  // v315: ник нового аккаунта — первый свободный из (Telegram username / имя, старый ник), иначе «пилотXXXX»
  let nick = '', nk = '';
  for (const c of [...(Array.isArray(defaults.nicks) ? defaults.nicks : [defaults.nick]), legacyNick]) {
    const n = sanitizeNick(c); const k = nickKey(n);
    if (!n || Array.from(n).length < NICK_MIN || !k) continue;
    if (await claimNick(kv, pid, k)) { nick = n; nk = k; break; }
  }
  if (!nick) { nick = defaultNick(pid); const k = nickKey(nick); if (k && (await claimNick(kv, pid, k))) nk = k; }
  const rec = {
    id: pid,
    createdAt: Number(legacy?.createdAt) || now,
    providers: [{ type, id: String(providerId), at: now }],
    nick,
    ...(nk ? { nk } : {}),
    photoRef: defaults.photoUrl || null,
    trialEnds: Number(legacy?.trialEnds) || now + 7 * DAY_MS,
    plan: legacy?.plan || 'trial',
    paidUntil: legacy?.paidUntil || null,
  };
  await savePilot(kv, rec);
  await kv.put(akey, pid);
  if (legacy) await kv.delete('user:' + providerId);
  return { pilot: rec, created: true };
}

/** What the account owner (and only the owner) sees about their own account. */
function ownerUser(rec) {
  if (!rec) return null;
  const phoneProv = (rec.providers || []).find((p) => p.type === 'phone');
  const tgProv = (rec.providers || []).find((p) => p.type === 'tg');
  return {
    pilotId: rec.id,
    nick: rec.nick,
    createdAt: rec.createdAt,
    trialEnds: rec.trialEnds || null,
    plan: rec.plan || 'trial',
    paidUntil: rec.paidUntil || null,
    providers: (rec.providers || []).map((p) => p.type),
    phoneMasked: phoneProv ? '+' + String(phoneProv.id).slice(0, 1) + ' ••• ••• ' + String(phoneProv.id).slice(-4, -2) + '-' + String(phoneProv.id).slice(-2) : null,
    telegram: tgProv ? { username: tgProv.username || null } : null,
    photoUrl: rec.photoRef || null,
    termsAt: rec.termsAt || null,
    termsVer: rec.termsVer || null,
  };
}

async function addSessIdx(kv, pid, token) {
  const key = 'sessidx:' + pid;
  let idx = (await kvJson(kv, key)) || [];
  if (!Array.isArray(idx)) idx = [];
  idx.unshift(token);
  idx = [...new Set(idx)].slice(0, 50);
  await kv.put(key, JSON.stringify(idx), { expirationTtl: SESS_TTL });
}

async function issueSession(kv, rec, provider) {
  const token = randomToken();
  const refreshToken = randomToken();
  await kv.put(
    sessKey(token),
    JSON.stringify({ pilotId: rec.id, nick: rec.nick, provider, at: Date.now(), rtk: rtKey(refreshToken) }),
    { expirationTtl: ACCESS_TTL }
  );
  await addSessIdx(kv, rec.id, sessKey(token));
  await kv.put(rtKey(refreshToken), JSON.stringify({ pilotId: rec.id, provider, at: Date.now() }), { expirationTtl: REFRESH_TTL, metadata: { pid: rec.id } });
  await addSessIdx(kv, rec.id, rtKey(refreshToken));
  return { token, refreshToken, expiresIn: ACCESS_TTL };
}

/** Resolve session from Bearer token (preferred) or soft X-Pilot-Id guest fallback. */
async function resolvePilot(req, env) {
  const auth = req.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(\S+)/i);
  if (m) {
    const token = m[1].trim();
    const s0 = await loadSess(env.PITLANE, token);
    if (s0) {
      try {
        const s = s0;
        if (s?.pilotId && isPilotUuid(s.pilotId)) {
          return {
            id: s.pilotId,
            name: safeName(s.nick, ''),
            token,
            authed: true,
            provider: s.provider || null,
          };
        }
        if (s?.phone) {
          // Legacy phone session (pre-v76) → upgrade to opaque pilot id in place.
          const phone = normPhone(s.phone);
          const { pilot } = await ensurePilotForProvider(env.PITLANE, 'phone', phone, {});
          await env.PITLANE.put(
            sessKey(token),
            JSON.stringify({ pilotId: pilot.id, nick: pilot.nick, provider: 'phone', at: s.at || Date.now() }),
            { expirationTtl: SESS_TTL }
          );
          await env.PITLANE.delete('sess:' + token);
          await addSessIdx(env.PITLANE, pilot.id, sessKey(token));
          return { id: pilot.id, name: safeName(pilot.nick, ''), token, authed: true, provider: 'phone' };
        }
      } catch (_) {}
    }
    return { id: '', name: '', token: null, authed: false, badToken: true };
  }
  // v104: автор — только из сессии. X-Pilot-Id / pilotId в теле больше ничего не значат.
  return { id: '', name: '', token: null, authed: false };
}

function requireAuth(pilot, headers) {
  if (pilot.badToken) return json({ error: 'invalid session', code: 'session_expired' }, 401, headers);
  if (!pilot.authed || !pilot.id) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
  return null;
}

/** v107: хэш устройства (из X-Device, случайный id клиента) — хранится только в приватных полях строки. */
function deviceHash(req) {
  const raw = String(req?.headers?.get?.('X-Device') || '').trim().slice(0, 80);
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(raw)) return '';
  return sha256Hex('pitlane-dev:' + raw).slice(0, 20);
}
const TRACE_CLAIM_TTL = 180 * 86400;
/**
 * v107: привязка зачтённого забега к аккаунту + устройству и дедуп сырого трека между аккаунтами.
 * Тот же трек от того же аккаунта можно подать в несколько дисциплин; от другого аккаунта — отказ duplicate.
 * → Response (отказ) | null; дописывает row.dev.
 */
async function guardRun(env, req, row, pilotId, headers) {
  if (!row) return null;
  const dev = deviceHash(req);
  if (dev) row.dev = dev;
  if (!row.th || !pilotId) return null;
  const key = 'th:' + String(row.th).slice(0, 40);
  const prev = await kvJson(env.PITLANE, key);
  if (prev && prev.pid && prev.pid !== pilotId) return rejectRun('duplicate', headers);
  if (!prev) await env.PITLANE.put(key, JSON.stringify({ pid: pilotId, dev: dev || '', at: Date.now() }), { expirationTtl: TRACE_CLAIM_TTL, metadata: { pid: pilotId } });
  return null;
}

/** v104: отказ зачёта — только код причины (пороги наружу не отдаются). */
function rejectRun(code, headers) {
  return json({ error: code, code }, 422, headers);
}

// Legacy callers expect an array. The compact UI explicitly negotiates v2.
function boardResponse(url, rows, headers) {
  const data = publicRows(rows);
  return json(url.searchParams.get('board') === '2'
    ? { status: boardStatus, rows: data } : data, 200, headers);
}

// Return the pilot's own server calculation without claiming a public result,
// persisting raw points, consuming the trace or triggering any ranking effects.
function personalOnly(row, headers) {
  const { t, ms, track, sectors, gpsQ, src, hz, avgAcc, dist, car, tyre, pilotId } = row;
  return json({
    ok: false, stored: false, code: 'chip_unverified', error: 'chip_unverified',
    personal: { t, ms, track, sectors, gpsQ, src, hz, avgAcc, dist, car, tyre, pilotId },
  }, 422, headers);
}

function publicEligible(row) {
  return (isValidGpsRow(row) || isClassCRow(row)) && admitToBoard(row);
}

function isValidGpsRow(r) {
  // v104: в выдачу — только строки, зачтённые сервером по сырым точкам (srv:1, A/B). Старые строки
  // без серверной оценки не удаляются, а скрываются (их число посчитано read-only для отчёта).
  if (!r || !r.gps || r.valid !== true || r.srv !== 1) return false;
  if (r.gpsQ !== 'A' && r.gpsQ !== 'B') return false;
  return true;
}

/** v118: строка зачёта C (телефон): зачтена сервером, метка C, класс 'c'. Никогда не попадает в A/B-выдачу. */
function isClassCRow(r) {
  return !!r && !!r.gps && r.valid === true && r.srv === 1 && r.gpsQ === 'C' && r.cls === 'c';
}
/** v118: ключ доски по классу: A/B — как раньше (drag:/lap:), C — dragc:/lapc:. */
function boardKey(kind, ref, cls) {
  return (cls === 'c' ? kind + 'c:' : kind + ':') + ref;
}
/** ?cls=c → 'c', иначе 'ab'. */
function clsParam(url) {
  return url.searchParams.get('cls') === 'c' ? 'c' : 'ab';
}

function sanitizeWeather(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'dry' || s === 'damp' || s === 'wet') return s;
  return null;
}

const PUBLIC_ROW_FIELDS = ['pn', 'sw', 
  'car', 't', 'gps', 'valid', 'gpsQ', 'src', 'n', 'avgAcc', 'hz', 'weather', 'wx', 'track',
  'dist', 'slipAvg', 'sectors', 'ms', 'at', 'avatar', 'sector', 'carId', 'disc', 'ghost', 'tyre',
  'prep', 'tyreT', 'cls', 'asC', 'pp', 'city',
];

/** Whitelisted public tops row (straight / lap / sector / duel run). No phone, ever. */
function publicTopRow(r) {
  if (!r || typeof r !== 'object') return null;
  const out = { name: safeName(r.name) };
  if (publicEligible(r) && hasDeviceProof(r)) { out.chip = 1; out.verified = true; }
  for (const k of PUBLIC_ROW_FIELDS) {
    if (r[k] !== undefined && r[k] !== null) out[k] = r[k];
  }
  if (typeof out.car === 'string' && containsPhone(out.car)) out.car = '';
  if (out.wx) { const w = publicWx(out.wx); if (w) out.wx = w; else delete out.wx; }
  out.pilotId = pubId(r.pilotId);
  return out;
}

function publicRows(rows) {
  return (rows || []).map(publicTopRow).filter(Boolean);
}

/** v128: погода метеосервиса на старт заезда → row.wx; бакет «сухо/сыро/мокро» берём с сервера. Ошибка → без строки. */
async function applyWeather(env, row, geo) {
  const w = await runWeather(env, geo);
  if (!w) return row;
  row.wx = w;
  if (w.wet) row.weather = w.wet;
  return row;
}

/**
 * v129: история трассы для своего пилота (только чтение): место среди пилотов (лучший круг каждого) на сухом
 * или во всех условиях, место в срезе своей модели, лучший из своих секторов, свои круги с датой/погодой.
 */
function lapMsOf(r) { const v = Number(r && r.ms); return Number.isFinite(v) && v > 0 ? v : parseLapMs(r && r.t); }
function bestPerPilot(rows) {
  const best = new Map();
  for (const r of rows) {
    const ms = lapMsOf(r); if (!r || !r.pilotId || ms == null) continue;
    const p = best.get(r.pilotId); if (!p || ms < p._ms) best.set(r.pilotId, { ...r, _ms: ms });
  }
  return [...best.values()].sort((a, b) => a._ms - b._ms);
}
/**
 * v312: доска кругов перед записью (writeList хранит 200): сначала лучший зачтённый круг каждого пилота (по времени),
 * затем остальные зачтённые круги по времени, в конце старые незачтённые. Раньше круги дописывались в конец без
 * сортировки — после 200 записей новые (даже рекорды) молча отбрасывались.
 */
function trimLapBoard(rows, cls) {
  const ok = cls === 'c' ? isClassCRow : isValidGpsRow;
  const ms = (r) => lapMsOf(r);
  const valid = rows.filter((r) => r && ok(r) && ms(r) != null).sort((a, b) => ms(a) - ms(b) || (a.at || 0) - (b.at || 0));
  const seen = new Set(); const head = []; const rest = [];
  for (const r of valid) { if (r.pilotId && !seen.has(r.pilotId)) { seen.add(r.pilotId); head.push(r); } else rest.push(r); }
  const vs = new Set(valid);
  return [...head, ...rest, ...rows.filter((r) => r && !vs.has(r))];
}
function rankOf(list, pid) { const i = list.findIndex((r) => r.pilotId === pid); return i < 0 ? null : { pos: i + 1, of: list.length }; }
function trackHistory(rows, pid) {
  const mine = rows.filter((r) => r && r.pilotId === pid && lapMsOf(r) != null);
  if (!mine.length) return { laps: [], total: bestPerPilot(rows).length };
  const dryRows = rows.filter((r) => r.weather === 'dry');
  const useDry = dryRows.some((r) => r.pilotId === pid);
  const pool = useDry ? dryRows : rows;
  const overall = rankOf(bestPerPilot(pool), pid);
  const myBest = bestPerPilot(pool.filter((r) => r.pilotId === pid))[0];
  const carKey = (r) => String(r.carId || r.car || '');
  const ck = carKey(myBest);
  const car = ck ? rankOf(bestPerPilot(pool.filter((r) => carKey(r) === ck)), pid) : null;
  let sector = null;
  for (let si = 0; si < 3; si++) {
    const bestS = new Map();
    for (const r of pool) { const sp = sectorSplitsFromLap(r); if (!sp || !r.pilotId) continue; const v = sp[si]; const prev = bestS.get(r.pilotId); if (prev == null || v < prev) bestS.set(r.pilotId, v); }
    if (!bestS.has(pid)) continue;
    const sorted = [...bestS.entries()].sort((a, b) => a[1] - b[1]);
    const pos = sorted.findIndex(([k]) => k === pid) + 1;
    if (!sector || pos < sector.pos || (pos === sector.pos && sorted.length > sector.of)) sector = { idx: si + 1, pos, of: sorted.length, ms: bestS.get(pid) };
  }
  const laps = mine.sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-60).map((r) => {
    const o = { t: r.t, ms: lapMsOf(r), at: r.at || null, weather: r.weather || null, gpsQ: r.gpsQ || null };
    const w = r.wx ? publicWx(r.wx) : null; if (w) o.wx = w;
    const sp = sectorSplitsFromLap(r); if (sp) o.sp = sp;
    return o;
  });
  return { cond: useDry ? 'dry' : 'all', overall, car, carName: myBest ? cleanLabel(myBest.car, 80) : '', sector, best: myBest ? myBest._ms : null, laps };
}

/** v234: город пилота (необязательно) — для фильтра топов. '' → нет. */
export function sanitizeCity(v) {
  const t = String(v ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!t || t.length < 2 || t.length > 40) return '';
  if (!/^[\p{L}][\p{L} .\-’'ʼ]*$/u.test(t)) return '';
  return t;
}
const cityKey = (c) => String(c || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}]+/gu, '');
function cityFilter(url) {
  const k = cityKey(sanitizeCity(url.searchParams.get('city')));
  return k ? (r) => r && cityKey(r.city) === k : () => true;
}
/** v104: 0–100 (тот же зачёт, что /tops/drag/0-100). → { row } | { code } */
function sanitizeStraight(body, pilot) {
  return sanitizeDrag(body, pilot, '0-100');
}

/**
 * v84: straight-line disciplines the app measures (run view): time bounds in seconds — the same
 * anti-cheat idea as 0–100 (physically implausible / not-a-run values refused).
 */
const DRAG_DISCIPLINES = {
  '0-100': { lo: 1.5, hi: 60 },
  '100-200': { lo: 3, hi: 90 },
  '200-300': { lo: 4, hi: 120 },
  '0-200': { lo: 5, hi: 120 },
  '80-120': { lo: 1, hi: 40 },
  '0-60': { lo: 1, hi: 30 },
  '0-50': { lo: 0.8, hi: 30 },
  '60ft': { lo: 1, hi: 10 },
  '201m': { lo: 3.5, hi: 40 },
  '402m': { lo: 6, hi: 60 },
};
function dragDisc(v) {
  const d = String(v || '');
  return Object.prototype.hasOwnProperty.call(DRAG_DISCIPLINES, d) ? d : '';
}

/**
 * v104: строка разгона ТОЛЬКО из серверного пересчёта сырого трека (время, A/B, Гц, источник).
 * opts.topRule=false — для служебных проверок; в топ и дуэли идёт только topRule (внешний ≥10 Гц).
 * → { row } | { code }
 */
function sanitizeDrag(body, pilot, disc, opts = {}) {
  const b = DRAG_DISCIPLINES[disc];
  if (!b) return { code: 'bad_discipline' };
  const v = verifyDrag(body, disc, b, Date.now(), opts);
  if (!v.ok) return { code: v.code };
  const carId = slugOk(body?.carId) ? String(body.carId) : null;
  const car = cleanLabel(body?.car, 80);
  const row = {
    name: safeName(pilot.name), // v312: ник — из аккаунта, не из тела запроса
    car: car && !containsPhone(car) ? car : '',
    carId,
    disc,
    t: v.t,
    gps: true,
    valid: true,
    srv: 1,
    ...v.pass,
    th: v.hash,
    pilotId: pilot.id || null,
    at: Date.now(),
  };
  const wx = sanitizeWeather(body?.weather);
  if (wx) row.weather = wx;
  return { row, geo: v.geo || null };
}

/**
 * Global per-discipline board `drag:<disc>`: only valid (GPS A/B) rows, one best row per pilot+car.
 * Returns true when the row became (or improved) the pilot's best for that car.
 */
async function upsertDrag(kv, disc, row, onShift) {
  const c = row && row.cls === 'c';
  if (!row || !(c ? isClassCRow(row) : isValidGpsRow(row)) || !row.pilotId) return false;
  const key = boardKey('drag', disc, c ? 'c' : 'ab');
  const rows = await readList(kv, key);
  const before = rows.slice();
  const same = (r) => r && r.pilotId === row.pilotId && String(r.carId || r.car || '') === String(row.carId || row.car || '');
  const prev = rows.find(same);
  if (prev && Number(prev.t) <= Number(row.t)) return false;
  const kept = rows.filter((r) => !same(r));
  kept.push({ ...row, disc });
  kept.sort((a, b) => a.t - b.t);
  await writeList(kv, key, kept);
  if (typeof onShift === 'function') { try { await onShift(before, kept, c ? 'c' : 'ab'); } catch (_) {} } // v121
  return true;
}

/** Fill missing avatars / nicks from pilotmeta for the first `max` distinct pilots (bounded KV reads). */
async function enrichAvatars(kv, rows, max = 50) {
  const ids = [];
  for (const r of rows) {
    if (r && r.pilotId && !r.avatar && !ids.includes(r.pilotId)) ids.push(r.pilotId);
    if (ids.length >= max) break;
  }
  const meta = new Map();
  await Promise.all(ids.map(async (id) => {
    try { const m = await kvJson(kv, 'pilotmeta:' + id); if (m) meta.set(id, m); } catch (_) {}
  }));
  for (const r of rows) {
    const m = r && meta.get(r.pilotId);
    if (!m) continue;
    if (!r.avatar && m.avatar) r.avatar = sanitizeAvatar(m.avatar);
  }
  return rows;
}

/** v127: короткая версия аватарки (для кэшируемого /pilot/:id/avatar?v=…), без самой картинки в ленте. */
function avatarVer(av) { let h = 2166136261; const t = String(av || ''); for (let i = 0; i < t.length; i += 7) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + t.length.toString(36); }
async function attachAvaVer(kv, rows, max = 30) {
  const ids = [];
  for (const r of rows) { if (r && isPilotUuid(r.pilotId) && !ids.includes(r.pilotId)) ids.push(r.pilotId); if (ids.length >= max) break; }
  const ver = new Map();
  await Promise.all(ids.map(async (id) => { try { const m = await kvJson(kv, 'pilotmeta:' + id); const av = sanitizeAvatar(m?.avatar) || sanitizeAvatar((await loadPilot(kv, id))?.photoRef); if (av) ver.set(id, avatarVer(av)); } catch (_) {} }));
  return rows.map((r) => (r && ver.has(r.pilotId) ? { ...r, _ava: ver.get(r.pilotId) } : r));
}

/** Finite number within [lo, hi] or null (drops NaN / Infinity / absurd values). */
function boundedNum(v, lo, hi) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) return null;
  return n;
}

/** Remote avatars: Telegram CDN only (arbitrary https would let anyone track viewers' IPs). */
const AVATAR_HOST_RE = /^https:\/\/([\w-]+\.)*(telegram\.org|t\.me|telesco\.pe)\//i;

function sanitizeAvatar(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (AVATAR_HOST_RE.test(s) && s.length <= 500 && !/["'<>\s]/.test(s)) return s;
  // data:image/jpeg|png|webp;base64,... — keep small thumbs only
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(s) && s.length <= 16000) return s;
  return null;
}

/** Cumulative sector marks [s1,s2,s3?] ms; must be increasing positive. */
function sanitizeSectors(body) {
  const raw = body?.sectors;
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const out = [];
  for (let i = 0; i < Math.min(3, raw.length); i++) {
    const n = Number(raw[i]);
    if (!Number.isFinite(n) || n <= 0 || n > 3_600_000) return null;
    if (i > 0 && n <= out[i - 1]) return null;
    out.push(Math.round(n));
  }
  if (out.length < 2) return null;
  return out;
}

const LAP_MIN_MS = 15_000; // shortest plausible karting/track lap
const LAP_MAX_MS = 60 * 60_000; // 1 h (Nordschleife tourist laps are ~8–12 min)

/* v102 anti-cheat: per-track physical floor. Lap length (km, same as the client TRACKS table) at an average of
 * LAP_MAX_AVG_KMH — faster than the F1 lap record on any of these tracks — is impossible for a road/track car. */
const TRACK_KM = {
  sochi: 5.85, moscow: 3.93, igora: 5.18, kazan: 3.48, smolensk: 3.36, nring: 3.12, adm: 3.25, grozny: 3.08,
  redring: 2.16, spb: 2.90, tlt: 2.96, lipetsk: 2.87, 'auto-msk': 2.94, neva: 2.88, ufa: 2.97, don: 2.92,
};
const LAP_MAX_AVG_KMH = 260;
const SECTOR_MIN_MS = 3000;
function trackMinLapMs(trackId) {
  const km = TRACK_KM[String(trackId || '')];
  if (!km) return LAP_MIN_MS;
  return Math.max(LAP_MIN_MS, Math.round((km * 3600_000) / LAP_MAX_AVG_KMH));
}
/** Each sector split must be ≥ max(3 s, 10% of the track floor) and the marks must fit inside the lap. */
function sectorsPlausible(cum, lapMs, trackId) {
  if (!Array.isArray(cum) || cum.length < 2) return false;
  if (cum[cum.length - 1] > lapMs + 1000) return false;
  const minSplit = Math.max(SECTOR_MIN_MS, Math.round(trackMinLapMs(trackId) * 0.1));
  let prev = 0;
  for (const c of cum) { if (c - prev < minSplit) return false; prev = c; }
  if (cum.length < 3 && lapMs - prev < minSplit) return false;
  return true;
}

/**
 * v104: круг для публичного топа — время, секторы, дистанция и A/B только с сервера (автопересечение С/Ф
 * на калиброванной трассе). → { row } | { code }
 */
function sanitizeLap(body, pilot, trackId) {
  const v = verifyLap(body, trackId, Date.now());
  if (!v.ok) return { code: v.code };
  if (v.tMs < trackMinLapMs(trackId) || v.tMs > LAP_MAX_MS) return { code: 'speed_flag' };
  return { row: lapRowFrom(body, pilot, trackId, v), geo: v.geo || null };
}

/** v104: круг для комнаты (внутри экипажа): калиброванная трасса — строгий зачёт; иначе — автокруг с
 * A/B по сырым точкам (время клиента в пределах физики), valid только при A/B. → { row } | { code } */
function sanitizeRoomLap(body, pilot, trackId) {
  const strict = verifyLap(body, trackId, Date.now());
  if (strict.ok) {
    if (strict.tMs < trackMinLapMs(trackId) || strict.tMs > LAP_MAX_MS) return { code: 'speed_flag' };
    return { row: lapRowFrom(body, pilot, trackId, strict) };
  }
  const t = String(body?.t || '').trim();
  if (!/^\d{1,2}:[0-5]\d(\.\d{1,3})?$/.test(t)) return { code: strict.code };
  const tMs = parseLapMs(t);
  if (tMs == null || tMs < trackMinLapMs(trackId) || tMs > LAP_MAX_MS) return { code: 'speed_flag' };
  const loose = verifyLapLoose(body, Date.now(), tMs);
  const row = {
    name: safeName(pilot.name), car: '', t, ms: tMs, gps: true, // v312
    valid: !!loose.ok, srv: 1, at: Date.now(), pilotId: pilot.id || null,
  };
  if (loose.ok) Object.assign(row, loose.pass); else row.gpsQ = null;
  return { row };
}

function lapRowFrom(body, pilot, trackId, v) {
  const row = {
    name: safeName(pilot.name), // v312
    car: cleanLabel(body?.car, 80),
    t: fmtLapMsStr(v.tMs),
    ms: v.tMs,
    gps: true,
    valid: true,
    srv: 1,
    ...v.pass,
    th: v.hash,
    track: trackId,
    dist: v.dist,
    pilotId: pilot.id || null,
    at: Date.now(),
  };
  if (v.sectors && sectorsPlausible(v.sectors, v.tMs, trackId)) row.sectors = v.sectors;
  const wx = sanitizeWeather(body?.weather);
  if (wx) row.weather = wx;
  const av = sanitizeAvatar(body?.avatar);
  if (av) row.avatar = av;
  return row;
}

/** Cumulative → splits [S1,S2,S3]; null if incomplete. */
function sectorSplitsFromLap(lap) {
  const cum = lap && lap.sectors;
  if (!Array.isArray(cum) || cum.length < 2) return null;
  const c0 = Number(cum[0]);
  const c1 = Number(cum[1]);
  if (!Number.isFinite(c0) || !Number.isFinite(c1) || c1 <= c0 || c0 <= 0) return null;
  let c2 = cum[2] != null ? Number(cum[2]) : NaN;
  if (!Number.isFinite(c2) || c2 <= c1) {
    c2 = Number.isFinite(Number(lap.ms)) ? Number(lap.ms) : NaN;
  }
  if (!Number.isFinite(c2) || c2 <= c1) {
    // last resort: parse lap time string
    const fromT = parseLapMs(lap.t);
    c2 = fromT != null ? fromT : NaN;
  }
  if (!Number.isFinite(c2) || c2 <= c1) return null;
  return [c0, c1 - c0, c2 - c1];
}

function fmtSectorMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const sec = Math.max(0, ms) / 1000;
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const s = (sec % 60).toFixed(2).padStart(5, '0');
    return m + ':' + s;
  }
  return sec.toFixed(2) + 'с';
}

/**
 * Best A/B sector time per pilot for sectorIndex 0..2.
 * Rows must already be filtered for public tops honesty where possible.
 */
function buildSectorLeaderboard(rows, sectorIndex) {
  const idx = Math.max(0, Math.min(2, Number(sectorIndex) | 0));
  const best = new Map(); // key → row
  for (const r of rows || []) {
    if (!isAbLapRow(r)) continue;
    const sp = sectorSplitsFromLap(r);
    if (!sp || sp[idx] == null) continue;
    const key = r.pilotId ? ('id:' + r.pilotId) : ('n:' + String(r.name || '').toLowerCase());
    const ms = sp[idx];
    const prev = best.get(key);
    if (!prev || ms < prev.ms) {
      best.set(key, {
        name: safeName(r.name),
        car: String(r.car || '').slice(0, 80),
        pilotId: pubId(r.pilotId),
        gpsQ: r.gpsQ || null,
        weather: r.weather || null,
        at: r.at || null,
        ms,
        t: fmtSectorMs(ms),
        avatar: r.avatar || (prev && prev.avatar) || null,
        sector: idx,
      });
    } else if (prev && !prev.avatar && r.avatar) {
      prev.avatar = r.avatar;
    }
  }
  return [...best.values()].sort((a, b) => a.ms - b.ms).slice(0, 50);
}

/**
 * v314: аватарка с сайта (своё фото, data:image) главнее фото Telegram: TG-ссылка из поста / круга не затирает
 * загруженную на сайте картинку. Явная замена/сброс — только через PUT/DELETE /me/avatar (opts.force).
 * Без изменений KV не пишем (раньше каждый пост в чат = лишняя запись).
 */
async function rememberPilotMeta(kv, pilotId, name, avatar, opts = {}) {
  if (!pilotId) return;
  const key = 'pilotmeta:' + String(pilotId).slice(0, 64);
  let prev = {};
  const raw = await kv.get(key);
  if (raw) {
    try { prev = JSON.parse(raw) || {}; } catch { prev = {}; }
  }
  const prevAv = prev.avatar || null;
  let av = prevAv;
  if (opts.force) av = avatar || null;
  else if (avatar && !(String(prevAv || '').startsWith('data:') && !String(avatar).startsWith('data:'))) av = avatar;
  const nick = safeName(name || prev.nick);
  if (raw && av === prevAv && nick === prev.nick && Date.now() - (Number(prev.at) || 0) < 86400000) return;
  const next = { nick, avatar: av, at: Date.now() };
  await kv.put(key, JSON.stringify(next), { expirationTtl: SESS_TTL });
}

async function enrichSectorAvatars(kv, rows) {
  const need = [];
  for (const r of rows) {
    if (r && r.pilotId && !r.avatar) need.push(r);
  }
  if (!need.length) return rows;
  await Promise.all(
    need.map(async (r) => {
      try {
        const raw = await kv.get('pilotmeta:' + r.pilotId);
        if (!raw) return;
        const meta = JSON.parse(raw);
        if (meta && meta.avatar) r.avatar = meta.avatar;
        if (meta && meta.nick && (!r.name || r.name === 'пилот')) r.name = safeName(meta.nick);
      } catch (_) {}
    })
  );
  return rows;
}

const PULSE_CH = ['gen', 'runs', 'tracks', 'q'];
const PULSE_IMG_RE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const PULSE_IMG_TTL = 365 * 86400; // v312: фото поста; при удалении / вытеснении поста ключ удаляется сразу
const PULSE_IMG_DAY = 30; // v312: фото в чат на пилота в сутки
/** v258: замер внутри сообщения — {d: дисциплина, t: секунды, src: chip|phone, car}. ok (в топе) ставит только сервер. */
function sanitizeRunAtt(r) {
  if (!r || typeof r !== 'object') return null;
  const d = dragDisc(r.d); const t = Number(r.t);
  if (!d || !Number.isFinite(t) || t < DRAG_DISCIPLINES[d].lo || t > DRAG_DISCIPLINES[d].hi) return null;
  const car = cleanLabel(r.car, 60);
  return { d, t: Math.round(t * 100) / 100, src: r.src === 'chip' ? 'chip' : 'phone', car: car && !containsPhone(car) ? car : '' };
}
function publicRunAtt(r) {
  const x = sanitizeRunAtt(r); if (!x) return null;
  return { ...x, ...(r.ok === 1 && hasDeviceProof(r) ? { ok: 1 } : {}) };
}
/** v258: замер подтверждается, если такой же результат пилота лежит в топе (A/B или C). Источник — из строки топа. */
async function verifyRunAtt(kv, pid, run) {
  for (const c of ['ab', 'c']) {
    const rows = await readList(kv, boardKey('drag', run.d, c));
    const r = rows.find((x) => publicEligible(x) && x.pilotId === pid && Math.abs(Number(x.t) - run.t) < 0.006);
    if (r && hasDeviceProof(r)) { run.ok = 1; run.src = r.src === 'ext' ? 'chip' : 'phone'; if (!run.car && typeof r.car === 'string') run.car = cleanLabel(r.car, 60); return run; }
  }
  run.src = 'phone'; // неподтверждённый — никогда не «чип»
  return run;
}
function sanitizePulse(body, pilot) {
  const text = cleanText(body?.text, 280);
  const run = sanitizeRunAtt(body?.run);
  if (!text && !run) return null;
  const img = body?.img ? String(body.img) : '';
  const car = cleanLabel(body?.car, 80);
  const okImg = PULSE_IMG_RE.test(img) && img.length <= 200_000;
  return {
    // v80: id is always server-generated (a client-chosen id could collide with / shadow another post)
    id: Date.now().toString(36) + '-' + randB36(8),
    // v312: ник — только из аккаунта (body.who игнорируется: им можно было писать от чужого имени)
    who: safeName(pilot.name, '') || 'Пилот',
    text,
    // v312: фото не лежит в ленте (15 фото по 200 КБ вытесняли весь чат) — отдельный ключ pimg:<id>, в ленте флаг
    img: null,
    ...(okImg ? { hasImg: 1, _img: img } : {}),
    car: car && !containsPhone(car) ? car : '',
    at: Date.now(),
    likes: [],
    cc: 0,
    pilotId: pilot.id || null,
    ...(run ? { run } : {}),
    // v205: раздел чата (gen|runs|tracks|q) и трасса для «Треки»; старые посты без поля → «Общий»
    ...(PULSE_CH.includes(body?.ch) && body.ch !== 'gen' ? { ch: body.ch } : {}),
    ...(body?.ch === 'tracks' && slugOk(body?.trk) ? { trk: String(body.trk) } : {}),
    // v134: клиентский id сообщения — для безопасного повтора (дубль не создаётся); виден только автору
    ...(PULSE_CID_RE.test(String(body?.cid || '')) ? { cid: String(body.cid) } : {}),
  };
}

/**
 * Public pulse post: whitelisted. v83: likes are published as a count + `liked` (for the viewer) —
 * the list of account ids who liked stays server-side (audit §3.7).
 */
function publicPulse(p, viewer = '') {
  if (!p || typeof p !== 'object') return null;
  const likes = Array.isArray(p.likes) ? p.likes : [];
  const car = typeof p.car === 'string' ? cleanLabel(p.car, 80) : '';
  return {
    id: p.id,
    who: safeName(p.who, 'Пилот'),
    text: String(p.text || ''),
    img: null, // v312: картинки — только через GET /pulse/:id/img
    hasImg: !!(p.img || p.hasImg),
    car: car && !containsPhone(car) ? car : '',
    at: p.at || null,
    likeCount: likes.length,
    liked: !!(viewer && likes.includes(viewer)),
    commentCount: Math.max(0, Number(p.cc) || 0),
    pilotId: pubId(p.pilotId),
    ch: PULSE_CH.includes(p.ch) ? p.ch : 'gen',
    ...(p.run ? (() => { const r = publicRunAtt(p.run); return r ? { run: r } : {}; })() : {}),
    ...(p.auto ? { auto: 1 } : {}),
    ...(p.lc && typeof p.lc === 'object' && p.lc.text ? { lc: { who: safeName(p.lc.who, 'Пилот'), text: String(p.lc.text).slice(0, 140), at: Number(p.lc.at) || null } } : {}),
    ...(typeof p.best === 'string' && /^[a-z0-9]{4,40}$/.test(p.best) ? { best: p.best } : {}),
    ...(p.ch === 'tracks' && typeof p.trk === 'string' && slugOk(p.trk) ? { trk: p.trk } : {}),
    ...(p.pp && typeof p.pp === 'object' ? { pp: p.pp } : {}),
    ...(typeof p._ava === 'string' ? { ava: p._ava } : {}),
    ...nickBadges(p),
    ...(viewer && p.cid && p.pilotId === viewer ? { cid: p.cid } : {}),
  };
}

/** v314: значки у ника (номер #NN и титул сезона) — из attachPass, только проверенные поля. */
function nickBadges(r) {
  const o = {};
  if (Number.isInteger(r && r.pn) && r.pn >= 1 && r.pn <= 99) o.pn = r.pn;
  if (r && r.sw && typeof r.sw.label === 'string') o.sw = { label: String(r.sw.label).slice(0, 40) };
  return o;
}

function publicPulseList(rows, viewer = '') {
  return (rows || []).map((p) => publicPulse(p, viewer)).filter(Boolean);
}

/* ———————————————————— Paddock comments (v83) ———————————————————— */
function pcomLast(list) { const c = (list || []).filter(Boolean).slice(-1)[0]; return c ? { who: c.who, text: String(c.text || '').slice(0, 140), at: c.at } : null; }
const COMMENT_MAX = 500;
const COMMENTS_PER_POST = 300;
const POST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COMMENT_ID_RE = /^[a-z0-9]{6,24}$/;

/** Public comment: no raw ids beyond the (already public) account uuid; `mine` for the viewer. */
function publicComment(c, viewer = '') {
  if (!c || typeof c !== 'object') return null;
  return {
    id: String(c.id || ''),
    who: safeName(c.who, 'Пилот'),
    pilotId: pubId(c.pilotId),
    text: String(c.text || ''),
    at: Number(c.at) || null,
    mine: !!(viewer && c.pilotId === viewer),
    ...(typeof c._ava === 'string' ? { ava: c._ava } : {}),
    ...(c.pp && typeof c.pp === 'object' ? { pp: c.pp } : {}),
    ...nickBadges(c),
  };
}

/* ———————————————————— Public pilot profile (v83) ———————————————————— */
/** Per-pilot index of tops keys they posted to (so a profile never needs a KV list scan). */
async function indexPilotTop(kv, pid, kind, id) {
  if (!isPilotUuid(pid) || !slugOk(id)) return;
  const key = 'ptops:' + pid;
  const idx = (await kvJson(kv, key)) || {};
  const list = Array.isArray(idx[kind]) ? idx[kind] : [];
  if (list[0] === id) return;
  idx[kind] = [id, ...list.filter((x) => x !== id)].slice(0, 20);
  await kv.put(key, JSON.stringify({ s: idx.s || [], l: idx.l || [] }));
}

async function buildPilotProfile(kv, pid, viewer) {
  const rec = await loadPilot(kv, pid);
  if (!rec) return null;
  const meta = (await kvJson(kv, 'pilotmeta:' + pid)) || {};
  const idx = (await kvJson(kv, 'ptops:' + pid)) || {};
  const cars = [];
  let lastCar = { at: 0, car: '' };
  const seen = (r) => {
    if (r && r.car && typeof r.car === 'string' && (Number(r.at) || 0) > lastCar.at) lastCar = { at: Number(r.at) || 0, car: r.car };
  };
  // best 0–100 per car (public tops rules: GPS + valid)
  for (const carId of (Array.isArray(idx.s) ? idx.s : []).filter(slugOk).slice(0, 20)) {
    const rows = (await readList(kv, 'straight:' + carId)).filter((r) => r && r.pilotId === pid && isValidGpsRow(r));
    if (!rows.length) continue;
    rows.forEach(seen);
    const b = rows.reduce((a, r) => (Number(r.t) < Number(a.t) ? r : a));
    cars.push({ car: cleanLabel(b.car, 80), t: Number(b.t), at: b.at || null, gpsQ: b.gpsQ || null, weather: b.weather || null });
  }
  cars.sort((a, b) => a.t - b.t);
  // best lap + best sectors (A/B) per track
  const laps = [];
  for (const trackId of (Array.isArray(idx.l) ? idx.l : []).filter(slugOk).slice(0, 20)) {
    const rows = (await readList(kv, 'lap:' + trackId)).filter((r) => r && r.pilotId === pid && isValidGpsRow(r));
    if (!rows.length) continue;
    rows.forEach(seen);
    let best = null; let bestMs = Infinity;
    for (const r of rows) {
      const ms = parseLapMs(r.t);
      if (ms != null && ms < bestMs) { bestMs = ms; best = r; }
    }
    if (!best) continue;
    const sec = [null, null, null];
    for (const r of rows) {
      if (!isAbLapRow(r)) continue;
      const sp = sectorSplitsFromLap(r);
      if (!sp) continue;
      sp.forEach((v, i) => { if (Number.isFinite(v) && v > 0 && (sec[i] == null || v < sec[i])) sec[i] = Math.round(v); });
    }
    laps.push({
      trackId, t: String(best.t), ms: Math.round(bestMs), car: cleanLabel(best.car, 80),
      at: best.at || null, gpsQ: best.gpsQ || null, weather: best.weather || null,
      sectors: sec.some((v) => v != null) ? sec : null,
    });
  }
  laps.sort((a, b) => (b.at || 0) - (a.at || 0));
  // v84: best per straight-line discipline (global boards)
  const drag = {};
  for (const disc of Object.keys(DRAG_DISCIPLINES)) {
    const rows = (await readList(kv, 'drag:' + disc)).filter((r) => r && r.pilotId === pid && isValidGpsRow(r));
    if (!rows.length) continue;
    rows.forEach(seen);
    const b = rows.reduce((a, r) => (Number(r.t) < Number(a.t) ? r : a));
    drag[disc] = { car: cleanLabel(b.car, 80), carId: b.carId || null, t: Number(b.t), at: b.at || null, gpsQ: b.gpsQ || null };
  }
  // posts in the Paddock
  const pulse = await readList(kv, 'pulse');
  const mine = pulse.filter((r) => r && r.pilotId === pid).sort((a, b) => (b.at || 0) - (a.at || 0));
  mine.forEach(seen);
  const likesReceived = mine.reduce((n, r) => n + (Array.isArray(r.likes) ? r.likes.length : 0), 0);
  // Only the owner can see a model that has never appeared publicly.
  const model = viewer === pid ? (await loadMyCar(kv, pid, ROOM_H))?.model : '';
  const label = model || lastCar.car;
  const car = label && !containsPhone(label) ? cleanLabel(label, 80) : '';
  return {
    pilotId: pid,
    nick: safeName(rec.nick || meta.nick, 'Пилот'),
    avatar: sanitizeAvatar(meta.avatar) || null,
    banner: publicBanner(rec),
    carPhoto: publicCarPhoto(rec), // v132
    car,
    best: { zeroHundred: cars, laps, drag },
    postCount: mine.length,
    likesReceived,
    posts: publicPulseList(mine.slice(0, 20), viewer),
    music: (await loadMusic(kv, pid, MUSIC_H)).map(publicTrack), // v115
  };
}

function shareId() {
  return Date.now().toString(36) + randB36(10);
}

/** Pulse list is one KV value: keep it ≤ ~3 MB (images!) so reads stay cheap and writes never hit the 25 MB cap. */
/* ———————————————————— Share card payload (whitelist) ———————————————————— */
function sanitizeSharePayload(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {
    brand: 'PITLANE',
    car: cleanLabel(p.car, 80) || '—',
    nick: safeName(p.nick),
    type: p.type === 'lap' || p.type === 'круг' ? 'lap' : (p.type === '402m' ? '402m' : '0-100'),
    track: cleanLabel(p.track, 80),
    time: cleanLabel(p.time, 24) || '—',
    valid: p.valid !== false,
    at: boundedNum(p.at, 0, 4e12) ?? Date.now(),
    date: cleanLabel(p.date, 40),
  };
  if (p.gpsQ === 'A' || p.gpsQ === 'B' || p.gpsQ === 'C') out.gpsQ = p.gpsQ;
  const acc = boundedNum(p.avgAcc, 0, 1000); if (acc != null) out.avgAcc = acc;
  const hz = boundedNum(p.hz, 0, 100); if (hz != null) out.hz = hz;
  const wx = sanitizeWeather(p.weather); if (wx) out.weather = wx;
  { const w = publicWx(p.wx); if (w) out.wx = w; } // v128: строка погоды метеосервиса
  if (typeof p.paint === 'string' && /^#[0-9a-f]{3,8}$/i.test(p.paint)) out.paint = p.paint;
  if (slugOk(p.trackId)) out.trackId = String(p.trackId);
  if (Array.isArray(p.sectors)) {
    const sec = p.sectors.slice(0, 3).map((x) => boundedNum(x, 0, LAP_MAX_MS));
    if (sec.every((x) => x != null)) out.sectors = sec;
  }
  const ms = boundedNum(p.ms, 0, LAP_MAX_MS); if (ms != null) out.ms = ms;
  // v89: ghost race line («Побил на 0.42 с») + who the ghost was
  const gl = cleanLabel(p.ghost, 60); if (gl) out.ghost = gl;
  const gv = cleanLabel(p.ghostVs, 40); if (gv) out.ghostVs = gv;
  // v111: delta to the pilot's own best (seconds, signed) or «first here»; duel id for the «В дуэль» deep link.
  // No raw track / GPS points are ever stored on a share card.
  const pbD = boundedNum(p.pbD, -600, 600);
  if (pbD != null) out.pbD = Math.round(pbD * 1000) / 1000;
  else if (p.pbFirst === true) out.pbFirst = true;
  if (typeof p.duelId === 'string' && /^d[a-z0-9]{6,40}$/.test(p.duelId)) out.duelId = p.duelId;
  // v112: delta to the best real stock time of the same model (or «no stock time yet») + weakest sector vs own best
  const stD = boundedNum(p.stD, -600, 600);
  const stLab = cleanLabel(p.stLab, 24);
  if (stD != null && stLab) { out.stD = Math.round(stD * 1000) / 1000; out.stLab = stLab; }
  else if (p.stNone === true) out.stNone = true;
  const secI = boundedNum(p.secI, 0, 2); const secD = boundedNum(p.secD, 0, 600);
  if (secI != null && Number.isInteger(secI) && secD != null) { out.secI = secI; out.secD = Math.round(secD * 1000) / 1000; }
  else if (p.secOk === true) out.secOk = true;
  if (PREP_CLASSES.includes(p.prep)) out.prep = p.prep; // v113: класс со слов пилота
  if (TYRE_TYPES.includes(p.tyreT)) out.tyreT = p.tyreT;
  // v117: график разгона на карточке — только кривая скорости по времени (без координат) + отметки [сек, км/ч]
  if (out.type !== 'lap') {
    const c = p.curve;
    const cs = c && typeof c === 'object' ? boundedNum(c.s, 0.5, 120) : null;
    if (cs != null && Array.isArray(c.v) && c.v.length >= 2 && c.v.length <= 64) {
      const v = c.v.map((x) => boundedNum(x, 0, 500));
      if (v.every((x) => x != null)) out.curve = { s: Math.round(cs * 10) / 10, v: v.map((x) => Math.round(x)) };
    }
    if (p.splits && typeof p.splits === 'object' && !Array.isArray(p.splits)) {
      const sp = {};
      for (const k of SHARE_SPLIT_KEYS) {
        const r = p.splits[k];
        if (!Array.isArray(r)) continue;
        const sec = boundedNum(r[0], 0.001, 600); const kmh = boundedNum(r[1], 0, 500);
        if (sec != null && kmh != null) sp[k] = [Math.round(sec * 1000) / 1000, Math.round(kmh)];
      }
      if (Object.keys(sp).length) out.splits = sp;
    }
  }
  return out;
}
/**
 * v312: карточка «подтверждена», только если такой результат этого пилота лежит в топе (сервер его зачёл).
 * → { ok, gpsQ } ; иначе ok:false (карточка помечается «не подтверждено»).
 */
async function shareRunMatch(kv, pid, out) {
  if (!isPilotUuid(pid)) return { ok: false };
  if (out.type === 'lap') {
    if (!out.trackId) return { ok: false };
    const ms = out.ms != null ? out.ms : parseLapMs(String(out.time || '').replace(/\s.*$/, ''));
    if (!(ms > 0)) return { ok: false };
    const tol = Math.max(150, ms * 0.005);
    for (const c of ['ab', 'c']) {
      const r = (await readList(kv, boardKey('lap', out.trackId, c))).find((x) => x && x.pilotId === pid && (c === 'c' ? isClassCRow(x) : isValidGpsRow(x)) && Math.abs(lapMsOf(x) - ms) <= tol);
      if (r && hasDeviceProof(r)) return { ok: true, gpsQ: r.gpsQ };
    }
    return { ok: false };
  }
  const t = parseFloat(String(out.time || '').replace(',', '.'));
  if (!(t > 0)) return { ok: false };
  for (const c of ['ab', 'c']) {
    const r = (await readList(kv, boardKey('drag', out.type, c))).find((x) => x && x.pilotId === pid && (c === 'c' ? isClassCRow(x) : isValidGpsRow(x)) && Math.abs(Number(x.t) - t) < 0.006);
    if (r && hasDeviceProof(r)) return { ok: true, gpsQ: r.gpsQ };
  }
  return { ok: false };
}
const SHARE_SPLIT_KEYS = ['0-60', '0-100', '100-200', '0-200', '200-300', '0-300', '60ft', '201m', '402m'];

/**
 * Fixed-window counter in KV → true when over the limit. v80: the window no longer slides on every hit,
 * and once over the limit nothing is written (so a flood can't turn into a KV write flood).
 */
async function rateHit(kv, key, limit, ttlSec) {
  const now = Date.now();
  let n = 0;
  let exp = 0;
  const raw = await kv.get(key);
  if (raw) {
    try {
      const o = JSON.parse(raw);
      n = Number(o.n) || 0;
      exp = Number(o.exp) || 0;
    } catch {
      n = Number(raw) || 0;
    }
  }
  if (!exp || exp <= now) { n = 0; exp = now + ttlSec * 1000; }
  if (n >= limit) return true;
  n += 1;
  await kv.put(key, JSON.stringify({ n, exp }), { expirationTtl: Math.max(60, Math.ceil((exp - now) / 1000)) });
  return false;
}

/**
 * v312: лимиты по IP (в т.ч. анонимные запросы) — через Workers Rate Limiting (RL_READ / RL_WRITE, в памяти колоации,
 * без записей KV): раньше каждый анонимный запрос писал счётчик в KV и мог выбрать суточную квоту записей.
 * Окно и порог — как у привязки (wrangler.toml: чтение 240/мин, запись 40/мин), отдельный счётчик на каждый ключ.
 * Нет привязки (тесты / локально) или она упала → прежний KV-счётчик.
 */
const RL_READ_KEY_RE = /^rl:(stock|chalg|music|pnum|season|cseason|stampg|shopf|nickchk):/;
async function ipHit(env, key, limit, ttlSec) {
  const rl = env && env[RL_READ_KEY_RE.test(key) ? 'RL_READ' : 'RL_WRITE'];
  if (rl && typeof rl.limit === 'function') {
    try { const { success } = await rl.limit({ key }); return !success; } catch (_) {}
  }
  return rateHit(env.PITLANE, key, limit, ttlSec);
}
const isIpKey = (key) => /^rl:[a-z0-9]+:ip:/.test(String(key));

/** Several KV windows at once; returns a 429 Response or null. v312: ключи *:ip:* — через ipHit (без KV). */
async function limitOr429(env, headers, rules) {
  for (const [key, limit, ttl] of rules) {
    if (isIpKey(key) ? await ipHit(env, key, limit, ttl) : await rateHit(env.PITLANE, key, limit, ttl)) {
      return json({ error: 'rate limit', retry: ttl }, 429, { ...headers, 'Retry-After': String(ttl) });
    }
  }
  return null;
}

/** Normalize RU mobiles to 11 digits starting with 7 (no +). */
function normPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  else if (d.length === 10) d = '7' + d;
  return d;
}

function isDemoSms(env) {
  // Explicit "1" only — unset/other treated as off when deploying prod with SMS_DEMO=0 var.
  // Legacy: if var missing entirely, default off after this release (wrangler.toml sets "0").
  return String(env.SMS_DEMO ?? '0') === '1';
}

function twilioConfigured(env) {
  return !!(env.TWILIO_SID && env.TWILIO_TOKEN && env.TWILIO_FROM);
}

/** Send OTP via Twilio. Never logs the code. Returns { ok, status }. */
async function sendTwilioSms(env, phone, code) {
  const sid = env.TWILIO_SID;
  const token = env.TWILIO_TOKEN;
  const from = env.TWILIO_FROM;
  if (!sid || !token || !from) return { ok: false, status: 0, reason: 'missing_creds' };
  const to = phone.startsWith('+') ? phone : '+' + phone;
  const body = new URLSearchParams({
    To: to,
    From: from,
    Body: 'Pitlane код: ' + code,
  });
  const auth = btoa(sid + ':' + token);
  let res;
  try {
    res = await fetch(
      'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json',
      {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + auth,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      }
    );
  } catch (_) {
    return { ok: false, status: 0, reason: 'network' };
  }
  if (!res.ok && isDemoSms(env)) {
    // Dev only: surface Twilio HTTP status, never body (may echo To/From)
    console.warn('twilio sms failed', res.status);
  }
  return { ok: res.ok, status: res.status };
}


const DUEL_TTL = 7 * 24 * 60 * 60; // 7 days
const DUEL_TTL_MS = DUEL_TTL * 1000;

/** KV TTL for a duel record: its own expiry + 1 day grace (v89: 1/3/7-day duels). */
function duelKvTtl(d) {
  const left = Math.ceil(((Number(d?.expiresAt) || Date.now() + DUEL_TTL_MS) - Date.now()) / 1000);
  return Math.max(86400, Math.min(DUEL_TTL + 86400, left + 86400));
}

function duelId() {
  return 'd' + Date.now().toString(36) + randB36(10);
}

function parseLapMs(t) {
  const m = String(t || '').trim().match(/^(\d+):(\d{2})(?:\.(\d+))?$/);
  if (!m) return null;
  const min = Number(m[1]);
  const sec = Number(m[2]);
  const frac = m[3] ? Number('0.' + m[3]) : 0;
  if (!Number.isFinite(min) || !Number.isFinite(sec)) return null;
  return (min * 60 + sec + frac) * 1000;
}

function runScoreMs(type, run) {
  if (!run) return null;
  if (type === 'drag') {
    const t = Number(run.t);
    return Number.isFinite(t) && t > 0 ? t * 1000 : null;
  }
  const ms = Number(run.ms);
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  return parseLapMs(run.t);
}

function refreshDuelStatus(d) {
  if (!d) return d;
  const now = Date.now();
  if (d.status !== 'ready' && d.expiresAt && now > d.expiresAt) {
    d.status = 'expired';
    d.winner = null;
    return d;
  }
  if (d.creatorRun && d.challengerRun && d.status !== 'expired') {
    d.status = 'ready';
    const a = runScoreMs(d.type, d.creatorRun);
    const b = runScoreMs(d.type, d.challengerRun);
    if (a == null || b == null) d.winner = null;
    else if (a < b) d.winner = 'creator';
    else if (b < a) d.winner = 'challenger';
    else d.winner = 'tie';
  } else if (d.status !== 'expired') {
    d.status = 'open';
    d.winner = null;
  }
  return d;
}

/** v104: забег дуэли — тот же серверный зачёт (A/B, без симулятора; спринт — только внешний ≥10 Гц). */
function sanitizeDuelRun(body, pilot, type, trackId, disc) {
  if (type === 'drag') {
    const res = sanitizeDrag(body, pilot, disc && DRAG_DISCIPLINES[disc] ? disc : '0-100');
    if (res.code) return { code: res.code };
    const row = res.row;
    return {
      name: row.name,
      car: row.car,
      t: row.t,
      gps: true,
      valid: true,
      gpsQ: row.gpsQ,
      cls: row.cls === 'c' ? 'c' : 'ab',
      src: row.src, n: row.n, th: row.th,
      avgAcc: row.avgAcc,
      hz: row.hz,
      weather: row.weather || null,
      pilotId: pilot.id || null,
      at: Date.now(),
    };
  }
  if (type === 'lap') {
    const res = sanitizeLap(body, pilot, trackId);
    if (res.code) return { code: res.code };
    const row = res.row;
    return {
      name: row.name,
      car: row.car,
      t: row.t,
      gps: true,
      valid: true,
      gpsQ: row.gpsQ,
      cls: row.cls === 'c' ? 'c' : 'ab',
      src: row.src, n: row.n, th: row.th, ms: row.ms,
      avgAcc: row.avgAcc,
      hz: row.hz,
      weather: row.weather || null,
      dist: row.dist,
      ...(Array.isArray(row.sectors) ? { sectors: row.sectors } : {}),
      pilotId: pilot.id || null,
      at: Date.now(),
    };
  }
  return null;
}

/**
 * Who is acting (duels / crews / check-in). Authenticated → account uuid (body can't override).
 * Guests → device id (dev_…) from header/body; phone-shaped or account-uuid guest ids are refused.
 */
function pilotLabel(pilot, body) {
  const name = safeName(pilot.name); // v312: только ник аккаунта (body.nick / createdBy игнорируются)
  if (pilot.authed && pilot.id) return { id: pilot.id, name };
  // v104: гостей больше нет — дуэли / экипажи / отметки только с аккаунтом
  return { id: '', name };
}

/** Requester identity for "is this mine" checks (account uuid or guest device id), '' if none. */
function viewerId(pilot) {
  if (pilot.authed && pilot.id) return pilot.id;
  return '';
}

function publicWho(w) {
  if (!w) return null;
  return { id: pubId(w.id), name: safeName(w.name) };
}

function publicDuel(d) {
  if (!d) return d;
  return {
    id: d.id,
    type: d.type,
    trackId: d.trackId || null,
    note: String(d.note || ''),
    status: d.status,
    createdAt: d.createdAt,
    expiresAt: d.expiresAt,
    createdBy: publicWho(d.createdBy),
    challenger: publicWho(d.challenger),
    creatorRun: d.creatorRun ? publicTopRow(d.creatorRun) : null,
    challengerRun: d.challengerRun ? publicTopRow(d.challengerRun) : null,
    winner: d.winner || null,
    days: d.days || 7,
    ghostId: d.ghostId || null,
    disc: d.disc || null,
    cls: duelCls(d),
    to: d.to ? publicWho(d.to) : null,
  };
}
/** v118: класс дуэли — задан при создании, иначе по первому заезду (старые заезды без cls = A/B). */
function runCls(r) { return r && r.cls === 'c' ? 'c' : 'ab'; }
function duelCls(d) {
  if (!d) return null;
  if (d.cls === 'c' || d.cls === 'ab') return d.cls;
  const first = d.creatorRun || d.challengerRun;
  return first ? runCls(first) : null;
}


const CREW_MAX = 10;

function crewId() {
  return 'c' + Date.now().toString(36) + randB36(10);
}

function inviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return [...a].map((b) => alphabet[b % alphabet.length]).join('');
}

function monthKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function monthStartMs(ts = Date.now()) {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

async function indexCrewMine(kv, pilotId, crewIdVal) {
  if (!pilotId || !crewIdVal) return;
  const ikey = 'crewidx:' + pilotId;
  let idx = [];
  try {
    const raw = await kv.get(ikey);
    if (raw) idx = JSON.parse(raw);
    if (!Array.isArray(idx)) idx = [];
  } catch {
    idx = [];
  }
  idx.unshift(crewIdVal);
  idx = [...new Set(idx)].slice(0, 40);
  await kv.put(ikey, JSON.stringify(idx));
}

/** Public crew. The invite code is shown to members only (it used to leak to anyone with the crew id). */
function publicCrew(c, viewer) {
  if (!c) return null;
  const isMember = !!viewer && (c.members || []).some((m) => m.pilotId === viewer);
  return {
    id: c.id,
    name: safeName(c.name, 'экипаж'),
    trackId: c.trackId,
    inviteCode: isMember ? c.inviteCode : undefined,
    createdBy: publicWho(c.createdBy),
    members: (c.members || []).map((m) => ({
      pilotId: pubId(m.pilotId),
      nick: safeName(m.nick),
      joinedAt: m.joinedAt || null,
    })),
    createdAt: c.createdAt,
    memberCount: (c.members || []).length,
  };
}

async function buildCrewBoard(kv, crew) {
  const trackId = crew.trackId;
  const mk = monthKey();
  const start = monthStartMs();
  const rows = (await readList(kv, `lap:${trackId}`)).filter(isValidGpsRow);
  const bestByPilot = {};
  for (const r of rows) {
    if (!r?.pilotId) continue;
    if (r.gpsQ !== 'A' && r.gpsQ !== 'B') continue;
    if (r.valid === false) continue;
    const at = Number(r.at) || 0;
    if (at && at < start) continue;
    const ms = parseLapMs(r.t);
    if (ms == null) continue;
    const prev = bestByPilot[r.pilotId];
    if (!prev || ms < prev.ms) {
      bestByPilot[r.pilotId] = {
        time: r.t,
        ms,
        gpsQ: r.gpsQ,
        at: at || Date.now(),
        car: r.car || '',
        source: 'tops',
      };
    }
  }
  // merge stored memberBests for this month (client push)
  const stored = crew.memberBests || {};
  for (const [pid, b] of Object.entries(stored)) {
    if (!b || b.monthKey !== mk) continue;
    if (b.gpsQ !== 'A' && b.gpsQ !== 'B') continue;
    const ms = parseLapMs(b.time);
    if (ms == null) continue;
    const prev = bestByPilot[pid];
    if (!prev || ms < prev.ms) {
      bestByPilot[pid] = {
        time: b.time,
        ms,
        gpsQ: b.gpsQ,
        at: b.at || Date.now(),
        car: b.car || '',
        source: 'member',
      };
    }
  }

  const ranked = (crew.members || []).map((m) => {
    const best = bestByPilot[m.pilotId] || null;
    return {
      pilotId: pubId(m.pilotId),
      nick: safeName(m.nick),
      joinedAt: m.joinedAt,
      best: best
        ? { time: best.time, gpsQ: best.gpsQ, at: best.at, car: best.car, ms: best.ms }
        : null,
    };
  });
  ranked.sort((a, b) => {
    if (a.best && b.best) return a.best.ms - b.best.ms;
    if (a.best) return -1;
    if (b.best) return 1;
    return (a.joinedAt || 0) - (b.joinedAt || 0);
  });
  const withLap = ranked.filter((r) => r.best);
  const avgMs = withLap.length
    ? Math.round(withLap.reduce((s, r) => s + r.best.ms, 0) / withLap.length)
    : null;
  return {
    id: crew.id,
    name: safeName(crew.name, 'экипаж'),
    trackId: crew.trackId,
    month: mk,
    members: ranked,
    teamBadge: withLap.length,
    teamAvgMs: avgMs,
    memberCount: (crew.members || []).length,
  };
}



/** Cult RU tracks for session-of-day rotation (keep in sync with app.js TRACKS.cult). */
const CULT_SESSION_TRACKS = [
  { id: 'sochi', title: 'Сочи Автодром' },
  { id: 'moscow', title: 'Moscow Raceway' },
  { id: 'igora', title: 'Игора Драйв' },
  { id: 'kazan', title: 'Казань Ринг' },
  { id: 'smolensk', title: 'Смоленское кольцо' },
  { id: 'nring', title: 'NRING Нижний Новгород' },
  { id: 'adm', title: 'ADM Raceway Мячково' },
  { id: 'grozny', title: 'Fort Grozny Autodrom' },
  { id: 'redring', title: 'Красное Кольцо Красноярск' },
];

function moscowDateKey(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function dayHash(key) {
  let h = 2166136261;
  for (let i = 0; i < String(key).length; i++) {
    h ^= String(key).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pickSessionOfDay(manual) {
  const date = moscowDateKey();
  const mid = manual && typeof manual === 'object' ? String(manual.trackId || '').trim() : '';
  if (mid) {
    const found = CULT_SESSION_TRACKS.find((t) => t.id === mid);
    if (found) {
      return {
        trackId: found.id,
        title: String(manual.title || found.title).slice(0, 80),
        date,
        source: 'kv',
      };
    }
  }
  const idx = dayHash(date) % CULT_SESSION_TRACKS.length;
  const t = CULT_SESSION_TRACKS[idx];
  return { trackId: t.id, title: t.title, date, source: 'hash' };
}

function isAbLapRow(r) {
  return isValidGpsRow(r);
}

/**
 * v112: «сток» = класс подготовки, заявленный пилотом в «Моей машине» (prep:'stock' + уличные шины).
 * Эталон стока — только реальные серверно зачтённые A/B строки той же модели; никаких паспортных времён.
 */
/** v113: tops class filter — stock (street tyres) | st1 | st2 | semi (semi-slicks) | none (class not given). */
function prepFilter(q) {
  switch (q) {
    case 'stock': return isStockRow;
    case 'st1': case 'st2': return (r) => r.prep === q;
    case 'semi': return (r) => r.tyreT === 'semi';
    case 'none': return (r) => !r.prep;
    default: return () => true;
  }
}
function isStockRow(r) {
  return publicEligible(r) && r.prep === 'stock' && r.tyreT === 'street';
}
function sameModel(r, carId, model) {
  if (carId && r.carId) return r.carId === carId;
  const a = String(r.car || '').trim().toLowerCase();
  return !!a && !!model && a === model.trim().toLowerCase();
}
/** Best stock row for a lap track / drag discipline on the same model → public row | null. */
async function stockBest(kv, kind, ref, carId, model) {
  if (kind === 'lap') {
    const rows = (await readList(kv, 'lap:' + ref)).filter((r) => isStockRow(r) && sameModel(r, carId, model) && Number.isFinite(r.ms));
    rows.sort((a, b) => a.ms - b.ms);
    return rows[0] || null;
  }
  const rows = (await readList(kv, 'drag:' + ref)).filter((r) => isStockRow(r) && sameModel(r, carId, model) && Number.isFinite(Number(r.t)));
  rows.sort((a, b) => Number(a.t) - Number(b.t));
  return rows[0] || null;
}


/* ———————————————————— Telegram Login Widget ———————————————————— */

function telegramConfig(env) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const username = String(env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '');
  const m = token.match(/^(\d{3,20}):[\w-]{20,}$/);
  const placeholder = !username || /^(YOUR_|CHANGE|TODO|placeholder)/i.test(username);
  return {
    // Username is optional (only used for display / widget); the redirect flow needs just the bot id.
    enabled: !!m,
    botId: m ? m[1] : null,
    username: placeholder ? null : username,
  };
}

function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualStr(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * Verify Telegram Login Widget payload (https://core.telegram.org/widgets/login#checking-authorization):
 * data_check_string = all received fields except `hash`, sorted "key=value" joined by "\n";
 * secret_key = SHA256(bot_token); valid iff hex(HMAC_SHA256(data_check_string, secret_key)) == hash.
 * Also: auth_date must be fresh (< maxAgeSec) and not in the future.
 */
async function verifyTelegramAuth(data, botToken, opts = {}) {
  // v80: Login Widget payload comes straight back from oauth.telegram.org → 1 h is plenty (was 24 h)
  const maxAgeSec = opts.maxAgeSec || 3600;
  const nowSec = opts.nowSec || Math.floor(Date.now() / 1000);
  if (!botToken) return { ok: false, error: 'Telegram not configured', status: 503 };
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'bad payload', status: 400 };
  const hash = String(data.hash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { ok: false, error: 'bad hash', status: 401 };
  const keys = Object.keys(data)
    .filter((k) => k !== 'hash' && data[k] != null && (typeof data[k] === 'string' || typeof data[k] === 'number'))
    .sort();
  if (keys.length > 16) return { ok: false, error: 'bad payload', status: 400 };
  const dcs = keys.map((k) => k + '=' + data[k]).join('\n');
  const enc = new TextEncoder();
  const secret = await crypto.subtle.digest('SHA-256', enc.encode(String(botToken)));
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = bytesToHex(await crypto.subtle.sign('HMAC', key, enc.encode(dcs)));
  if (!timingSafeEqualStr(sig, hash)) return { ok: false, error: 'bad hash', status: 401 };
  const authDate = Number(data.auth_date);
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, error: 'bad auth_date', status: 401 };
  if (nowSec - authDate > maxAgeSec) return { ok: false, error: 'auth expired', status: 401 };
  if (authDate - nowSec > 300) return { ok: false, error: 'bad auth_date', status: 401 };
  const id = String(data.id || '');
  if (!/^\d{1,20}$/.test(id)) return { ok: false, error: 'bad id', status: 400 };
  const photo = String(data.photo_url || '');
  return {
    ok: true,
    id,
    username: data.username ? String(data.username).replace(/[^\w]/g, '').slice(0, 32) : null,
    firstName: data.first_name ? String(data.first_name).slice(0, 48) : null,
    lastName: data.last_name ? String(data.last_name).slice(0, 48) : null,
    photoUrl: /^https:\/\/[\w.-]*(telegram\.org|t\.me|telesco\.pe)\//i.test(photo) && photo.length <= 500 ? photo : null,
    authDate,
  };
}

/**
 * Verify Telegram Mini App initData (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 * data_check_string = all fields except `hash` (and `signature` is kept, per spec only `hash` is excluded), sorted "k=v" joined by "\n";
 * secret_key = HMAC_SHA256(key="WebAppData", msg=bot_token); valid iff hex(HMAC_SHA256(key=secret_key, msg=dcs)) == hash.
 */
const TMA_LOGIN_MAX_AGE_S = 3600;
async function verifyTmaInitData(initData, botToken, opts = {}) {
  const maxAgeSec = opts.maxAgeSec || 86400;
  const nowSec = opts.nowSec || Math.floor(Date.now() / 1000);
  if (!botToken) return { ok: false, error: 'Telegram not configured', status: 503 };
  if (typeof initData !== 'string' || !initData || initData.length > 8192) return { ok: false, error: 'bad initData', status: 400 };
  let params;
  try { params = new URLSearchParams(initData); } catch (_) { return { ok: false, error: 'bad initData', status: 400 }; }
  const hash = String(params.get('hash') || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { ok: false, error: 'bad hash', status: 401 };
  const pairs = [];
  for (const [k, v] of params.entries()) if (k !== 'hash') pairs.push([k, v]);
  if (pairs.length > 32) return { ok: false, error: 'bad initData', status: 400 };
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dcs = pairs.map(([k, v]) => k + '=' + v).join('\n');
  const enc = new TextEncoder();
  const k1 = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', k1, enc.encode(String(botToken)));
  const k2 = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = bytesToHex(await crypto.subtle.sign('HMAC', k2, enc.encode(dcs)));
  if (!timingSafeEqualStr(sig, hash)) return { ok: false, error: 'bad hash', status: 401 };
  const authDate = Number(params.get('auth_date'));
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, error: 'bad auth_date', status: 401 };
  if (nowSec - authDate > maxAgeSec) return { ok: false, error: 'auth expired', status: 401 };
  if (authDate - nowSec > 300) return { ok: false, error: 'bad auth_date', status: 401 };
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch (_) { user = null; }
  const id = user && user.id != null ? String(user.id) : '';
  if (!/^\d{1,20}$/.test(id)) return { ok: false, error: 'no user', status: 400 };
  const photo = String(user.photo_url || '');
  return {
    ok: true,
    id,
    username: user.username ? String(user.username).replace(/[^\w]/g, '').slice(0, 32) : null,
    firstName: user.first_name ? String(user.first_name).slice(0, 48) : null,
    lastName: user.last_name ? String(user.last_name).slice(0, 48) : null,
    photoUrl: /^https:\/\/[\w.-]*(telegram\.org|t\.me|telesco\.pe)\//i.test(photo) && photo.length <= 500 ? photo : null,
    startParam: String(params.get('start_param') || '').slice(0, 64) || null,
    authDate,
  };
}

/** Shared by /auth/telegram (login widget) and /auth/tma (Mini App): same `auth:tg:<id>` → same pilot uuid. */
async function loginTelegramUser(env, v, provider) {
  const full = [v.firstName, v.lastName].filter(Boolean).join(' ');
  const { pilot: rec, created } = await ensurePilotForProvider(env.PITLANE, 'tg', v.id, {
    nicks: [v.username, full, v.firstName].filter(Boolean), // v315: первый свободный
    photoUrl: v.photoUrl,
  });
  await backfillNick(env.PITLANE, rec); // v315: старые аккаунты попадают в индекс ников при входе
  const prov = (rec.providers || []).find((x) => x.type === 'tg');
  if (prov) prov.username = v.username || null;
  if (v.photoUrl && (!rec.photoRef || created)) rec.photoRef = v.photoUrl;
  rec.lastLogin = Date.now();
  // v104: вход = согласие с условиями и политикой (текст под кнопкой входа) — фиксируем дату и редакцию
  if (!rec.termsAt || rec.termsVer !== TERMS_VER) { rec.termsAt = Date.now(); rec.termsVer = TERMS_VER; }
  await savePilot(env.PITLANE, rec);
  const sess = await issueSession(env.PITLANE, rec, provider);
  return { ok: true, ...sess, pilotId: rec.id, nick: rec.nick, provider, created, user: ownerUser(rec), ...(rec.nkDup ? { nickDup: true } : {}) };
}

const TMA_PARAM_RE = /^(st|ch|duel|crew|room|team|lap|run|s|track|tops)_[A-Za-z0-9_-]{1,56}$/;

/** Bot API savePreparedInlineMessage → id for WebApp.shareMessage(). */
async function prepareTmaShare(env, v, body) {
  const tg = telegramConfig(env);
  const param = String(body?.param || '');
  if (!TMA_PARAM_RE.test(param)) return { status: 400, data: { ok: false, error: 'bad param' } };
  if (!tg.username) return { status: 503, data: { ok: false, error: 'bot username not configured' } };
  const text = cleanText(body?.text || 'PITLANE', 600).replace(/[<>]/g, '');
  const link = 'https://t.me/' + tg.username + '?startapp=' + encodeURIComponent(param);
  const result = {
    type: 'article',
    id: ('p' + Date.now().toString(36) + randB36(10)).slice(0, 64),
    title: cleanLabel(body?.title || 'PITLANE', 64) || 'PITLANE',
    description: text.split('\n')[0].slice(0, 120),
    input_message_content: { message_text: text + '\n' + link },
    reply_markup: { inline_keyboard: [[{ text: 'Открыть в PITLANE', url: link }]] },
  };
  const f = (env.__fetch || fetch);
  let res;
  try {
    res = await f('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/savePreparedInlineMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: Number(v.id), result,
        allow_user_chats: true, allow_bot_chats: false, allow_group_chats: true, allow_channel_chats: true,
      }),
    });
  } catch (_) {
    return { status: 502, data: { ok: false, error: 'telegram unreachable', link } };
  }
  const data = await res.json().catch(() => null);
  if (!data?.ok || !data.result?.id) return { status: 502, data: { ok: false, error: 'telegram: ' + String(data?.description || res.status).slice(0, 120), link } };
  return { status: 200, data: { ok: true, id: data.result.id, link } };
}

/* ———————————————————— Telegram bot @pitlane_official_bot (v81) ———————————————————— */

const APP_URL = 'https://dsssssz.github.io/pitlane/';

/** Webhook URL path segment derived from the secret (so the URL alone is also unguessable). */
function tgWebhookPath(secret) {
  return sha256Hex('pitlane-tg-webhook:' + String(secret)).slice(0, 32);
}

function tgEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* v99 copy: all bot texts live in ./botcopy.js (premium tone, HTML, escaped user text). */

/** Pure router: text → reply spec { method, payload } (chat id filled by caller). Exported for tests. */
function tgRoute(text, info) {
  const t = String(text || '').trim();
  const m = t.match(/^\/([a-z_]{1,32})(?:@[A-Za-z0-9_]{3,64})?(?:\s+([\s\S]*))?$/i);
  const cmd = m ? m[1].toLowerCase() : '';
  const arg = m && m[2] ? m[2].trim() : '';
  if (cmd === 'music' || (cmd === 'start' && arg === 'music')) {
    return { cmd: 'music', method: 'sendMessage', payload: { text: BOT_TEXT.music, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[webAppBtn('Открыть профиль', { view: 'account', skipIntro: '1' })]] } } };
  }
  if (cmd === 'start') {
    const param = TMA_PARAM_RE.test(arg) ? arg : '';
    const extra = param ? startPayloadLine(param, info) : '';
    const caption = extra ? extra + '\n' + COPY_RULE + '\n' + START_CAPTION : START_CAPTION;
    return {
      cmd,
      method: 'sendPhoto',
      payload: { photo: TG_BANNER_URL, caption, parse_mode: 'HTML', reply_markup: { inline_keyboard: mainMenuRows(param) } }, // v182: меню — приложение, PITLANE GPS, магазин, заказы, чип, вопросы
    };
  }
  const simple = simpleRoutes();
  const [body, row] = simple[cmd] || [BOT_TEXT.other, [webAppBtn('Открыть PITLANE', {})]];
  return {
    cmd: simple[cmd] ? cmd : 'other',
    method: 'sendMessage',
    payload: { text: body, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [row] } },
  };
}

/** Deep-link context for /start (team name for invites) — KV read only, never trusts the payload for anything else. */
async function startInfo(env, text) {
  try {
    const m = String(text || '').match(/^\/start(?:@\S+)?\s+(room|team)_([A-Za-z0-9_-]{1,56})$/i);
    if (!m) return null;
    let rid = m[2];
    if (m[1].toLowerCase() === 'room') rid = await env.PITLANE.get('roominv:' + m[2].toUpperCase());
    if (!rid || !/^r[a-z0-9]{10,24}$/.test(rid)) return null;
    const room = await kvJson(env.PITLANE, 'room:' + rid);
    if (!room || !(room.members || []).length) return null;
    return { name: safeName(room.name, 'команда'), members: room.members.length };
  } catch (_) { return null; }
}

/**
 * v184: флуд-контроль бота без записи в KV на каждое сообщение/нажатие. Раньше rl:tgchat / rl:tgcb = 1 запись KV на апдейт
 * (один аккаунт со скриптом ≈ 50+ записей/мин → квота KV и счёт). Биндинг Workers Rate Limiting считает в памяти колокации.
 * Нет биндинга (тесты/локально) → прежнее KV-окно.
 */
async function tgFlood(env, binding, key, kvKey, limit) {
  const rl = env && env[binding];
  if (rl && typeof rl.limit === 'function') return burstLimited(env, binding, key);
  return rateHit(env.PITLANE, kvKey, limit, 60);
}

async function tgCall(env, method, payload) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return { ok: false, description: 'no token' };
  const f = env.__fetch || fetch;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await f('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: ctrl.signal,
    });
    return (await res.json().catch(() => null)) || { ok: false, description: 'HTTP ' + res.status };
  } catch (err) {
    return { ok: false, description: String(err?.name || 'fetch failed') };
  } finally {
    clearTimeout(t);
  }
}

/** Send the reply for one incoming private message. Returns the route used (for tests/logs). */
async function tgHandleMessage(env, msg) {
  const chatId = msg?.chat?.id;
  if (msg?.chat?.type !== 'private' || !Number.isSafeInteger(chatId)) return null;
  // per-chat flood guard: 12 replies / minute, then silence (fixed window, no writes once over)
  // v184: per-chat flood guard without KV writes (Workers Rate Limiting binding RL_TGMSG, 12/min); KV window only as a fallback (tests/local)
  if (await tgFlood(env, 'RL_TGMSG', 'm:' + chatId, 'rl:tgchat:' + chatId, 12)) return { cmd: 'limited' };
  // v121: человек сам написал боту → ему можно присылать уведомления о его событиях (если вошёл через Telegram)
  await markStarted(env.PITLANE, chatId);
  {
    const tx = typeof msg.text === 'string' ? msg.text.trim() : '';
    const nm = tx.match(/^\/(stop_notify|start_notify)(?:@[A-Za-z0-9_]{3,64})?$/i);
    if (nm) {
      const stop = nm[1].toLowerCase() === 'stop_notify';
      await setChatStop(env.PITLANE, chatId, stop);
      const r = await tgCall(env, 'sendMessage', { chat_id: chatId, text: stop ? NOTIFY_BOT_TEXT.stopped : NOTIFY_BOT_TEXT.started, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[webAppBtn('Настройки в профиле', { view: 'account', skipIntro: '1' })]] } });
      return { cmd: nm[1].toLowerCase(), sent: !!r?.ok };
    }
  }
  // v182: шаг оформления заказа / поддержки (текст или контакт) — до остальных ответов
  if (typeof msg.text === 'string' || msg.contact) {
    const fl = await botFlowMessage(env, msg, BOT_H);
    if (fl) return fl;
  }
  // v182: экраны бота — магазин, мои заказы, чип, вопросы и поддержка, меню
  {
    const tx = typeof msg.text === 'string' ? msg.text.trim() : '';
    const tm = tx.match(/^\/track(?:@[A-Za-z0-9_]{3,64})?(?:\s+(\S+)\s+([A-Za-z0-9-]{6,40}))?$/i); // v226: админ — трек-номер
    if (tm) { const r = await botTrackCommand(env, msg, tm[1], tm[2], BOT_H); if (r) return r; }
    const hm = tx.match(/^\/hub(?:@[A-Za-z0-9_]{3,64})?$/i);
    if (hm) {
      const h = await ensureHub(env, chatId, BOT_H);
      if (msg.message_id) await tgCall(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id });
      return { cmd: 'hub', sent: !!h.ok, mode: h.mode, mid: h.mid || null, kind: h.kind || null, fallback: !!h.fallback };
    }
    const bm = tx.match(/^\/(shop|orders|chip|help|faq|menu|support|terms|cart)(?:@[A-Za-z0-9_]{3,64})?$/i) || (/^\/start(?:@\S+)?\s+(shop|orders|chip|faq|cart|support|terms)$/i.exec(tx));
    if (bm) { const r = await botCommand(env, msg, bm[1].toLowerCase(), BOT_H); if (r) return r; }
  }
  // v115: аудио → музыка в профиле автора сообщения
  const mus = await musicFromBot(env, msg, MUSIC_H);
  if (mus) {
    const r = await tgCall(env, 'sendMessage', { chat_id: chatId, text: mus.text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[webAppBtn(mus.kind === 'nologin' ? 'Открыть PITLANE и войти' : 'Открыть профиль', { view: 'account', skipIntro: '1' })]] } });
    return { cmd: 'music:' + mus.kind, sent: !!r?.ok };
  }
  const text = typeof msg.text === 'string' ? msg.text.slice(0, 512) : '';
  const route = tgRoute(text, await startInfo(env, text));
  // v183: /start — один экран: прошлое меню удаляется, приходит одно новое (и команда пользователя убирается)
  if (route.cmd === 'start') {
    const r = await botStart(env, msg, route, BOT_H);
    try {
      const h = await ensureHub(env, chatId, BOT_H);
      return { ...r, hub: h.mode || null, hubKind: h.kind || null, hubMid: h.mid || null };
    } catch (_) { return r; }
  }
  let r = await tgCall(env, route.method, { chat_id: chatId, ...route.payload });
  if (!r?.ok && route.method === 'sendPhoto') {
    // banner unreachable → same text without the photo
    const { photo, caption, ...rest } = route.payload;
    r = await tgCall(env, 'sendMessage', { chat_id: chatId, text: caption, ...rest, link_preview_options: { is_disabled: true } });
  }
  return { ...route, sent: !!r?.ok };
}

const BOT_NAME = 'PITLANE';

/** One-shot bot configuration (POST /tg/setup, admin-secret guarded). Idempotent. */
async function tgSetup(env, origin) {
  const secret = String(env.TG_WEBHOOK_SECRET || '');
  const out = {};
  const me = await tgCall(env, 'getMe', {});
  out.getMe = me?.ok ? { ok: true, username: me.result.username, first_name: me.result.first_name } : me;
  if (secret.length >= 32) {
    out.setWebhook = await tgCall(env, 'setWebhook', {
      url: origin + '/tg/webhook/' + tgWebhookPath(secret),
      secret_token: secret,
      allowed_updates: TG_ALLOWED_UPDATES,
      max_connections: 20,
    });
  } else {
    out.setWebhook = { ok: false, description: 'TG_WEBHOOK_SECRET missing/short' };
  }
  out.setMyCommands = await tgCall(env, 'setMyCommands', { commands: BOT_COMMANDS });
  out.setMyCommandsRu = await tgCall(env, 'setMyCommands', { commands: BOT_COMMANDS, language_code: 'ru' });
  out.setMyDescription = await tgCall(env, 'setMyDescription', { description: BOT_DESCRIPTION });
  out.setMyDescriptionRu = await tgCall(env, 'setMyDescription', { description: BOT_DESCRIPTION, language_code: 'ru' });
  out.setMyShortDescription = await tgCall(env, 'setMyShortDescription', { short_description: BOT_SHORT_DESCRIPTION });
  out.setMyShortDescriptionRu = await tgCall(env, 'setMyShortDescription', { short_description: BOT_SHORT_DESCRIPTION, language_code: 'ru' });
  out.setChatMenuButton = await tgCall(env, 'setChatMenuButton', { menu_button: MENU_BUTTON() });
  if (me?.ok && me.result.first_name !== BOT_NAME) out.setMyName = await tgCall(env, 'setMyName', { name: BOT_NAME });
  // verification
  const wh = await tgCall(env, 'getWebhookInfo', {});
  out.getWebhookInfo = wh?.ok
    ? { ok: true, urlSet: !!wh.result.url, urlMatches: !!secret && wh.result.url === origin + '/tg/webhook/' + tgWebhookPath(secret), pending: wh.result.pending_update_count, allowed: wh.result.allowed_updates, lastError: wh.result.last_error_message || null }
    : wh;
  out.getMyCommands = await tgCall(env, 'getMyCommands', { language_code: 'ru' });
  out.getMyDescription = await tgCall(env, 'getMyDescription', { language_code: 'ru' });
  out.getMyShortDescription = await tgCall(env, 'getMyShortDescription', { language_code: 'ru' });
  out.getChatMenuButton = await tgCall(env, 'getChatMenuButton', {});
  const me2 = await tgCall(env, 'getMe', {});
  out.getMeAfter = me2?.ok ? { username: me2.result.username, first_name: me2.result.first_name } : me2;
  return out;
}

/* ———————————————————— Feedback (v80) ———————————————————— */

const FEEDBACK_TYPES = { bug: 'Ошибка', idea: 'Идея', complaint: 'Жалоба', other: 'Другое' };
const FEEDBACK_TTL = 180 * 24 * 60 * 60; // ~180 days
const FEEDBACK_MIN_FORM_MS = 3000; // bots submit instantly
const FEEDBACK_SHOT_MAX = 400 * 1024; // decoded JPEG bytes

function b64DecodedLen(b64) {
  const s = String(b64 || '');
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}

/** → { spam:true } | { error } | { rec, shot } */
function sanitizeFeedback(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid body' };
  // honeypot: hidden «website» input, humans never fill it
  if (body.website != null && String(body.website).trim() !== '') return { spam: true };
  const elapsed = Number(body.elapsedMs);
  if (!Number.isFinite(elapsed) || elapsed < FEEDBACK_MIN_FORM_MS) return { spam: true };
  const type = Object.prototype.hasOwnProperty.call(FEEDBACK_TYPES, body.type) ? body.type : null;
  if (!type) return { error: 'bad type' };
  const text = cleanText(body.text, 2100);
  const len = [...text].length;
  if (len < 10) return { error: 'text too short', min: 10 };
  if (len > 2000) return { error: 'text too long', max: 2000 };
  const contact = cleanLabel(body.contact, 120);
  let shot = null;
  if (body.screenshot != null && body.screenshot !== '') {
    const m = String(body.screenshot).match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!m) return { error: 'screenshot must be JPEG' };
    if (!m[1].startsWith('/9j/')) return { error: 'screenshot must be JPEG' }; // FF D8 FF magic
    if (b64DecodedLen(m[1]) > FEEDBACK_SHOT_MAX) return { error: 'screenshot too large', max: FEEDBACK_SHOT_MAX };
    shot = m[1];
  }
  const d = body.diag && typeof body.diag === 'object' ? body.diag : {};
  const diag = {
    app: cleanLabel(d.app, 24),
    sw: cleanLabel(d.sw, 32),
    ua: cleanLabel(d.ua, 300),
    tier: ['high', 'medium', 'low'].includes(d.tier) ? d.tier : '',
    tma: d.tma === true,
    tgPlatform: cleanLabel(d.tgPlatform, 24),
    tab: /^[a-z0-9_-]{1,24}$/i.test(String(d.tab || '')) ? String(d.tab) : '',
    lang: /^[a-z]{2}(-[A-Za-z]{2})?$/.test(String(d.lang || '')) ? String(d.lang) : '',
    screen: /^\d{2,5}x\d{2,5}(@[\d.]{1,4})?$/.test(String(d.screen || '')) ? String(d.screen) : '',
    online: d.online === false ? false : true,
    queued: d.queued === true,
  };
  return { rec: { type, text, contact, diag }, shot };
}

function feedbackMessagePlain(rec, key) {
  const lines = [
    '📝 Pitlane · обратная связь · ' + FEEDBACK_TYPES[rec.type],
    '',
    rec.text,
    '',
    '— — —',
    'Контакт: ' + (rec.contact || '—'),
    'Пилот: ' + (rec.nick || '—') + (rec.authed ? ' (аккаунт ' + rec.pilotId + ')' : ' (гость)'),
    'App ' + (rec.diag.app || '?') + ' · SW ' + (rec.diag.sw || '?') + ' · 3D ' + (rec.diag.tier || '?') +
      ' · TMA ' + (rec.diag.tma ? 'да' + (rec.diag.tgPlatform ? ' (' + rec.diag.tgPlatform + ')' : '') : 'нет') +
      ' · вкладка ' + (rec.diag.tab || '?') + (rec.diag.queued ? ' · из офлайн-очереди' : ''),
    'UA: ' + (rec.diag.ua || '?') + (rec.diag.screen ? ' · ' + rec.diag.screen : ''),
    'KV: ' + key,
  ];
  // plain text (no parse_mode) → user text can't inject markup; Telegram limit 4096
  return lines.join('\n').slice(0, 4000);
}

/** Owner-chat message: HTML (all user text escaped via botcopy.esc); falls back to plain text when escaping would overflow 4096. */
function feedbackMessage(rec, key) {
  const html = msgFeedbackOwner({
    typeLabel: FEEDBACK_TYPES[rec.type],
    text: rec.text,
    contact: rec.contact,
    nick: rec.nick,
    account: rec.authed ? rec.pilotId : '',
    diagLine: 'App ' + (rec.diag.app || '?') + ' · SW ' + (rec.diag.sw || '?') + ' · 3D ' + (rec.diag.tier || '?') +
      ' · TMA ' + (rec.diag.tma ? 'да' + (rec.diag.tgPlatform ? ' (' + rec.diag.tgPlatform + ')' : '') : 'нет') +
      ' · вкладка ' + (rec.diag.tab || '?') + (rec.diag.queued ? ' · из офлайн-очереди' : ''),
    ua: 'UA: ' + (rec.diag.ua || '?') + (rec.diag.screen ? ' · ' + rec.diag.screen : ''),
    key,
    full: true,
  });
  if (html) return { text: html, parse_mode: 'HTML' };
  return { text: feedbackMessagePlain(rec, key) };
}

/** Forward to the owner's chat. Returns true when Telegram accepted the message. Never throws. */
async function forwardFeedbackToTelegram(env, rec, key, shot, plain) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const chat = String(env.FEEDBACK_CHAT_ID || '').trim();
  if (!token || !/^-?\d{1,20}$/.test(chat)) return false;
  const f = env.__fetch || fetch;
  const api = 'https://api.telegram.org/bot' + token;
  const withTimeout = async (url, init) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    try { return await f(url, { ...init, signal: ctrl.signal }); } finally { clearTimeout(t); }
  };
  try {
    const res = await withTimeout(api + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, ...(plain ? { text: String(plain).slice(0, 4000) } : feedbackMessage(rec, key)), link_preview_options: { is_disabled: true } }),
    });
    const data = await res.json().catch(() => null);
    if (!data?.ok) return false;
    if (shot) {
      const bin = Uint8Array.from(atob(shot), (c) => c.charCodeAt(0));
      const fd = new FormData();
      fd.append('chat_id', chat);
      fd.append('caption', 'Скриншот · ' + key);
      fd.append('photo', new Blob([bin], { type: 'image/jpeg' }), 'screenshot.jpg');
      await withTimeout(api + '/sendPhoto', { method: 'POST', body: fd }).catch(() => null);
    }
    return true;
  } catch (_) {
    return false;
  }
}

/* ———————————————————— v89: Ghosts (compact lap / run traces) ———————————————————— */
/**
 *   ghost:<id>               → { id, kind, ref, pilotId, name, car, carId, tMs, gpsQ, at, data, duel? }
 *                               metadata { pid, kind, ref } — account deletion lists keys without reading values
 *   ghosts:<kind>:<ref>      → board [{ id, pilotId, name, car, carId, tMs, gpsQ, at }], best ghost per pilot
 * kind 'lap' → ref = track slug; kind 'drag' → ref ∈ GHOST_DRAG_DISCS.
 * Duel ghosts are frozen copies (ghost:<id> with TTL = duel life) so a later best can't change a running duel.
 */
const GHOST_DRAG_DISCS = ['0-100', '402m'];
const GHOST_BOARD_MAX = 50;

function ghostId() {
  return 'g' + Date.now().toString(36) + randB36(10);
}
const GHOST_ID_RE = /^g[a-z0-9]{8,30}$/;

function ghostRef(kind, ref) {
  const r = String(ref || '');
  if (kind === 'lap') return slugOk(r) ? r : '';
  if (kind === 'drag') return GHOST_DRAG_DISCS.includes(r) ? r : '';
  return '';
}

function ghostTimeBounds(kind, ref) {
  if (kind === 'lap') return { lo: trackMinLapMs(ref), hi: LAP_MAX_MS };
  const b = DRAG_DISCIPLINES[ref];
  return b ? { lo: b.lo * 1000, hi: b.hi * 1000 } : null;
}

/** Validate POST /ghost body → { row, data } or { error } */
function sanitizeGhostBody(body) {
  const kind = body?.kind === 'drag' ? 'drag' : body?.kind === 'lap' ? 'lap' : '';
  if (!kind) return { error: 'kind must be lap|drag' };
  const ref = ghostRef(kind, body?.ref);
  if (!ref) return { error: kind === 'lap' ? 'bad track id' : 'ghosts only for 0-100 and 402m' };
  const tMs = Math.round(Number(body?.tMs));
  const b = ghostTimeBounds(kind, ref);
  if (!Number.isFinite(tMs) || !b || tMs < b.lo || tMs > b.hi) return { error: 'implausible time' };
  // v104: оценка и флаги призрака берутся из серверной строки топа (см. POST /ghost), не из тела
  const gpsQ = null; const flags = [];
  const g = body?.ghost;
  if (!g || typeof g !== 'object' || typeof g.p !== 'string' || g.p.length > GHOST_MAX_CHARS) return { error: 'ghost too large or missing' };
  const dec = decodeGhost(g);
  if (!dec) return { error: 'malformed ghost' };
  const chk = checkGhost(dec, { kind, disc: kind === 'drag' ? ref : undefined, tMs });
  if (!chk.ok) return { error: 'implausible ghost: ' + chk.why };
  // v104: координаты чужим не отдаём — храним только t / дистанцию / скорость (lat/lon обнулены)
  const pts = []; for (let i = 0; i < dec.n; i++) pts.push({ t: dec.t[i], d: dec.d[i], v: dec.v[i], lat: 0, lon: 0 });
  const enc = encodeGhost(pts, { hz: Number(g.hz) || 10 });
  if (!enc) return { error: 'malformed ghost' };
  const data = { v: enc.v, n: enc.n, hz: Math.round((Number(g.hz) || 10) * 10) / 10, la0: 0, lo0: 0, p: enc.p };
  const carId = slugOk(body?.carId) ? String(body.carId) : null;
  const car = cleanLabel(body?.car, 80);
  return {
    row: { kind, ref, tMs, gpsQ, flags, car: car && !containsPhone(car) ? car : '', carId, dist: Math.round(chk.dist) },
    data,
  };
}

function publicGhostMeta(g) {
  if (!g) return null;
  return {
    id: g.id, kind: g.kind, ref: g.ref, name: safeName(g.name), pilotId: pubId(g.pilotId),
    car: g.car || '', carId: g.carId || null, tMs: g.tMs, gpsQ: g.gpsQ || null, at: g.at || null,
    dist: g.dist || null,
  };
}

/** v104: чужие координаты не отдаём — на выдаче lat/lon обнуляются и у старых записей. */
function stripGhostCoords(data) {
  const dec = data && decodeGhost(data);
  if (!dec) return null;
  const pts = []; for (let i = 0; i < dec.n; i++) pts.push({ t: dec.t[i], d: dec.d[i], v: dec.v[i], lat: 0, lon: 0 });
  const enc = encodeGhost(pts, { hz: dec.hz || 10 });
  return enc ? { v: enc.v, n: enc.n, hz: data.hz || dec.hz, la0: 0, lo0: 0, p: enc.p } : null;
}

function publicGhost(g) {
  if (!g) return null;
  return { ...publicGhostMeta(g), duel: g.duel || null, ghost: stripGhostCoords(g.data) };
}

/** Upsert pilot's best ghost on ghosts:<kind>:<ref>. → { stored, id, rank } */
async function upsertGhost(kv, pilot, name, row, data) {
  const bkey = 'ghosts:' + row.kind + ':' + row.ref;
  const board = await readList(kv, bkey);
  const prev = board.find((r) => r && r.pilotId === pilot.id);
  if (prev && prev.srv === 1 && Number(prev.tMs) <= row.tMs) {
    return { stored: false, id: prev.id, rank: board.indexOf(prev) + 1 };
  }
  const id = ghostId();
  const rec = { id, ...row, pilotId: pilot.id, name, at: Date.now(), data };
  await kv.put('ghost:' + id, JSON.stringify(rec), { metadata: { pid: pilot.id, kind: row.kind, ref: row.ref } });
  if (prev?.id) await kv.delete('ghost:' + prev.id);
  const next = board.filter((r) => r && r.pilotId !== pilot.id);
  next.push({ id, pilotId: pilot.id, name, car: row.car, carId: row.carId, tMs: row.tMs, gpsQ: row.gpsQ, srv: row.srv || 0, at: rec.at, dist: row.dist });
  next.sort((a, b) => a.tMs - b.tMs);
  for (const ev of next.slice(GHOST_BOARD_MAX)) if (ev?.id) await kv.delete('ghost:' + ev.id);
  const kept = next.slice(0, GHOST_BOARD_MAX);
  await kv.put(bkey, JSON.stringify(kept));
  return { stored: true, id, rank: kept.findIndex((r) => r.id === id) + 1 };
}

async function ghostTop(kv, kind, ref) {
  const board = (await readList(kv, 'ghosts:' + kind + ':' + ref)).filter((r) => r && r.id && r.srv === 1).sort((a, b) => a.tMs - b.tMs);
  let leader = null;
  for (const r of board.slice(0, 3)) {
    const g = await kvJson(kv, 'ghost:' + r.id);
    if (g) { leader = g; break; }
  }
  return { kind, ref, leader: publicGhost(leader), top: board.slice(0, 3).map(publicGhostMeta) };
}

function fmtLapMsStr(ms) {
  const m = Math.floor(ms / 60000);
  const s = (ms % 60000) / 1000;
  return m + ':' + s.toFixed(3).padStart(6, '0');
}

/* ———————————————————— v89: Profile banners ———————————————————— */
/**
 * pilot:<uuid>.banner = '<builtin id>' | 'custom:<ver>'   (absent = default look)
 * pbanner:<uuid>       → { mime, b64, v, at }  — custom 3:1 photo (client-cropped, ≤ PBANNER_MAX bytes)
 * GET /banner/:pilotId serves the custom image; built-in ids are whitelisted below (img/profile-banners/<id>-1200.webp).
 */
const PROFILE_BANNERS = [
  'neon-sochi', 'neon-moscow', 'neon-nring', 'telemetry', 'carbon', 'asphalt',
  'stripes', 'sunset', 'ice', 'photo-duels', 'photo-tracks', 'photo-paddock',
];
const PBANNER_MAX = 150 * 1024;

function bannerIdOk(v) {
  return PROFILE_BANNERS.includes(String(v || ''));
}

/** data:image/(webp|jpeg);base64,… → { mime, b64, bytes } after magic-byte check, or { error } */
function sanitizeBannerImage(v) {
  const s = String(v || '');
  const m = s.match(/^data:image\/(webp|jpeg|jpg);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) return { error: 'only webp or jpeg data URL' };
  const b64 = m[2];
  const bytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
  if (bytes > PBANNER_MAX) return { error: 'banner too large (≤150 KB)' };
  if (bytes < 200) return { error: 'banner too small' };
  let head;
  try { head = atob(b64.slice(0, 24)); } catch { return { error: 'bad base64' }; }
  const c = (i) => head.charCodeAt(i);
  const isJpeg = c(0) === 0xff && c(1) === 0xd8 && c(2) === 0xff;
  const isWebp = head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP';
  const mime = m[1] === 'webp' ? 'image/webp' : 'image/jpeg';
  if ((mime === 'image/webp' && !isWebp) || (mime === 'image/jpeg' && !isJpeg)) return { error: 'content does not match MIME' };
  return { mime, b64, bytes };
}

function publicBanner(rec) {
  const b = rec && rec.banner ? String(rec.banner) : '';
  if (!b) return null;
  if (b.startsWith('custom:')) return { custom: true, v: b.slice(7, 40) };
  return bannerIdOk(b) ? { id: b } : null;
}

/* ———————————————————— KV scan helpers ———————————————————— */

async function kvListAll(kv, prefix, limit = 20000) {
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor, limit: 1000 });
    for (const k of page.keys || []) out.push(k);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor && out.length < limit);
  return out;
}

/** Put preserving an existing absolute expiration (from kv.list metadata) if any. */
async function kvPutKeep(kv, key, value, expiration) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (expiration && expiration > nowSec + 60) await kv.put(key, value, { expiration });
  else if (expiration) await kv.put(key, value, { expirationTtl: 60 });
  else await kv.put(key, value);
}

/* ———————————————————— Account deletion ———————————————————— */

/**
 * Remove everything tied to an account uuid.
 * Crews: member removed (+ their monthly bests). If they created the crew and others remain →
 * ownership passes to the earliest-joined remaining member; if nobody remains → crew + invite deleted.
 * Duels: any duel they took part in is deleted (short-lived, 7 days; a half-anonymous duel is useless).
 * Pulse: their posts deleted, their likes removed from others' posts.
 * Share cards (`share:<id>`) are anonymous snapshots without a pilot link and expire in 30 days.
 */
async function deleteAccount(kv, pid, currentToken, env = { PITLANE: kv }) {
  const rep = {
    account: 0, providers: 0, sessions: 0, meta: 0, garage: 0,
    straightRows: 0, lapRows: 0, dragRows: 0, pulsePosts: 0, pulseLikes: 0,
    crewsLeft: 0, crewsTransferred: 0, crewsDeleted: 0, duels: 0, checkins: 0,
  };
  if (!isPilotUuid(pid)) return rep;
  const rec = await loadPilot(kv, pid);
  const del = async (key) => { await kv.delete(key); };
  if (rec) await releaseNick(kv, pid, rec.nk || nickKey(rec.nick)); // v315: ник снова свободен
  // v121: настройки/счётчики/копилка уведомлений и отметка «писал боту»
  try {
    await deleteNotifyKeys(kv, pid, NOTIFY_H);
    await deleteFollowKeys(kv, pid, NOTIFY_H); // v131
    for (const p of rec?.providers || []) if (p.type === 'tg' && /^\d{1,20}$/.test(String(p.id))) await kv.delete('tgstart:' + p.id);
    try { await deleteHubKeys(kv, rec); } catch (_) {}
  } catch (_) {}

  // providers → auth mappings (+ phone-keyed OTP / rate-limit leftovers, legacy user record)
  for (const p of rec?.providers || []) {
    const akey = providerKey(p.type, p.id);
    const mapped = await kv.get(akey);
    if (mapped === pid) { await del(akey); rep.providers++; }
    if (p.type === 'phone') {
      await del('otp:' + p.id);
      await del('rl:otp:ph:' + p.id);
      await del('user:' + p.id);
      await del('garage:' + p.id);
      await del('pilotmeta:' + p.id);
    }
  }
  // sessions
  const tokens = new Set(((await kvJson(kv, 'sessidx:' + pid)) || []).filter(Boolean));
  if (currentToken) tokens.add(currentToken);
  for (const t of tokens) { const ts = String(t); await del(ts.startsWith('rt:') || ts.startsWith('sess:') ? ts : 'sess:' + ts); if (!ts.startsWith('rt:') && !ts.startsWith('sess:')) await del(sessKey(ts)); rep.sessions++; }
  await del('sessidx:' + pid);
  for (const k of await kvListAll(kv, 'rt:')) if (k.metadata && k.metadata.pid === pid) { await del(k.name); rep.sessions++; }
  // v107: заявки на треки (дедуп) и жалобы — привязаны к аккаунту через metadata.pid
  for (const pre of ['th:', 'dispute:']) for (const k of await kvListAll(kv, pre)) if (k.metadata && k.metadata.pid === pid) await del(k.name);
  // profile meta / avatar, garage
  if (await kv.get('pilotmeta:' + pid)) rep.meta++;
  await del('pilotmeta:' + pid);
  if (await kv.get('garage:' + pid)) rep.garage++;
  await del('garage:' + pid);

  // tops (sector tops are derived from lap rows)
  for (const [prefix, field] of [['straight:', 'straightRows'], ['lap:', 'lapRows'], ['drag:', 'dragRows'], ['lapc:', 'lapRows'], ['dragc:', 'dragRows']]) {
    for (const k of await kvListAll(kv, prefix)) {
      const rows = await readList(kv, k.name);
      const kept = rows.filter((r) => !(r && r.pilotId === pid));
      if (kept.length !== rows.length) {
        rep[field] += rows.length - kept.length;
        await kvPutKeep(kv, k.name, JSON.stringify(kept.slice(0, 200)), k.expiration);
      }
    }
  }
  // pulse
  {
    // v134: через PulseHub (единая точка записи ленты)
    const rows = await readList(kv, 'pulse');
    const pr = await pulseOp(env, { t: 'purge', pid });
    rep.pulsePosts += pr.res.posts || 0;
    rep.pulseLikes += pr.res.likes || 0;
    // v83: comments — threads under their posts go, their comments under others' posts go
    const theirPosts = new Set(rows.filter((r) => r && r.pilotId === pid).map((r) => String(r.id)));
    rep.comments = 0;
    const counts = new Map();
    for (const k of await kvListAll(kv, 'pcom:')) {
      const postId = k.name.slice(5);
      if (theirPosts.has(postId)) { await del(k.name); continue; }
      const list = await kvJson(kv, k.name);
      if (!Array.isArray(list)) continue;
      const keep = list.filter((c) => !(c && c.pilotId === pid));
      if (keep.length !== list.length) {
        rep.comments += list.length - keep.length;
        if (keep.length) await kv.put(k.name, JSON.stringify(keep)); else await del(k.name);
        counts.set(postId, keep.length);
      }
    }
    if (counts.size) await pulseOp(env, { t: 'cc', map: Object.fromEntries(counts) });
    await del('ptops:' + pid);
  }
  // crews
  {
    const ids = new Set(((await kvJson(kv, 'crewidx:' + pid)) || []).filter(Boolean));
    for (const k of await kvListAll(kv, 'crew:')) ids.add(k.name.slice(5));
    for (const cid of ids) {
      const crew = await kvJson(kv, 'crew:' + cid);
      if (!crew) continue;
      const members = Array.isArray(crew.members) ? crew.members : [];
      const isMember = members.some((m) => m.pilotId === pid);
      const isOwner = crew.createdBy?.id === pid;
      if (!isMember && !isOwner) continue;
      crew.members = members.filter((m) => m.pilotId !== pid);
      if (crew.memberBests) delete crew.memberBests[pid];
      if (!crew.members.length) {
        await del('crew:' + cid);
        if (crew.inviteCode) await del('crewinv:' + crew.inviteCode);
        rep.crewsDeleted++;
        continue;
      }
      if (isOwner) {
        const heir = crew.members.slice().sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))[0];
        crew.createdBy = { id: heir.pilotId, name: heir.nick || 'пилот' };
        rep.crewsTransferred++;
      } else {
        rep.crewsLeft++;
      }
      await kv.put('crew:' + cid, JSON.stringify(crew));
    }
    await del('crewidx:' + pid);
  }
  // duels
  {
    const ids = new Set(((await kvJson(kv, 'duelidx:' + pid)) || []).filter(Boolean));
    for (const k of await kvListAll(kv, 'duel:')) ids.add(k.name.slice(5));
    for (const did of ids) {
      const d = await kvJson(kv, 'duel:' + did);
      if (!d) continue;
      if (d.createdBy?.id === pid || d.challenger?.id === pid ||
          d.creatorRun?.pilotId === pid || d.challengerRun?.pilotId === pid) {
        await del('duel:' + did);
        rep.duels++;
      }
    }
    await del('duelidx:' + pid);
  }
  // session-of-day check-ins
  for (const k of await kvListAll(kv, 'session:att:')) {
    const arr = await kvJson(kv, k.name);
    if (!Array.isArray(arr)) continue;
    const kept = arr.filter((a) => !(a && a.pilotId === pid));
    if (kept.length !== arr.length) {
      rep.checkins += arr.length - kept.length;
      await kvPutKeep(kv, k.name, JSON.stringify(kept), k.expiration);
    }
  }
  // feedback authored by this account (KV metadata carries the pilot id → no value reads needed)
  rep.feedback = 0;
  for (const k of await kvListAll(kv, 'feedback:')) {
    if (k.metadata && k.metadata.pid === pid) { await del(k.name); rep.feedback++; }
  }
  // v116: Wi-Fi GPS chips bound to the account (token hashes)
  Object.assign(rep, await deleteAccountGps(kv, pid, GPS_H));
  Object.assign(rep, await deleteAccountShop(kv, pid, SHOP_H)); // v137: заявки магазина
  await deleteAccountTrackSug(kv, pid, SHOP_H); // v141: предложенные трассы
  // v115: profile music (Telegram file ids only — the files stay in Telegram)
  Object.assign(rep, await deleteAccountMusic(kv, pid));
  // v114: monthly 0–100 season aggregates
  rep.season = 0;
  for (const k of await kvListAll(kv, 'season:')) {
    const agg = await kvJson(kv, k.name);
    if (agg && typeof agg === 'object' && agg[pid]) {
      delete agg[pid];
      await kvPutKeep(kv, k.name, JSON.stringify(agg), k.expiration);
      rep.season++;
    }
  }
  // v89: ghosts (own bests + frozen duel copies — KV metadata carries the pid) and ghost boards
  rep.ghosts = 0;
  for (const k of await kvListAll(kv, 'ghost:')) {
    if (k.metadata && k.metadata.pid === pid) { await del(k.name); rep.ghosts++; }
  }
  for (const k of await kvListAll(kv, 'ghosts:')) {
    const rows = await readList(kv, k.name);
    const kept = rows.filter((r) => !(r && r.pilotId === pid));
    if (kept.length !== rows.length) {
      for (const r of rows) if (r && r.pilotId === pid && r.id) { await del('ghost:' + r.id); }
      await kv.put(k.name, JSON.stringify(kept));
    }
  }
  // v89: custom profile banner
  rep.banner = (await kv.get('pbanner:' + pid)) || rec?.banner ? 1 : 0;
  await del('pbanner:' + pid);
  // v132: фото машины
  rep.carPhoto = (await kv.get(carPhotoKey(pid))) ? 1 : 0;
  await del(carPhotoKey(pid));
  // v97: rooms + active car
  Object.assign(rep, await deleteAccountRooms(kv, pid, ROOM_H));
  // per-account rate-limit counters (short-lived anyway; removed so nothing references the uuid)
  for (const b of ROOM_RL_BUCKETS) await del('rl:' + b + ':p:' + pid);
  for (const b of [...TEAM_RL_BUCKETS, 'tgnote']) await del('rl:' + b + ':p:' + pid);
  for (const b of ['top', 'pulse', 'pulsed', 'pulseb', 'like', 'gar', 'me', 'del', 'fb', 'duel', 'crew', 'comb', 'com', 'comd', 'comx', 'drag', 'ghost', 'ghostd', 'ban']) await del('rl:' + b + ':p:' + pid);
  // finally the account record itself
  if (rec) rep.account = 1;
  await del('pilot:' + pid);
  return rep;
}

/* ———————————————————— Migration: phone pilot ids → opaque uuids ———————————————————— */

/**
 * Idempotent. Finds every phone-shaped pilot id (legacy sessions, user:<phone>, tops rows, pulse,
 * crews, duels, pilotmeta/garage/crewidx/duelidx keys, check-ins), maps each phone to an account uuid
 * (creating `pilot:<uuid>` + `auth:phone:<phone>` when missing) and rewrites the data in place.
 * Re-running finds nothing left to change.
 */
async function migratePilots(kv, { dry = false, env = { PITLANE: kv } } = {}) {
  const rep = {
    phonesFound: 0, accountsCreated: 0, sessionsUpgraded: 0, legacyUsersFolded: 0,
    straightRows: 0, lapRows: 0, pulsePosts: 0, pulseLikes: 0, crews: 0, duels: 0,
    keysMoved: 0, checkins: 0, namesScrubbed: 0, unmappedDropped: 0,
  };
  const phones = new Set();
  const norm = (v) => normPhone(String(v || '').replace(/^\+/, ''));
  const addPhone = (v) => {
    if (!isPhoneLike(v)) return null;
    const p = norm(v);
    if (p.length >= 10) phones.add(p);
    return p;
  };

  // 1) discover
  const userKeys = await kvListAll(kv, 'user:');
  for (const k of userKeys) addPhone(k.name.slice(5));
  const sessKeys = await kvListAll(kv, 'sess:');
  const sessions = [];
  for (const k of sessKeys) {
    const s = await kvJson(kv, k.name);
    if (s && s.phone && !s.pilotId) { addPhone(s.phone) || phones.add(norm(s.phone)); sessions.push([k, s]); }
  }
  const idKeyPrefixes = ['pilotmeta:', 'garage:', 'crewidx:', 'duelidx:'];
  const idKeys = [];
  for (const pre of idKeyPrefixes) {
    for (const k of await kvListAll(kv, pre)) {
      const id = k.name.slice(pre.length);
      if (isPhoneLike(id)) { addPhone(id); idKeys.push([pre, id, k]); }
    }
  }
  const lists = [];
  for (const pre of ['straight:', 'lap:']) {
    for (const k of await kvListAll(kv, pre)) {
      const rows = await readList(kv, k.name);
      for (const r of rows) if (r && isPhoneLike(r.pilotId)) addPhone(r.pilotId);
      lists.push([k, rows, pre]);
    }
  }
  const pulse = await readList(kv, 'pulse');
  for (const r of pulse) {
    if (r && isPhoneLike(r.pilotId)) addPhone(r.pilotId);
    for (const l of r?.likes || []) if (isPhoneLike(l)) addPhone(l);
  }
  const crews = [];
  for (const k of await kvListAll(kv, 'crew:')) {
    const c = await kvJson(kv, k.name);
    if (!c) continue;
    for (const m of c.members || []) if (isPhoneLike(m.pilotId)) addPhone(m.pilotId);
    if (isPhoneLike(c.createdBy?.id)) addPhone(c.createdBy.id);
    for (const pid of Object.keys(c.memberBests || {})) if (isPhoneLike(pid)) addPhone(pid);
    crews.push([k, c]);
  }
  const duels = [];
  for (const k of await kvListAll(kv, 'duel:')) {
    const d = await kvJson(kv, k.name);
    if (!d) continue;
    for (const v of [d.createdBy?.id, d.challenger?.id, d.creatorRun?.pilotId, d.challengerRun?.pilotId]) {
      if (isPhoneLike(v)) addPhone(v);
    }
    duels.push([k, d]);
  }
  const atts = [];
  for (const k of await kvListAll(kv, 'session:att:')) {
    const arr = await kvJson(kv, k.name);
    if (!Array.isArray(arr)) continue;
    for (const a of arr) if (a && isPhoneLike(a.pilotId)) addPhone(a.pilotId);
    atts.push([k, arr]);
  }
  rep.phonesFound = phones.size;

  // 2) map phone → uuid (create accounts)
  const map = new Map();
  const nickOf = new Map();
  for (const ph of phones) {
    if (dry) {
      const existing = await kv.get('auth:phone:' + ph);
      map.set(ph, existing || 'p_dry-run');
      if (!existing) rep.accountsCreated++;
      continue;
    }
    const hadLegacy = !!(await kv.get('user:' + ph));
    const { pilot, created } = await ensurePilotForProvider(kv, 'phone', ph, {});
    if (created) rep.accountsCreated++;
    if (hadLegacy) rep.legacyUsersFolded++;
    map.set(ph, pilot.id);
    nickOf.set(pilot.id, pilot.nick);
  }
  const mapId = (v) => {
    if (!isPhoneLike(v)) return v;
    return map.get(norm(v)) || null;
  };
  // Scrub names that are phones or the old default "пилот" + last-4-digits.
  const fixName = (name, oldId, newId) => {
    const n = String(name || '');
    if (containsPhone(n) || (isPhoneLike(oldId) && isLegacyPhoneNick(n, norm(oldId)))) {
      rep.namesScrubbed++;
      return (newId && nickOf.get(newId)) || (newId ? defaultNick(newId) : 'пилот');
    }
    return name;
  };
  const W = async (fn) => { if (!dry) await fn(); };

  // 3) rewrite sessions
  for (const [k, s] of sessions) {
    const pid = map.get(norm(s.phone));
    if (!pid) continue;
    rep.sessionsUpgraded++;
    await W(async () => {
      await kvPutKeep(kv, k.name, JSON.stringify({ pilotId: pid, nick: nickOf.get(pid) || s.nick, provider: 'phone', at: s.at || Date.now() }), k.expiration);
      await addSessIdx(kv, pid, k.name.slice(5));
    });
  }
  // 4) id-keyed records
  for (const [pre, id, k] of idKeys) {
    const pid = map.get(norm(id));
    if (!pid) continue;
    rep.keysMoved++;
    await W(async () => {
      const oldRaw = await kv.get(k.name);
      const newKey = pre + pid;
      const cur = await kv.get(newKey);
      if (pre === 'crewidx:' || pre === 'duelidx:') {
        let a = []; let b = [];
        try { a = JSON.parse(oldRaw || '[]'); } catch {}
        try { b = JSON.parse(cur || '[]'); } catch {}
        const merged = [...new Set([...(Array.isArray(b) ? b : []), ...(Array.isArray(a) ? a : [])])].slice(0, 40);
        await kvPutKeep(kv, newKey, JSON.stringify(merged), k.expiration);
      } else if (pre === 'pilotmeta:') {
        let meta = {};
        try { meta = JSON.parse(oldRaw || '{}') || {}; } catch {}
        let prev = {};
        try { prev = JSON.parse(cur || '{}') || {}; } catch {}
        const next = { ...meta, ...prev };
        next.nick = fixName(next.nick, id, pid);
        await kvPutKeep(kv, newKey, JSON.stringify(next), k.expiration);
      } else if (!cur && oldRaw != null) {
        await kvPutKeep(kv, newKey, oldRaw, k.expiration);
      }
      await kv.delete(k.name);
    });
  }
  // 5) tops lists
  for (const [k, rows, pre] of lists) {
    let changed = false;
    for (const r of rows) {
      if (!r) continue;
      if (isPhoneLike(r.pilotId)) {
        const old = r.pilotId;
        r.pilotId = mapId(old);
        r.name = fixName(r.name, old, r.pilotId);
        rep[pre === 'lap:' ? 'lapRows' : 'straightRows']++;
        changed = true;
      } else if (containsPhone(r.name)) {
        r.name = fixName(r.name, null, r.pilotId);
        changed = true;
      }
    }
    if (changed) await W(() => kvPutKeep(kv, k.name, JSON.stringify(rows.slice(0, 200)), k.expiration));
  }
  // 6) pulse
  {
    let changed = false;
    for (const r of pulse) {
      if (!r) continue;
      if (isPhoneLike(r.pilotId)) {
        const old = r.pilotId;
        r.pilotId = mapId(old);
        r.who = fixName(r.who, old, r.pilotId);
        rep.pulsePosts++;
        changed = true;
      } else if (containsPhone(r.who)) {
        r.who = fixName(r.who, null, r.pilotId);
        changed = true;
      }
      if (Array.isArray(r.likes) && r.likes.some((l) => !isPilotUuid(l) && (isPhoneLike(l) || containsPhone(l)))) {
        r.likes = r.likes.map((l) => {
          if (isPilotUuid(l)) return l;
          if (isPhoneLike(l)) { rep.pulseLikes++; return mapId(l) || null; }
          if (containsPhone(l)) { rep.unmappedDropped++; return null; }
          return l;
        }).filter(Boolean);
        changed = true;
      }
    }
    if (changed) await W(() => pulseOp(env, { t: 'replace', rows: pulse })); // v134: через PulseHub
  }
  // 7) crews
  for (const [k, c] of crews) {
    let changed = false;
    for (const m of c.members || []) {
      if (isPhoneLike(m.pilotId)) {
        const old = m.pilotId;
        m.pilotId = mapId(old);
        m.nick = fixName(m.nick, old, m.pilotId);
        changed = true;
      }
    }
    if (c.createdBy && isPhoneLike(c.createdBy.id)) {
      const old = c.createdBy.id;
      c.createdBy.id = mapId(old);
      c.createdBy.name = fixName(c.createdBy.name, old, c.createdBy.id);
      changed = true;
    }
    if (c.memberBests) {
      for (const pid of Object.keys(c.memberBests)) {
        if (isPhoneLike(pid)) {
          const nid = mapId(pid);
          if (nid) c.memberBests[nid] = c.memberBests[pid];
          delete c.memberBests[pid];
          changed = true;
        }
      }
    }
    if (changed) { rep.crews++; await W(() => kvPutKeep(kv, k.name, JSON.stringify(c), k.expiration)); }
  }
  // 8) duels
  for (const [k, d] of duels) {
    let changed = false;
    for (const w of [d.createdBy, d.challenger]) {
      if (w && isPhoneLike(w.id)) { const old = w.id; w.id = mapId(old); w.name = fixName(w.name, old, w.id); changed = true; }
    }
    for (const r of [d.creatorRun, d.challengerRun]) {
      if (r && isPhoneLike(r.pilotId)) { const old = r.pilotId; r.pilotId = mapId(old); r.name = fixName(r.name, old, r.pilotId); changed = true; }
    }
    if (changed) { rep.duels++; await W(() => kvPutKeep(kv, k.name, JSON.stringify(d), k.expiration)); }
  }
  // 9) check-ins
  for (const [k, arr] of atts) {
    let changed = false;
    for (const a of arr) {
      if (a && isPhoneLike(a.pilotId)) { const old = a.pilotId; a.pilotId = mapId(old); a.nick = fixName(a.nick, old, a.pilotId); changed = true; rep.checkins++; }
    }
    if (changed) await W(() => kvPutKeep(kv, k.name, JSON.stringify(arr), k.expiration));
  }
  return rep;
}

/* ———————— bot notifications (team best lap, duels) — only to pilots linked to Telegram ———————— */
async function tgChatOf(env, pid) {
  if (!isPilotUuid(String(pid || ''))) return null;
  const rec = await loadPilot(env.PITLANE, pid);
  const id = String((rec?.providers || []).find((p) => p.type === 'tg')?.id || '');
  return /^\d{1,20}$/.test(id) ? Number(id) : null;
}
/** v137: username Telegram пилота (для кнопки «Написать покупателю»), null — нет. */
async function tgUsernameOf(env, pid) {
  if (!isPilotUuid(String(pid || ''))) return null;
  const rec = await loadPilot(env.PITLANE, pid);
  const u = String((rec?.providers || []).find((p) => p.type === 'tg')?.username || '').replace(/[^\w]/g, '');
  return u.length >= 5 ? u.slice(0, 32) : null;
}
/** v137: helpers for ./shop.js */
const SHOP_H = {
  get json() { return json; }, get readJson() { return readJson; }, get limitOr429() { return limitOr429; }, get requireAuth() { return requireAuth; },
  get kvJson() { return kvJson; }, get kvListAll() { return kvListAll; }, get cleanLabel() { return cleanLabel; }, get containsPhone() { return containsPhone; },
  get randB36() { return randB36; }, get tgCall() { return tgCall; }, get tgEsc() { return tgEsc; }, get tgChatOf() { return tgChatOf; }, get tgUsernameOf() { return tgUsernameOf; },
  get safeName() { return safeName; }, get moscowDateKey() { return moscowDateKey; }, get webAppBtn() { return webAppBtn; },
  onShopOrder: (env, o) => updateHubForOrder(env, o, SHOP_H),
};
/** v182: helpers for ./botshop.js (бот: магазин, заказы, поддержка, статусы) */
const BOT_H = {
  get tgCall() { return tgCall; }, get tgEsc() { return tgEsc; }, get kvJson() { return kvJson; }, get kvListAll() { return kvListAll; }, get rateHit() { return rateHit; },
  get cleanLabel() { return cleanLabel; }, get containsPhone() { return containsPhone; }, get randB36() { return randB36; }, get safeName() { return safeName; },
  get tgChatOf() { return tgChatOf; }, get moscowDateKey() { return moscowDateKey; }, get webAppBtn() { return webAppBtn; }, get isPilotUuid() { return isPilotUuid; },
  get ensurePilotForProvider() { return ensurePilotForProvider; }, get tgFlood() { return tgFlood; },
  onShopOrder: (env, o) => updateHubForOrder(env, o, BOT_H),
};
/** v121: helpers for ./notify.js */
const NOTIFY_H = {
  get kvJson() { return kvJson; }, get tgCall() { return tgCall; }, get tgChatOf() { return tgChatOf; }, get telegramConfig() { return telegramConfig; },
  get moscowDateKey() { return moscowDateKey; }, get kvListAll() { return kvListAll; }, get safeName() { return safeName; },
};
/** v121: все уведомления — через notify.js (запустил бота + вошёл, настройки, ≤ N в сутки, склейка, без дублей). */
async function tgNotify(env, pid, m, type = 'duel', key = '') {
  const r = await notifyEvent(env, pid, { type, key, msg: m }, NOTIFY_H);
  return r === 'sent' || r === 'queued';
}
/** v280: сообщение создателю вызова. */
function chalMsg(x) {
  const d = DISC_TITLE[x.disc] || x.disc;
  const t = (v) => Number(v).toFixed(2).replace('.', ',') + ' с';
  const head = x.win ? '<b>Твой вызов побит</b>' : '<b>Твой вызов принят</b>';
  return { text: head + '\n' + tgEsc(x.nick) + ' · ' + d + ': <b>' + t(x.t) + '</b> (у тебя ' + t(x.mine) + ')', keyboard: [[webAppBtn('Открыть вызов', { startapp: 'ch_' + x.id })]], line: tgEsc(x.nick) + ' · вызов ' + d + ': ' + t(x.t), widget: chalCard({ win: x.win, nick: x.nick, t: x.t, mine: x.mine, id: x.id, disc: d }) };
}
const DISC_TITLE = { '0-100': '0–100', '100-200': '100–200', '200-300': '200–300', '0-200': '0–200', '80-120': '80–120', '0-60': '0–60', '0-50': '0–50', '60ft': '60 ft', '201m': '⅛ мили', '402m': '¼ мили' };
function clsTitle(c) { return c === 'c' ? 'телефон (C)' : 'внешний GPS (A/B)'; }
/** v121: «тебя обогнали» — сравниваем места до/после зачёта (только честные строки доски). */
function dragOvertake(env, disc, cls, before, after, submitterId) {
  const ok = cls === 'c' ? isClassCRow : isValidGpsRow;
  return overtakeNotify(env, NOTIFY_H, {
    boardKey: 'drag' + (cls === 'c' ? 'c' : '') + ':' + disc, boardTitle: 'Топ ' + (DISC_TITLE[disc] || disc) + ' · ' + clsTitle(cls),
    before: before.filter(ok), after: after.filter(ok), submitterId, timeOf: (r) => Number(r.t), fmt: (t) => t.toFixed(2) + ' с',
  }).then(async (n) => n + await followImproveNotify(env, NOTIFY_H, { // v131: подписчикам — зачтённое улучшение
    board: { kind: 'drag', ref: disc, cls: cls === 'c' ? 'c' : 'ab' }, title: DISC_TITLE[disc] || disc,
    before: before.filter(ok), after: after.filter(ok), submitterId, timeOf: (r) => Number(r.t),
    fmt: (t) => t.toFixed(2) + ' с', fmtDelta: (d) => d.toFixed(2),
  }).catch(() => 0));
}
function lapOvertake(env, trackId, cls, before, after, submitterId) {
  const ok = cls === 'c' ? isClassCRow : isValidGpsRow;
  const tm = (r) => { const v = parseLapMs(r.t); return v != null ? v : Number(r.ms); };
  const fmt = (ms) => { const m = Math.floor(ms / 60000); const sec = (ms - m * 60000) / 1000; return m + ':' + sec.toFixed(3).padStart(6, '0'); };
  return overtakeNotify(env, NOTIFY_H, {
    boardKey: 'lap' + (cls === 'c' ? 'c' : '') + ':' + trackId, boardTitle: 'Круг · ' + trackTitle(trackId) + ' · ' + clsTitle(cls),
    before: before.filter(ok), after: after.filter(ok), submitterId, timeOf: tm, fmt,
  }).then(async (n) => n + await followImproveNotify(env, NOTIFY_H, { // v131
    board: { kind: 'lap', ref: trackId, cls: cls === 'c' ? 'c' : 'ab' },
    before: before.filter(ok), after: after.filter(ok), submitterId, timeOf: tm,
    fmt: (ms) => { const m = Math.floor(ms / 60000); return m + ':' + ((ms - m * 60000) / 1000).toFixed(1).padStart(4, '0'); }, fmtDelta: (d) => (d / 1000).toFixed(1),
  }).catch(() => 0));
}
function honestRoomLap(l) { return !!l && l.valid && (l.gpsQ === 'A' || l.gpsQ === 'B') && Number(l.ms) > 0; }
/** New room best on a track → tell the other members (inside the room, so private laps are fine here). */
async function notifyRoomBest(env, room, lap, laps) {
  return 0; // v206: команды убраны — без уведомлений
  if (!honestRoomLap(lap)) return 0;
  let best = null;
  for (const l of laps) if (l.id !== lap.id && l.trackId === lap.trackId && honestRoomLap(l) && (!best || l.ms < best.ms)) best = l;
  if (best && lap.ms >= best.ms) return 0;
  if (!best) return 0; // first lap on a track is not news
  if (await rateHit(env.PITLANE, 'rl:tgnote:r:' + room.id, 6, 3600)) return 0;
  const m = msgRoomBest({
    teamName: safeName(room.name, 'команда'), roomId: room.id, nick: safeName(lap.nick), t: lap.t, trackId: lap.trackId,
    model: lap.model, tyre: lap.tyre, prevNick: best.pilotId !== lap.pilotId ? safeName(best.nick) : null, delta: best.ms - lap.ms,
  });
  const to = (room.members || []).map((x) => x.pilotId).filter((pid) => pid !== lap.pilotId).slice(0, 30);
  const res = await Promise.allSettled(to.map((pid) => tgNotify(env, pid, m, 'team', 'rb:' + room.id + ':' + lap.id)));
  return res.filter((x) => x.status === 'fulfilled' && x.value).length;
}
function duelTimeStr(type, run) {
  if (!run) return '—';
  if (type === 'drag') { const t = Number(run.t); return Number.isFinite(t) ? t.toFixed(2) + ' с' : String(run.t || '—'); }
  return String(run.t || '—');
}
/** Duel events → the other side: «вызов принят» (creator still to drive) or the final result. */
async function notifyDuel(env, d, submitterId) {
  return false; // v206: дуэли убраны
  const sides = [
    { who: d.createdBy, run: d.creatorRun, mine: 'creator' },
    { who: d.challenger, run: d.challengerRun, mine: 'challenger' },
  ];
  const me = sides.find((x) => x.who?.id === submitterId);
  const other = sides.find((x) => x !== me);
  if (!me || !other?.who?.id || other.who.id === submitterId) return false;
  if (d.status === 'ready') {
    const a = runScoreMs(d.type, other.run); const b = runScoreMs(d.type, me.run);
    return await tgNotify(env, other.who.id, { line: 'дуэль закрыта: ' + (d.winner === 'tie' ? 'ничья' : d.winner === other.mine ? 'ты выиграл(а)' : 'победа за ' + safeName(me.who.name)), ...msgDuelResult({
      duelId: d.id, won: d.winner === other.mine, tie: d.winner === 'tie', myT: duelTimeStr(d.type, other.run),
      rivalName: safeName(me.who.name), rivalT: duelTimeStr(d.type, me.run), delta: a != null && b != null ? b - a : null, trackId: d.trackId,
    }) }, 'duel', 'res:' + d.id);
  }
  if (me.mine === 'challenger' && !d.creatorRun) {
    return await tgNotify(env, other.who.id, { line: safeName(me.who.name) + ' ответил(а) на твою дуэль', ...msgDuelAccepted({ duelId: d.id, rivalName: safeName(me.who.name), t: duelTimeStr(d.type, me.run), trackId: d.trackId }) }, 'duel', 'acc:' + d.id);
  }
  return false;
}

/** v116: helpers for ./gpslive.js */
const GPS_H = {
  get json() { return json; }, get readJson() { return readJson; }, get limitOr429() { return limitOr429; }, get requireAuth() { return requireAuth; },
  get kvJson() { return kvJson; }, get safeDecode() { return safeDecode; }, get cleanLabel() { return cleanLabel; }, get randB36() { return randB36; },
  get randomToken() { return randomToken; }, get sha256Hex() { return sha256Hex; }, get isPilotUuid() { return isPilotUuid; }, get loadSess() { return loadSess; },
};

/** v115: helpers for ./music.js */
const MUSIC_H = {
  get json() { return json; }, get readJson() { return readJson; }, get limitOr429() { return limitOr429; }, get requireAuth() { return requireAuth; },
  get kvJson() { return kvJson; }, get safeDecode() { return safeDecode; }, get cleanLabel() { return cleanLabel; }, get containsPhone() { return containsPhone; },
  get randB36() { return randB36; }, get tgCall() { return tgCall; }, get tgEsc() { return tgEsc; }, get providerKey() { return providerKey; }, get rateHit() { return rateHit; },
  botUsername: (env) => String(env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '') || null,
};

/** Helpers handed to ./rooms.js (avoids a circular import). */
const ROOM_H = {
  json, readJson, limitOr429, cleanLabel, cleanText, safeName, containsPhone, slugOk, kvJson, randB36, pubId,
  moscowDateKey, requireAuth, sanitizeLap, sanitizeRoomLap, rejectRun, guardRun, parseLapMs, safeDecode, telegramConfig, tgCall, tgWebhookPath,
  providerKey, loadPilot, tgEsc, sanitizeBannerImage,
  readListRaw: readList, kvListAll, burstLimited,
  boardKey, attachPass, pnumOf: (kv, pid) => pnumOf(kv, pid), // v280
  // v98: teams
  onRoomChanged: (kv, room) => syncTeamIndex(kv, room, ROOM_H),
  onRoomDeleted: (kv, room) => teamsOnRoomDeleted(kv, room, ROOM_H),
  onRoomMemberDeleted: (kv, room, pid) => teamsOnMemberDeleted(kv, room, pid, ROOM_H),
};

export default {
  // v121: cron (wrangler.toml [triggers]) — сводки уведомлений и «дуэль заканчивается»; без событий ничего не шлёт
  async scheduled(event, env, ectx) {
    const job = notifyCron(env, NOTIFY_H).catch((e) => console.error('notify cron', e && e.stack ? e.stack : e));
    if (ectx && typeof ectx.waitUntil === 'function') ectx.waitUntil(job); else await job;
  },
  async fetch(req, env, ectx) {
    const headers = corsHeaders(req, env);
    // background work (bot notifications): waitUntil in production, awaited in tests
    const defer = async (p) => { const q = Promise.resolve(p).catch(() => null); if (ectx && typeof ectx.waitUntil === 'function') { ectx.waitUntil(q); return null; } return await q; };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });

    if (!env.PITLANE) {
      return json({ error: 'KV binding PITLANE missing' }, 500, headers);
    }

    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const ip = clientIp(req);
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';

    // v81: Telegram webhook — verified by path + secret header; skips the per-IP limiter (Telegram's IPs are shared)
    if (req.method === 'POST' && path.startsWith('/tg/webhook/')) {
      const secret = String(env.TG_WEBHOOK_SECRET || '');
      const got = String(req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '');
      if (secret.length < 32 || path !== '/tg/webhook/' + tgWebhookPath(secret) || !timingSafeEqualStr(secret, got)) {
        return json({ error: 'not found' }, 404, headers);
      }
      try {
        const upd = await readJson(req, 64 * 1024);
        // v97: Telegram Stars — season per crew room
        if (upd && upd.pre_checkout_query && isPnumPayload(upd.pre_checkout_query.invoice_payload)) { // v280
          const r = await pnumPreCheckout(env, upd.pre_checkout_query, ROOM_H, passSalesOn);
          return json({ ok: true, precheckout: !!r?.ok }, 200, headers);
        }
        if (upd && upd.pre_checkout_query && isPassPayload(upd.pre_checkout_query.invoice_payload)) { // v192
          const r = await passPreCheckout(env, upd.pre_checkout_query, ROOM_H);
          return json({ ok: true, precheckout: !!r?.ok }, 200, headers);
        }
        if (upd && upd.pre_checkout_query) {
          const r = await roomsPreCheckout(env, upd.pre_checkout_query, ROOM_H);
          return json({ ok: true, precheckout: !!r?.ok }, 200, headers);
        }
        // v320: запросы HTML-виджета (хаб сам почти не шлёт request — кнопки открывают Mini App)
        if (upd && upd.widget_query) {
          const q = upd.widget_query;
          if (q && q.id) await tgCall(env, 'answerWidgetQuery', { widget_query_id: q.id });
          return json({ ok: true, cmd: 'widget_query' }, 200, headers);
        }
        // v182: кнопки бота (магазин, оформление, мои заказы, статусы заказов для Маги)
        if (upd && upd.callback_query) {
          const r = await botCallback(env, upd.callback_query, BOT_H);
          const { method: _m, ...rest } = r || {}; // тело ответа вебхука Telegram может трактовать как вызов метода — поля method не отдаём
          return json({ ok: true, ...rest, cmd: rest.cmd || null }, 200, headers);
        }
        const msg = upd && (upd.message || null);
        if (msg && msg.refunded_payment) { // v184: возврат Stars → откатить продление сезона (раньше не обрабатывался)
          // v312: по виду платежа — Pass (срок) и номер пилота (освободить); остальное — сезоны экипажей
          const rch = String(msg.refunded_payment.telegram_payment_charge_id || '').slice(0, 128);
          const prec = rch ? await kvJson(env.PITLANE, 'paycharge:' + rch) : null;
          if (prec && (prec.kind === 'pass' || prec.kind === 'pnum')) {
            if (prec.refundedAt) return json({ ok: true, refunded: true, duplicate: true }, 200, headers);
            prec.refundedAt = Date.now();
            await env.PITLANE.put('paycharge:' + rch, JSON.stringify(prec));
            const r = prec.kind === 'pass' ? await passRefunded(env, prec, rch, ROOM_H) : await pnumRefunded(env, prec, ROOM_H);
            return json({ ok: true, refunded: !!r?.ok, duplicate: false, kind: prec.kind }, 200, headers);
          }
          const r = await roomsRefundedPayment(env, msg, ROOM_H);
          return json({ ok: true, refunded: !!r?.ok, duplicate: !!r?.duplicate }, 200, headers);
        }
        if (msg && msg.successful_payment && isPnumPayload(msg.successful_payment.invoice_payload)) { // v280
          const r = await pnumSuccessfulPayment(env, msg, ROOM_H);
          return json({ ok: true, paid: !!r?.ok, duplicate: !!r?.duplicate, refunded: !!r?.refunded }, 200, headers);
        }
        if (msg && msg.successful_payment && isPassPayload(msg.successful_payment.invoice_payload)) { // v192
          const r = await passSuccessfulPayment(env, msg);
          return json({ ok: true, paid: !!r?.ok, duplicate: !!r?.duplicate }, 200, headers);
        }
        if (msg && msg.successful_payment) {
          const r = await roomsSuccessfulPayment(env, msg, ROOM_H);
          return json({ ok: true, paid: !!r?.ok, duplicate: !!r?.duplicate }, 200, headers);
        }
        if (msg) {
          // payments self-heal: make sure pre_checkout_query is subscribed (one KV read once done)
          await defer(ensurePaymentUpdates(env, 'https://' + url.host, ROOM_H));
          const r = await tgHandleMessage(env, msg);
          return json({ ok: true, cmd: r?.cmd || null, ...(r?.mode ? { mode: r.mode, mid: r.mid || null } : {}) }, 200, headers); // v183: режим экрана (fresh/edit/…) — для тестов и логов
        }
      } catch (err) {
        console.error('tg webhook', err && err.stack ? err.stack : err);
      }
      // always 200 for verified calls so Telegram doesn't retry-storm
      return json({ ok: true }, 200, headers);
    }

    // v81: one-shot bot setup (commands, descriptions, menu button, webhook). 404 unless TG_ADMIN_SECRET matches.
    if (req.method === 'POST' && path === '/tg/setup') {
      const adm = String(env.TG_ADMIN_SECRET || '');
      const got = String(req.headers.get('X-Admin-Secret') || '');
      if (adm.length < 32) return json({ error: 'not found' }, 404, headers);
      if (await ipHit(env, 'rl:tgsetup:ip:' + ip, 10, 3600)) return json({ error: 'not found' }, 404, headers);
      if (!timingSafeEqualStr(adm, got)) return json({ error: 'not found' }, 404, headers);
      if (url.searchParams.get('preview') === '1') {
        // send the real /start welcome to the owner chat only (FEEDBACK_CHAT_ID), nothing else
        const owner = Number(String(env.FEEDBACK_CHAT_ID || '').trim());
        if (!Number.isSafeInteger(owner) || owner <= 0) return json({ error: 'no owner chat' }, 400, headers);
        const route = tgRoute('/start');
        const r = await tgCall(env, route.method, { chat_id: owner, ...route.payload });
        return json({ ok: !!r?.ok, preview: r?.ok ? { message_id: r.result?.message_id, hasPhoto: !!r.result?.photo } : r }, 200, headers);
      }
      const origin = 'https://' + url.host;
      return json({ ok: true, result: await tgSetup(env, origin) }, 200, headers);
    }

    // v80: per-IP burst limits (Workers Rate Limiting bindings, in-memory per colo, no KV cost)
    if (await burstLimited(env, isWrite ? 'RL_WRITE' : 'RL_READ', ip)) {
      return json({ error: 'rate limit', retry: 60 }, 429, { ...headers, 'Retry-After': '60' });
    }
    if (path.length > 256) return json({ error: 'not found' }, 404, headers);

    try {
    const pilot = await resolvePilot(req, env);
      if (req.method === 'GET' && path === '/health') {
        return json({ ok: true, service: 'pitlane-api' }, 200, headers);
      }

      // —— Auth OTP ——
      if (req.method === 'POST' && path === '/auth/otp') {
        const body = await readJson(req, BODY_LIMITS.auth);
        const phone = normPhone(body?.phone);
        if (phone.length !== 11 || !phone.startsWith('7')) {
          return json({ error: 'bad phone', hint: '+7…' }, 400, headers);
        }

        const phoneLimited = await rateHit(env.PITLANE, 'rl:otp:ph:' + phone, OTP_PHONE_LIMIT, 900);
        const ipLimited = await ipHit(env, 'rl:otp:ip:' + ip, OTP_IP_LIMIT, 900);
        if (phoneLimited || ipLimited) {
          return json({ error: 'rate limit', retry: 900 }, 429, headers);
        }
        // global daily SMS cap (SMS-pumping / toll-fraud guard) — only counts when a real send would happen
        if (twilioConfigured(env) && await rateHit(env.PITLANE, 'rl:otp:day:' + moscowDateKey(), OTP_DAILY_CAP, 86400)) {
          return json({ error: 'rate limit', retry: 3600 }, 429, headers);
        }

        const demo = isDemoSms(env);
        const code = String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000));

        let sent = false;
        let twStatus = 0;
        if (twilioConfigured(env)) {
          try {
            const tw = await sendTwilioSms(env, phone, code);
            sent = !!tw.ok;
            twStatus = tw.status || 0;
          } catch (_) {
            sent = false;
          }
        }

        // Prod (SMS_DEMO≠1): require real send; never leak demoCode; do not persist unused OTP
        if (!demo && !sent) {
          return json(
            {
              ok: false,
              error: twilioConfigured(env) ? 'SMS send failed' : 'SMS not configured',
              sent: false,
            },
            503,
            headers
          );
        }

        await env.PITLANE.put(
          'otp:' + phone,
          JSON.stringify({ ch: otpHash(phone, code), exp: Date.now() + OTP_TTL_SEC * 1000, tries: 0 }),
          { expirationTtl: OTP_TTL_SEC }
        );

        const out = { ok: true, sent, demo: demo && !sent };
        // demoCode only when explicitly SMS_DEMO=1 and Twilio did not send
        if (demo && !sent) out.demoCode = code;
        if (demo && !sent && twStatus) out.twilioStatus = twStatus;
        return json(out, 200, headers);
      }

      if (req.method === 'POST' && path === '/auth/verify') {
        if (await ipHit(env, 'rl:otpv:ip:' + ip, 30, 900)) {
          return json({ ok: false, error: 'rate limit', retry: 900 }, 429, headers);
        }
        const body = await readJson(req, BODY_LIMITS.auth);
        const phone = normPhone(body?.phone);
        const code = String(body?.code || '').trim();
        if (phone.length !== 11 || !phone.startsWith('7')) {
          return json({ ok: false, error: 'bad phone' }, 400, headers);
        }
        if (!/^\d{4,6}$/.test(code)) {
          return json({ ok: false, error: 'bad code' }, 400, headers);
        }
        const raw = await env.PITLANE.get('otp:' + phone);
        if (!raw) return json({ ok: false, error: 'no otp' }, 400, headers);
        let otp;
        try {
          otp = JSON.parse(raw);
        } catch {
          return json({ ok: false }, 400, headers);
        }
        if (Date.now() > otp.exp) {
          await env.PITLANE.delete('otp:' + phone);
          return json({ ok: false, error: 'expired' }, 400, headers);
        }
        const tries = (Number(otp.tries) || 0) + 1;
        if (tries > OTP_MAX_TRIES) {
          await env.PITLANE.delete('otp:' + phone);
          return json({ ok: false, error: 'too many attempts' }, 429, headers);
        }
        if (otp.ch ? !timingSafeEqualStr(otpHash(phone, code), String(otp.ch)) : code !== String(otp.code)) {
          otp.tries = tries;
          const remainTtl = Math.max(30, Math.ceil((otp.exp - Date.now()) / 1000));
          await env.PITLANE.put('otp:' + phone, JSON.stringify(otp), {
            expirationTtl: remainTtl,
          });
          return json({ ok: false, error: 'bad code', left: OTP_MAX_TRIES - tries }, 400, headers);
        }
        await env.PITLANE.delete('otp:' + phone);

        const { pilot: rec, created: newAcc } = await ensurePilotForProvider(env.PITLANE, 'phone', phone, { nick: body?.nick });
        let nickError = null; // v315: занятый ник не мешает войти — остаётся прежний, клиент покажет «занят»
        if (body?.nick != null && String(body.nick).trim() && !(newAcc && rec.nick === sanitizeNick(body.nick))) {
          const nr = await setPilotNick(env.PITLANE, rec, body.nick);
          if (!nr.ok) nickError = nr.code;
        }
        await backfillNick(env.PITLANE, rec);
        rec.lastLogin = Date.now();
        await savePilot(env.PITLANE, rec);
        const sess = await issueSession(env.PITLANE, rec, 'phone');
        // `phone` is echoed only to its owner (this response), never in public endpoints.
        return json(
          { ok: true, ...sess, pilotId: rec.id, phone, nick: rec.nick, provider: 'phone', user: ownerUser(rec), ...(nickError ? { nickError } : {}), ...(rec.nkDup ? { nickDup: true } : {}) },
          200,
          headers
        );
      }

      // —— Which login providers are enabled (client hides disabled ones) ——
      if (req.method === 'GET' && path === '/auth/config') {
        const tg = telegramConfig(env);
        return json(
          {
            sms: twilioConfigured(env), // v104: демо-код — не провайдер; кнопку SMS показываем только с реальной отправкой
            smsDemo: isDemoSms(env) && !twilioConfigured(env),
            telegram: tg.enabled,
            telegramBot: tg.enabled ? tg.username : null,
            telegramBotId: tg.enabled ? tg.botId : null,
            tma: tg.enabled,
            tmaShare: tg.enabled && !!tg.username,
          },
          200,
          headers
        );
      }

      // —— Telegram Login Widget ——
      if (req.method === 'POST' && path === '/auth/telegram') {
        const tg = telegramConfig(env);
        if (!tg.enabled) return json({ ok: false, error: 'Telegram not configured' }, 503, headers);
        if (await ipHit(env, 'rl:tg:ip:' + ip, 30, 900)) {
          return json({ ok: false, error: 'rate limit', retry: 900 }, 429, headers);
        }
        const body = await readJson(req, BODY_LIMITS.auth);
        const payload = body && typeof body === 'object' && body.auth && typeof body.auth === 'object' ? body.auth : body;
        const v = await verifyTelegramAuth(payload, env.TELEGRAM_BOT_TOKEN);
        if (!v.ok) return json({ ok: false, error: v.error }, v.status || 401, headers);
        return json(await loginTelegramUser(env, v, 'telegram'), 200, headers);
      }

      // —— Telegram Mini App: raw initData → same account as /auth/telegram ——
      if (req.method === 'POST' && (path === '/auth/tma' || path === '/tma/share-prepare')) {
        const tg = telegramConfig(env);
        if (!tg.enabled) return json({ ok: false, error: 'Telegram not configured' }, 503, headers);
        if (await ipHit(env, 'rl:tma:ip:' + ip, 60, 900)) {
          return json({ ok: false, error: 'rate limit', retry: 900 }, 429, headers);
        }
        const body = await readJson(req, BODY_LIMITS.auth);
        const initData = typeof body === 'string' ? body : body?.initData;
        // v102: login needs fresh initData (≤ 1 h — Telegram re-signs it on every Mini App launch); sharing keeps 24 h
        const v = await verifyTmaInitData(initData, env.TELEGRAM_BOT_TOKEN, { maxAgeSec: path === '/auth/tma' ? TMA_LOGIN_MAX_AGE_S : 86400 });
        if (!v.ok) return json({ ok: false, error: v.error }, v.status || 401, headers);
        if (path === '/auth/tma') {
          const out = await loginTelegramUser(env, v, 'tma');
          out.tgUserId = v.id;
          return json(out, 200, headers);
        }
        const r = await prepareTmaShare(env, v, body);
        return json(r.data, r.status, headers);
      }

      // —— Logout: revoke this session token server-side ——
      // v104: ротация refresh-токена → новая пара. Старый refresh одноразовый.
      if (req.method === 'POST' && path === '/auth/refresh') {
        const lim = await limitOr429(env, headers, [['rl:refresh:ip:' + ip, 60, 3600]]);
        if (lim) return lim;
        const body = await readJson(req, BODY_LIMITS.auth);
        const rt = String(body?.refreshToken || '');
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(rt)) return json({ error: 'invalid session', code: 'session_expired' }, 401, headers);
        const found = await loadRt(env.PITLANE, rt);
        const r = found && found.r;
        if (!r || !isPilotUuid(r.pilotId)) return json({ error: 'invalid session', code: 'session_expired' }, 401, headers);
        await env.PITLANE.delete(found.key);
        const rec = await loadPilot(env.PITLANE, r.pilotId);
        if (!rec) return json({ error: 'invalid session', code: 'session_expired' }, 401, headers);
        const sess = await issueSession(env.PITLANE, rec, r.provider || null);
        return json({ ok: true, ...sess, pilotId: rec.id, nick: rec.nick }, 200, headers);
      }

      if (req.method === 'POST' && path === '/auth/logout') {
        const lb = await readJson(req, BODY_LIMITS.auth).catch(() => null);
        const lrt = String(lb?.refreshToken || '');
        if (/^[A-Za-z0-9_-]{20,80}$/.test(lrt)) { await env.PITLANE.delete(rtKey(lrt)); await env.PITLANE.delete('rt:' + lrt); }
        if (pilot.authed && pilot.token) {
          const sk = sessKey(pilot.token);
          const sv = await kvJson(env.PITLANE, sk);
          if (sv && sv.rtk) await env.PITLANE.delete(sv.rtk);
          if (sv && sv.rt) { await env.PITLANE.delete('rt:' + sv.rt); await env.PITLANE.delete(rtKey(sv.rt)); }
          await env.PITLANE.delete(sk);
          await env.PITLANE.delete('sess:' + pilot.token);
          const idx = (await kvJson(env.PITLANE, 'sessidx:' + pilot.id)) || [];
          if (Array.isArray(idx) && (idx.includes(pilot.token) || idx.includes(sk))) {
            const rest = idx.filter((t) => t !== pilot.token && t !== sk);
            if (rest.length) await env.PITLANE.put('sessidx:' + pilot.id, JSON.stringify(rest), { expirationTtl: SESS_TTL });
            else await env.PITLANE.delete('sessidx:' + pilot.id);
          }
        }
        return json({ ok: true }, 200, headers);
      }

      // —— Feedback (works for guests too) ——
      if (req.method === 'POST' && path === '/feedback') {
        const body = await readJson(req, BODY_LIMITS.feedback);
        const fb = sanitizeFeedback(body);
        // bots (honeypot / instant submit): pretend success, store nothing
        if (fb.spam) return json({ ok: true }, 200, headers);
        if (fb.error) return json({ ok: false, ...fb }, 400, headers);
        const who = viewerId(pilot);
        const rules = [
          ['rl:fb:ip:' + ip, 5, 3600],
          ['rl:fb:day:' + moscowDateKey(), 300, 86400], // global cap → bounded KV / Telegram usage
        ];
        if (who) rules.unshift(['rl:fb:p:' + who, 10, 86400]);
        const lim = await limitOr429(env, headers, rules);
        if (lim) return lim;
        const at = Date.now();
        const id = randB36(10);
        const key = 'feedback:' + at + ':' + id;
        const rec = {
          id,
          at,
          ...fb.rec,
          authed: !!pilot.authed,
          pilotId: pilot.authed ? pilot.id : (who ? publicGuestId(who) : null),
          nick: safeName(pilot.name, ''),
          screenshot: fb.shot ? 'data:image/jpeg;base64,' + fb.shot : null,
        };
        await env.PITLANE.put(key, JSON.stringify(rec), {
          expirationTtl: FEEDBACK_TTL,
          metadata: { pid: pilot.authed ? pilot.id : null, type: rec.type, shot: !!fb.shot },
        });
        const forwarded = await forwardFeedbackToTelegram(env, rec, key, fb.shot);
        return json({ ok: true, id, forwarded }, 200, headers);
      }

      // —— v107: «Оспорить» результат топа / дуэли — запись в KV + уведомление владельцу; ничего не удаляется ——
      if (req.method === 'POST' && path === '/dispute') {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const body = await readJson(req, BODY_LIMITS.feedback);
        const kind = body?.kind === 'duel' ? 'duel' : body?.kind === 'top' ? 'top' : null;
        if (!kind) return json({ error: 'kind must be top|duel' }, 400, headers);
        const board = String(body?.board || '').trim().slice(0, 64);
        if (kind === 'top' && !/^(drag|lap|dragc|lapc|straight|sector):[A-Za-z0-9_-]{1,48}$/.test(board)) return json({ error: 'bad board' }, 400, headers);
        const target = String(body?.target || '').trim().slice(0, 64);
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(target)) return json({ error: 'bad target' }, 400, headers);
        const rowAt = boundedNum(body?.at, 0, Date.now() + 86400_000);
        const reason = cleanLabel(body?.reason, 500);
        if (!reason || reason.length < 3) return json({ error: 'reason required' }, 400, headers);
        if (containsPhone(reason)) return json({ error: 'no phone numbers in reason' }, 400, headers);
        const lim = await limitOr429(env, headers, [['rl:disp:p:' + pilot.id, 10, 86400], ['rl:disp:ip:' + ip, 20, 86400], ['rl:disp:day:' + moscowDateKey(), 300, 86400]]);
        if (lim) return lim;
        const at = Date.now();
        const id = randB36(10);
        const key = 'dispute:' + at + ':' + id;
        const rec = { id, at, kind, board: kind === 'top' ? board : null, target, rowAt, reason, by: pilot.id, nick: safeName(pilot.name, ''), status: 'open' };
        await env.PITLANE.put(key, JSON.stringify(rec), { expirationTtl: 365 * 86400, metadata: { pid: pilot.id, kind } });
        const what = kind === 'duel' ? 'дуэль ' + target : board + ' · строка ' + target + (rowAt ? ' · ' + new Date(rowAt).toISOString() : '');
        const forwarded = await forwardFeedbackToTelegram(env, rec, key, null, ['⚖️ Pitlane · оспорить результат', '', what, '', reason, '', '— — —', 'Пилот: ' + (rec.nick || '—') + ' (аккаунт ' + pilot.id + ')', 'Ничего не удалено автоматически. KV: ' + key].join('\n'));
        return json({ ok: true, id, forwarded }, 200, headers);
      }

      // —— Own account ——
      if (path === '/me' && (req.method === 'GET' || req.method === 'PUT')) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const rec = await loadPilot(env.PITLANE, pilot.id);
        if (!rec) return json({ error: 'account not found' }, 404, headers);
        if (req.method === 'PUT') {
          const lim = await limitOr429(env, headers, [['rl:me:p:' + pilot.id, 30, 3600]]);
          if (lim) return lim;
          const body = await readJson(req, BODY_LIMITS.auth);
          let dirty = false;
          if (body && body.nick != null) { // v315: уникальный ник; занят → 409 NICK_TAKEN, ничего не меняем
            const nr = await setPilotNick(env.PITLANE, rec, body.nick);
            if (!nr.ok) return json({ ok: false, error: nr.code === 'NICK_TAKEN' ? 'nick taken' : 'invalid nick', code: nr.code, nick: rec.nick }, nr.code === 'NICK_TAKEN' ? 409 : 400, headers);
            if (nr.changed) dirty = true;
          }
          if (body && 'city' in body) { const c = sanitizeCity(body.city); if (c) rec.city = c; else delete rec.city; dirty = true; } // v234
          if (dirty) await savePilot(env.PITLANE, rec);
        }
        if (await backfillNick(env.PITLANE, rec)) await savePilot(env.PITLANE, rec); // v315: один раз на аккаунт
        return json({ ok: true, pilotId: rec.id, nick: rec.nick, ...(rec.nkDup ? { nickDup: true } : {}), city: rec.city || '', user: ownerUser(rec), banner: publicBanner(rec), carPhoto: publicCarPhoto(rec, true) }, 200, headers);
      }

      // —— v315: проверка ника на лету (поле «Ник» в профиле / онбординге) ——
      if (req.method === 'GET' && path === '/nick/check') {
        const lim = await limitOr429(env, headers, [['rl:nickchk:ip:' + ip, 240, 60]]);
        if (lim) return lim;
        const raw = url.searchParams.get('n') || '';
        const nick = sanitizeNick(raw);
        if (!nick) return json({ ok: true, free: false, code: 'NICK_INVALID' }, 200, headers);
        if (Array.from(nick).length < NICK_MIN) return json({ ok: true, nick, free: false, code: 'NICK_SHORT' }, 200, headers);
        const owner = await nickOwner(env.PITLANE, nickKey(nick));
        const free = !owner || (pilot.authed && owner === pilot.id);
        return json({ ok: true, nick, free, ...(free ? {} : { code: 'NICK_TAKEN' }) }, 200, headers);
      }

      // —— Account deletion (Google Play / 152-ФЗ) ——
      if (req.method === 'DELETE' && path === '/account') {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        // full-KV scan per call → strictly limited
        const lim = await limitOr429(env, headers, [['rl:del:p:' + pilot.id, 3, 3600], ['rl:del:ip:' + ip, 5, 3600]]);
        if (lim) return lim;
        const report = await deleteAccount(env.PITLANE, pilot.id, pilot.token, env);
        return json({ ok: true, deleted: report }, 200, headers);
      }

      // —— Admin: one-off idempotent migration phone ids → opaque uuids ——
      if (req.method === 'POST' && path === '/admin/migrate-pilots') {
        const adm = String(env.ADMIN_TOKEN || '');
        const got = String(req.headers.get('X-Admin-Token') || '');
        if (adm.length < 24) return json({ error: 'not found' }, 404, headers);
        if (await ipHit(env, 'rl:adm:ip:' + ip, 10, 3600)) return json({ error: 'not found' }, 404, headers);
        if (!timingSafeEqualStr(adm, got)) return json({ error: 'not found' }, 404, headers);
        const dry = url.searchParams.get('dry') === '1';
        const report = await migratePilots(env.PITLANE, { dry, env });
        return json({ ok: true, dry, report }, 200, headers);
      }

      // —— v294 Admin: полная очистка чата (лента + комментарии); 404 без ADMIN_TOKEN ——
      if (req.method === 'POST' && path === '/admin/pulse-clear') {
        const adm = String(env.ADMIN_TOKEN || '');
        const got = String(req.headers.get('X-Admin-Token') || '');
        if (adm.length < 24) return json({ error: 'not found' }, 404, headers);
        if (await ipHit(env, 'rl:adm:ip:' + ip, 10, 3600)) return json({ error: 'not found' }, 404, headers);
        if (!timingSafeEqualStr(adm, got)) return json({ error: 'not found' }, 404, headers);
        const { rows: before } = await pulseOp(env, { t: 'replace', rows: [] });
        let cdel = 0, cursor;
        do {
          const l = await env.PITLANE.list({ prefix: 'pcom:', cursor });
          for (const k of l.keys) { await env.PITLANE.delete(k.name); cdel++; }
          cursor = l.list_complete ? null : l.cursor;
        } while (cursor);
        return json({ ok: true, left: before.length, commentsDeleted: cdel }, 200, headers);
      }

      // —— Garage sync (auth required) ——
      if (path === '/garage') {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const gkey = 'garage:' + pilot.id;
        if (req.method === 'GET') {
          const raw = await env.PITLANE.get(gkey);
          if (!raw) return json({ cars: [], carId: null }, 200, headers);
          try {
            const data = JSON.parse(raw);
            return json(
              {
                cars: Array.isArray(data.cars) ? data.cars : Array.isArray(data) ? data : [],
                carId: data.carId || null,
                at: data.at || null,
              },
              200,
              headers
            );
          } catch {
            return json({ cars: [], carId: null }, 200, headers);
          }
        }
        if (req.method === 'PUT') {
          const lim = await limitOr429(env, headers, [['rl:gar:p:' + pilot.id, 60, 3600]]);
          if (lim) return lim;
          const body = await readJson(req, BODY_LIMITS.garage);
          const cars = Array.isArray(body?.cars)
            ? body.cars.slice(0, 40)
            : Array.isArray(body)
              ? body.slice(0, 40)
              : null;
          if (!cars) return json({ error: 'invalid garage' }, 400, headers);
          const payload = {
            cars,
            carId: body?.carId ? cleanLabel(body.carId, 64) : null,
            at: Date.now(),
          };
          // ~1.5MB soft cap
          const ser = JSON.stringify(payload);
          if (ser.length > 1_500_000) return json({ error: 'garage too large' }, 413, headers);
          await env.PITLANE.put(gkey, ser);
          return json({ ok: true, ...payload }, 200, headers);
        }
      }

      // —— Share cards ——
      if (req.method === 'POST' && path === '/share') {
        // v312: карточки результата — только с аккаунтом (раньше аноним мог выпустить «VALID · A» с любым ником и временем)
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const body = await readJson(req, BODY_LIMITS.share);
        const payload = sanitizeSharePayload(body?.payload ?? body);
        if (!payload) {
          return json({ error: 'invalid payload' }, 400, headers);
        }
        const lim = await limitOr429(env, headers, [['rl:share:p:' + pilot.id, 60, 3600], ['rl:share:day:' + moscowDateKey(), 3000, 86400]]);
        if (lim) return lim;
        const prec = await loadPilot(env.PITLANE, pilot.id);
        payload.nick = safeName(prec?.nick, '') || safeName(pilot.name); // v312: ник — из аккаунта
        const mt = await shareRunMatch(env.PITLANE, pilot.id, payload);
        payload.srvOk = mt.ok;
        if (mt.ok) { payload.valid = true; if (mt.gpsQ) payload.gpsQ = mt.gpsQ; } else payload.valid = false;
        const id = shareId();
        await env.PITLANE.put('share:' + id, JSON.stringify({ ...payload, pid: pilot.id }), {
          expirationTtl: SHARE_TTL,
        });
        return json({ id, srvOk: mt.ok }, 200, headers);
      }

      // v233: картинка для Telegram Stories (shareToStory нужен публичный https-URL медиа)
      {
        const sm = path.match(/^\/share\/([A-Za-z0-9_-]{4,40})\/story(\.jpg)?$/);
        if (sm && req.method === 'POST') {
          // v312: картинку карточки может положить только её автор
          const denied = requireAuth(pilot, headers);
          if (denied) return denied;
          const lim = await limitOr429(env, headers, [['rl:story:p:' + pilot.id, 20, 3600], ['rl:story:day:' + moscowDateKey(), 2000, 86400]]);
          if (lim) return lim;
          const card = await kvJson(env.PITLANE, 'share:' + sm[1]);
          if (!card) return json({ error: 'not found' }, 404, headers);
          if (card.pid !== pilot.id) return json({ error: 'forbidden' }, 403, headers);
          const body = await readJson(req, BODY_LIMITS.story);
          const im = sanitizeBannerImage(body?.img);
          if (im.error || im.mime !== 'image/jpeg') return json({ error: im.error || 'jpeg only' }, 400, headers);
          await env.PITLANE.put('shareimg:' + sm[1], JSON.stringify({ mime: im.mime, b64: im.b64 }), { expirationTtl: 2 * 86400 });
          return json({ ok: true, url: new URL(req.url).origin + '/share/' + sm[1] + '/story.jpg' }, 200, headers);
        }
        if (sm && req.method === 'GET') {
          const b = await kvJson(env.PITLANE, 'shareimg:' + sm[1]);
          if (!b || !b.b64 || b.mime !== 'image/jpeg') return json({ error: 'not found' }, 404, headers);
          const bin = atob(b.b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return new Response(bytes, { status: 200, headers: { ...headers, 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=86400' } });
        }
      }
      let m = path.match(/^\/share\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const id = safeDecode(m[1]);
        if (!/^[a-z0-9]{4,40}$/i.test(id)) return json({ error: 'not found' }, 404, headers);
        const raw = await env.PITLANE.get('share:' + id);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        try {
          // v80: whitelist on read too (old cards were stored verbatim; phone-ish nicks → «пилот»)
          const rec = JSON.parse(raw);
          const payload = sanitizeSharePayload(rec);
          if (!payload) return json({ error: 'not found' }, 404, headers);
          // v312: «подтверждено» — только для карточек, которые сервер сверил с топом при создании
          payload.srvOk = !!(rec && isPilotUuid(rec.pid) && rec.srvOk === true && hasDeviceProof(rec));
          if (!payload.srvOk) payload.valid = false;
          return json(payload, 200, headers);
        } catch {
          return json({ error: 'corrupt' }, 500, headers);
        }
      }

      // —— Tops straight ——
      m = path.match(/^\/tops\/straight\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const carId = safeDecode(m[1]);
        if (!slugOk(carId)) return boardResponse(url, [], headers);
        let rows = (await readList(env.PITLANE, `straight:${carId}`))
          .filter(publicEligible)
          .sort((a, b) => a.t - b.t);
        return boardResponse(url, rows, headers);
      }
      if (req.method === 'POST' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const carId = safeDecode(m[1]);
        if (!slugOk(carId)) return json({ error: 'bad car id' }, 400, headers);
        const lim = await limitOr429(env, headers, [['rl:top:p:' + pilot.id, 60, 3600]]);
        if (lim) return lim;
        const body = await readJson(req, BODY_LIMITS.run);
        const res = sanitizeStraight(body, pilot);
        if (res.code) return rejectRun(res.code, headers);
        const row = res.row;
        // reject forged pilot ids in body
        if (body?.pilotId && String(body.pilotId) !== pilot.id) {
          return json({ error: 'pilot mismatch' }, 403, headers);
        }
        row.pilotId = pilot.id;
        row.carId = row.carId || carId;
        if (!publicEligible(row)) return personalOnly(row, headers);
        { const g = await guardRun(env, req, row, pilot.id, headers); if (g) return g; }
        Object.assign(row, carClassStamp(await loadMyCar(env.PITLANE, pilot.id, ROOM_H), row)); // v113
        await applyWeather(env, row, res.geo); // v128
        const after280 = async () => { // v280: сезон города + «Вызов» (0–100 идёт этим путём)
          const prec = await loadPilot(env.PITLANE, pilot.id); const nick = safeName(prec?.nick, '') || pilot.name;
          const r2 = { ...row, ...(prec?.city ? { city: prec.city } : {}) };
          try { await citySeasonRecord(env.PITLANE, r2, '0-100', nick, ROOM_H); } catch (_) {}
          if (body?.chal) { try { return await chalOnDrag(env, ROOM_H, String(body.chal), '0-100', r2, nick, (to, x) => tgNotify(env, to, chalMsg(x), 'challenge', 'chal:' + x.id + ':' + pilot.id)); } catch (_) {} }
          return null;
        };
        if (row.cls === 'c') {
          // v118: зачёт C — только своя доска dragc:0-100 (не в A/B-список машины, не в сезон и не в сток)
          const stored = await upsertDrag(env.PITLANE, '0-100', { ...row, disc: '0-100' }, (b, a, k) => defer(dragOvertake(env, '0-100', k, b, a, pilot.id)));
          const chal = await after280();
          const crow = (await readList(env.PITLANE, boardKey('drag', '0-100', 'c'))).filter(isClassCRow).sort((a, b) => a.t - b.t);
          return json({ ok: true, cls: 'c', stored, ...(chal ? { chal } : {}), wx: row.wx ? publicWx(row.wx) : null, rows: publicRows(crow.slice(0, 50)) }, 200, headers);
        }
        const key = `straight:${carId}`;
        const rows = await readList(env.PITLANE, key);
        rows.push(row);
        rows.sort((a, b) => a.t - b.t);
        await writeList(env.PITLANE, key, rows);
        await indexPilotTop(env.PITLANE, pilot.id, 's', carId);
        // v84: 0–100 also feeds the global per-discipline board (all cars)
        await upsertDrag(env.PITLANE, '0-100', { ...row, carId, disc: '0-100' }, (b, a, k) => defer(dragOvertake(env, '0-100', k, b, a, pilot.id)));
        await seasonRecord0100(env.PITLANE, row, ROOM_H); // v114
        await after280();
        return json(publicRows(rows.filter(publicEligible)), 200, headers);
      }

      // —— Tops lap ——
      // —— v129: история трассы своего пилота (GET, только вошедшим) ——
      m = path.match(/^\/tops\/lap\/([^/]+)\/me$/);
      if (req.method === 'GET' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const trackId = safeDecode(m[1]);
        if (!slugOk(trackId)) return json({ error: 'bad track id' }, 400, headers);
        const lim = await limitOr429(env, headers, [['rl:thist:p:' + pilot.id, 240, 3600]]);
        if (lim) return lim;
        const ab = (await readList(env.PITLANE, boardKey('lap', trackId, 'ab'))).filter(isValidGpsRow);
        const c = (await readList(env.PITLANE, boardKey('lap', trackId, 'c'))).filter(isClassCRow);
        return json({ ok: true, trackId, ab: trackHistory(ab, pilot.id), c: trackHistory(c, pilot.id) }, 200, headers);
      }

      m = path.match(/^\/tops\/lap\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const trackId = safeDecode(m[1]);
        if (!slugOk(trackId)) return boardResponse(url, [], headers);
        const wx = sanitizeWeather(url.searchParams.get('weather'));
        const cls = clsParam(url); // v118: ?cls=c — зачёт C (телефон)
        let rows = (await readList(env.PITLANE, boardKey('lap', trackId, cls))).filter(publicEligible);
        if (wx) rows = rows.filter((r) => r && r.weather === wx);
        rows = rows.filter(prepFilter(url.searchParams.get('prep')));
        rows = rows.filter(cityFilter(url)); // v234
        if (url.searchParams.get('avatars') === '1') {
          rows.sort((a, b) => (parseLapMs(a.t) ?? 1e12) - (parseLapMs(b.t) ?? 1e12));
          await enrichAvatars(env.PITLANE, rows, 40);
          await attachPass(env.PITLANE, rows, 40); // v192
        }
        return boardResponse(url, rows, headers);
      }
      if (req.method === 'POST' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const trackId = safeDecode(m[1]);
        if (!slugOk(trackId)) return json({ error: 'bad track id' }, 400, headers);
        const lim = await limitOr429(env, headers, [['rl:top:p:' + pilot.id, 60, 3600]]);
        if (lim) return lim;
        const body = await readJson(req, BODY_LIMITS.run);
        const res = sanitizeLap(body, pilot, trackId);
        if (res.code) return rejectRun(res.code, headers);
        const row = res.row;
        if (body?.pilotId && String(body.pilotId) !== pilot.id) {
          return json({ error: 'pilot mismatch' }, 403, headers);
        }
        // v97: every saved lap is bound to the active car (model + tyre); no car → not counted
        const myCar = await loadMyCar(env.PITLANE, pilot.id, ROOM_H);
        if (!myCar) return json({ error: 'car required', code: 'NO_CAR', hint: 'Это моя машина: выбери машину и резину' }, 409, headers);
        row.car = myCar.model;
        row.tyre = myCar.tyre;
        if (!publicEligible(row)) return personalOnly(row, headers);
        { const g = await guardRun(env, req, row, pilot.id, headers); if (g) return g; }
        if (myCar.carId) row.carId = myCar.carId;
        Object.assign(row, carClassStamp(myCar, row)); // v113: класс со слов пилота
        await applyWeather(env, row, res.geo); // v128

        row.pilotId = pilot.id;
        { const pr = await loadPilot(env.PITLANE, pilot.id); if (pr?.city) row.city = pr.city; const nn = safeName(pr?.nick, ''); if (nn) row.name = nn; } // v234; v312: ник аккаунта
        const av = row.avatar || null;
        // keep KV lap lists lean — avatar lives in pilotmeta, not on every row
        delete row.avatar;
        if (row.cls === 'c') {
          // v118: зачёт C — своя доска lapc:<трасса>; A/B-доска, секторы, сезон и команды его не видят
          const ckey = boardKey('lap', trackId, 'c');
          const crows = await readList(env.PITLANE, ckey);
          const cbefore = crows.slice();
          crows.push(row);
          await writeList(env.PITLANE, ckey, trimLapBoard(crows, 'c')); // v312
          await defer(lapOvertake(env, trackId, 'c', cbefore, crows, pilot.id)); // v121
          return json({ ok: true, cls: 'c', wx: row.wx ? publicWx(row.wx) : null, rows: publicRows(crows.filter(isClassCRow)) }, 200, headers);
        }
        const key = `lap:${trackId}`;
        const rows = await readList(env.PITLANE, key);
        const lbefore = rows.slice();
        rows.push(row);
        await writeList(env.PITLANE, key, trimLapBoard(rows, 'ab')); // v312
        await defer(lapOvertake(env, trackId, 'ab', lbefore, rows, pilot.id)); // v121
        await indexPilotTop(env.PITLANE, pilot.id, 'l', trackId);
        // remember nick/avatar for sector tops (A/B only; avatar optional)
        if (row.valid && (row.gpsQ === 'A' || row.gpsQ === 'B')) {
          await rememberPilotMeta(env.PITLANE, row.pilotId, row.name, av);
        }
        return json(publicRows(rows.filter(publicEligible)), 200, headers);
      }

      // —— v84: Tops by straight-line discipline (global board, all cars) ——
      m = path.match(/^\/tops\/drag\/([^/]+)$/);
      if (m) {
        const disc = dragDisc(safeDecode(m[1]));
        if (req.method === 'GET') {
          if (!disc) return boardResponse(url, [], headers);
          const car = url.searchParams.get('car');
          const cls = clsParam(url); // v118: ?cls=c — зачёт C (телефон)
          let rows = (await readList(env.PITLANE, boardKey('drag', disc, cls))).filter(publicEligible).sort((a, b) => a.t - b.t);
          if (car && slugOk(car)) rows = rows.filter((r) => r && r.carId === car);
          rows = rows.filter(prepFilter(url.searchParams.get('prep')));
          rows = rows.filter(cityFilter(url)); // v234
          // Keep up to the stored board limit so model/time filters precede the UI top 100.
          rows = rows.slice(0, 200);
          await enrichAvatars(env.PITLANE, rows, 40);
          await attachPass(env.PITLANE, rows, 40); // v205: Pass-косметика и в топах разгона
          return boardResponse(url, rows, headers);
        }
        if (req.method === 'POST') {
          const denied = requireAuth(pilot, headers);
          if (denied) return denied;
          if (!disc) return json({ error: 'bad discipline' }, 400, headers);
          const lim = await limitOr429(env, headers, [['rl:top:p:' + pilot.id, 60, 3600], ['rl:drag:p:' + pilot.id, 200, 86400]]);
          if (lim) return lim;
          const body = await readJson(req, BODY_LIMITS.run);
          if (body?.pilotId && String(body.pilotId) !== pilot.id) return json({ error: 'pilot mismatch' }, 403, headers);
          const rec = await loadPilot(env.PITLANE, pilot.id);
          const res = sanitizeDrag(body, { ...pilot, name: safeName(rec?.nick, '') || pilot.name }, disc);
          if (res.code) return rejectRun(res.code, headers);
          const row = res.row;
          if (!publicEligible(row)) return personalOnly(row, headers);
          row.pilotId = pilot.id;
          if (rec?.city) row.city = rec.city; // v234
          { const g = await guardRun(env, req, row, pilot.id, headers); if (g) return g; }
          // v231: «подтверждено чипом» — время совпало с отметкой, которую чип сам прислал в GpsLive (WSS, токен устройства)
          if (row.src === 'ext') { const at = await chipAttest(env, pilot.id, disc, row.t); row.chip = at.ok ? 1 : 0; }
          Object.assign(row, carClassStamp(await loadMyCar(env.PITLANE, pilot.id, ROOM_H), row)); // v113
          await applyWeather(env, row, res.geo); // v128
          const stored = await upsertDrag(env.PITLANE, disc, row, (b, a, k) => defer(dragOvertake(env, disc, k, b, a, pilot.id)));
          const c = row.cls === 'c';
          // v258: опубликованный (вошедший в топ) замер сам становится сообщением во вкладке «Замеры»
          if (stored) defer(pulseOp(env, { t: 'add', row: {
            id: Date.now().toString(36) + '-' + randB36(8), who: safeName(rec?.nick, '') || safeName(pilot.name, '') || 'Пилот', text: '', img: null,
            car: typeof row.car === 'string' && !containsPhone(row.car) ? cleanLabel(row.car, 80) : '', at: Date.now(), likes: [], cc: 0, pilotId: pilot.id, ch: 'runs', auto: 1,
            run: { d: disc, t: Math.round(Number(row.t) * 100) / 100, src: row.src === 'ext' ? 'chip' : 'phone', car: typeof row.car === 'string' && !containsPhone(row.car) ? cleanLabel(row.car, 60) : '', ok: 1 },
          } }));
          if (disc === '0-100' && !c) await seasonRecord0100(env.PITLANE, row, ROOM_H); // v114 (сезон — только A/B)
          try { await citySeasonRecord(env.PITLANE, row, disc, safeName(rec?.nick, '') || pilot.name, ROOM_H); } catch (_) {} // v280
          let chal = null;
          if (body?.chal) { try { chal = await chalOnDrag(env, ROOM_H, String(body.chal), disc, row, safeName(rec?.nick, '') || pilot.name, (to, x) => tgNotify(env, to, chalMsg(x), 'challenge', 'chal:' + x.id + ':' + pilot.id)); } catch (_) {} } // v280
          const rows = (await readList(env.PITLANE, boardKey('drag', disc, c ? 'c' : 'ab'))).filter(publicEligible).sort((a, b) => a.t - b.t);
          return json({ ok: true, cls: c ? 'c' : 'ab', stored, chip: row.chip ?? null, valid: row.valid, wx: row.wx ? publicWx(row.wx) : null, rows: publicRows(rows.slice(0, 50)), ...(chal ? { chal } : {}) }, 200, headers);
        }
      }

      // —— v112: stock reference (best real A/B row of the same model in class «сток») ——
      m = path.match(/^\/stock\/(lap|drag)\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const kind = m[1];
        const ref = kind === 'lap' ? safeDecode(m[2]) : dragDisc(safeDecode(m[2]));
        if (!ref || !slugOk(ref)) return json({ ok: true, best: null }, 200, headers);
        const lim = await limitOr429(env, headers, [['rl:stock:ip:' + ip, 240, 3600]]);
        if (lim) return lim;
        const carQ = url.searchParams.get('car');
        const carId = slugOk(carQ) ? String(carQ) : null;
        const model = cleanLabel(url.searchParams.get('model'), 80);
        if (!carId && !model) return json({ ok: true, best: null }, 200, headers);
        const best = await stockBest(env.PITLANE, kind, ref, carId, model);
        const pub = best ? publicTopRow(best) : null;
        return json({ ok: true, best: pub ? { name: pub.name, car: pub.car, carId: pub.carId || null, t: pub.t, ms: pub.ms ?? null, gpsQ: pub.gpsQ, at: pub.at, pilotId: pub.pilotId } : null }, 200, headers);
      }

      // —— Tops sector (public A/B best sector times) ——
      m = path.match(/^\/tops\/sector\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const trackId = safeDecode(m[1]);
        if (!slugOk(trackId)) return json({ trackId: null, sectors: [[], [], []] }, 200, headers);
        const sectorParam = url.searchParams.get('sector');
        const wx = sanitizeWeather(url.searchParams.get('weather'));
        let rows = (await readList(env.PITLANE, `lap:${trackId}`)).filter(publicEligible);
        if (wx) rows = rows.filter((r) => r && r.weather === wx);
        if (sectorParam == null || sectorParam === '' || sectorParam === 'all') {
          const sectors = [];
          for (let i = 0; i < 3; i++) {
            let board = buildSectorLeaderboard(rows, i);
            board = await enrichSectorAvatars(env.PITLANE, board);
            sectors.push(publicRows(board));
          }
          return json({ trackId, sectors }, 200, headers);
        }
        const sector = Math.max(0, Math.min(2, Number(sectorParam) | 0 || 0));
        let board = buildSectorLeaderboard(rows, sector);
        board = await enrichSectorAvatars(env.PITLANE, board);
        return json({ trackId, sector, rows: publicRows(board) }, 200, headers);
      }

      // —— Pulse (Paddock feed) ——
      const viewer = pilot.authed ? pilot.id : '';
      if (path === '/pulse') {
        if (req.method === 'GET') {
          const rows = await readList(env.PITLANE, 'pulse');
          // v84: ?top=day → last 24 h, most liked first, light payload (no images) for the home screen
          if (url.searchParams.get('top') === 'day') {
            const since = Date.now() - DAY_MS;
            const day = rows.filter((r) => r && Number(r.at) >= since)
              .sort((a, b) => ((b.likes || []).length - (a.likes || []).length) || ((b.at || 0) - (a.at || 0)))
              .slice(0, 10);
            const dayA = await attachAvaVer(env.PITLANE, day);
            return json(publicPulseList(dayA, viewer), 200, headers);
          }
          rows.sort((a, b) => (b.at || 0) - (a.at || 0));
          // v125: ?recent=1 → свежие 12 постов, лёгкий ответ без картинок — превью «чата» на Главной
          if (url.searchParams.get('recent') === '1') {
            return json(publicPulseList(await attachAvaVer(env.PITLANE, rows.slice(0, 12)), viewer), 200, headers);
          }
          const full = await attachAvaVer(env.PITLANE, rows.slice(0, 200), 30);
          await attachPass(env.PITLANE, full, 30); // v205: номер/рамка/пин Pass у ников в чате
          return json(publicPulseList(full, viewer), 200, headers);
        }
        if (req.method === 'POST') {
          const denied = requireAuth(pilot, headers);
          if (denied) return denied;
          // v134: лимит под чат (было 10/ч — в живом чате упирались за минуты, а клиент молча терял пост)
          const lim = await limitOr429(env, headers, [['rl:pulseb:p:' + pilot.id, 15, 60], ['rl:pulse:p:' + pilot.id, 60, 3600], ['rl:pulsed:p:' + pilot.id, 300, 86400]]);
          if (lim) return lim;
          const body = await readJson(req, BODY_LIMITS.pulse);
          const prec = await loadPilot(env.PITLANE, pilot.id);
          const row = sanitizePulse(body, { ...pilot, name: safeName(prec?.nick, '') || pilot.name }); // v312: ник аккаунта
          if (!row) return json({ error: 'invalid pulse' }, 400, headers);
          if (row.run) await verifyRunAtt(env.PITLANE, pilot.id, row.run); // v258
          const img = row._img || null; delete row._img;
          if (img) {
            const ilim = await limitOr429(env, headers, [['rl:pimg:p:' + pilot.id, PULSE_IMG_DAY, 86400]]); // v312
            if (ilim) return ilim;
            await env.PITLANE.put('pimg:' + row.id, img, { expirationTtl: PULSE_IMG_TTL, metadata: { pid: pilot.id } });
          }
          try { const av = sanitizeAvatar(body && body.ava); if (av) await rememberPilotMeta(env.PITLANE, pilot.id, row.who, av); } catch (_) {} // v311; v314: TG-фото не затирает аватарку сайта, без ava — фолбэк photoRef при чтении
          const { res, rows } = await pulseOp(env, { t: 'add', row });
          if (img && res.dup) await env.PITLANE.delete('pimg:' + row.id); // повтор того же cid — фото уже у исходного поста
          const h2 = { ...headers, 'X-Pulse-Id': String(res.id || ''), ...(res.dup ? { 'X-Pulse-Dup': '1' } : {}) };
          const outRows = await attachAvaVer(env.PITLANE, rows.slice(0, 200), 30);
          await attachPass(env.PITLANE, outRows, 30); // v314: значки у ника и сразу после отправки
          return json(publicPulseList(outRows, viewer), 200, h2);
        }
      }

      // v312: фото поста (отдельный ключ pimg:<id>; старые посты — из встроенного img в ленте)
      m = path.match(/^\/pulse\/([^/]+)\/img$/);
      if (req.method === 'GET' && m) {
        const id = safeDecode(m[1]);
        if (!POST_ID_RE.test(id)) return json({ error: 'not found' }, 404, headers);
        let src = await env.PITLANE.get('pimg:' + id);
        if (!src) { const p = (await readList(env.PITLANE, 'pulse')).find((x) => x && x.id === id); src = p && typeof p.img === 'string' ? p.img : null; }
        const mm = src && PULSE_IMG_RE.test(src) ? src.match(/^data:(image\/[a-z]+);base64,(.+)$/i) : null;
        if (!mm) return json({ error: 'not found' }, 404, headers);
        const bin = atob(mm[2]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, { status: 200, headers: { ...headers, 'Content-Type': mm[1].toLowerCase().replace('jpg', 'jpeg'), 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=86400' } });
      }

      // v83: like toggle → compact answer { id, likeCount, liked } (client updates optimistically)
      m = path.match(/^\/pulse\/([^/]+)\/like$/);
      if (req.method === 'POST' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const id = safeDecode(m[1]).slice(0, 64);
        const lim = await limitOr429(env, headers, [['rl:like:p:' + pilot.id, 120, 3600]]);
        if (lim) return lim;
        // Likes are keyed by the opaque account id (never a phone / nick); one per account (toggle).
        // v134: через PulseHub — лайк больше не перезаписывает ленту устаревшей копией
        const body = await readJson(req, 1024).catch(() => null);
        const { res } = await pulseOp(env, { t: 'like', id, who: pilot.id, want: body && typeof body.liked === 'boolean' ? body.liked : undefined });
        if (!res.ok) return json({ error: 'not found' }, 404, headers);
        return json({ ok: true, id: res.id, likeCount: res.likeCount, liked: res.liked }, 200, headers);
      }

      // v83: comments under a post
      m = path.match(/^\/pulse\/([^/]+)\/comments$/);
      if (m) {
        const postId = safeDecode(m[1]);
        if (!POST_ID_RE.test(postId)) return json({ error: 'not found' }, 404, headers);
        const ckey = 'pcom:' + postId;
        if (req.method === 'GET') {
          const rows = await readList(env.PITLANE, 'pulse');
          if (!rows.some((x) => x && x.id === postId)) return json({ error: 'not found' }, 404, headers);
          const list = (await kvJson(env.PITLANE, ckey)) || [];
          const withAva = await attachAvaVer(env.PITLANE, Array.isArray(list) ? list : [], 30);
          await attachPass(env.PITLANE, withAva, 30); // v314: рамка/пин/номер у ников в комментариях
          const out = withAva.map((c) => publicComment(c, viewer)).filter(Boolean);
          return json({ postId, count: out.length, comments: out }, 200, headers);
        }
        if (req.method === 'POST') {
          const denied = requireAuth(pilot, headers);
          if (denied) return denied;
          const body = await readJson(req, 8 * 1024);
          const raw = String(body?.text ?? '');
          const text = cleanText(raw, COMMENT_MAX + 1);
          if (!text) return json({ error: 'empty comment' }, 400, headers);
          if (text.length > COMMENT_MAX) return json({ error: 'comment too long', max: COMMENT_MAX }, 400, headers);
          const lim = await limitOr429(env, headers, [
            ['rl:comb:p:' + pilot.id, 3, 30], // burst: ≤ 3 per 30 s
            ['rl:com:p:' + pilot.id, 30, 3600],
            ['rl:comd:p:' + pilot.id, 150, 86400],
          ]);
          if (lim) return lim;
          const rows = await readList(env.PITLANE, 'pulse');
          const post = rows.find((x) => x && x.id === postId);
          if (!post) return json({ error: 'not found' }, 404, headers);
          let list = (await kvJson(env.PITLANE, ckey)) || [];
          if (!Array.isArray(list)) list = [];
          if (list.length >= COMMENTS_PER_POST) return json({ error: 'comments closed' }, 409, headers);
          // anti-spam: the same text from the same pilot twice in a row under one post
          const last = list.filter((c) => c && c.pilotId === pilot.id).slice(-1)[0];
          if (last && last.text === text) return json({ error: 'duplicate' }, 409, headers);
          const rec = await loadPilot(env.PITLANE, pilot.id);
          const c = {
            id: Date.now().toString(36) + randB36(6),
            pilotId: pilot.id,
            who: safeName(rec?.nick, '') || safeName(pilot.name, '') || 'Пилот',
            text,
            at: Date.now(),
          };
          list.push(c);
          await env.PITLANE.put(ckey, JSON.stringify(list));
          await pulseOp(env, { t: 'cc', map: { [postId]: list.length }, last: { [postId]: pcomLast(list) } });
          return json({ ok: true, postId, count: list.length, comment: publicComment(c, viewer) }, 200, headers);
        }
      }
      // v260: лучший ответ на вопрос — только автор вопроса
      m = path.match(/^\/pulse\/([^/]+)\/best$/);
      if (req.method === 'POST' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const postId = safeDecode(m[1]);
        if (!POST_ID_RE.test(postId)) return json({ error: 'not found' }, 404, headers);
        const lim = await limitOr429(env, headers, [['rl:best:p:' + pilot.id, 30, 3600]]);
        if (lim) return lim;
        const body = await readJson(req, 1024);
        const cid = body?.cid == null ? '' : String(body.cid);
        const rows = await readList(env.PITLANE, 'pulse');
        const post = rows.find((x) => x && x.id === postId);
        if (!post) return json({ error: 'not found' }, 404, headers);
        if (post.pilotId !== pilot.id) return json({ error: 'forbidden' }, 403, headers);
        if (post.ch !== 'q') return json({ error: 'not a question' }, 400, headers);
        if (cid) {
          if (!COMMENT_ID_RE.test(cid)) return json({ error: 'not found' }, 404, headers);
          const list = (await kvJson(env.PITLANE, 'pcom:' + postId)) || [];
          if (!Array.isArray(list) || !list.some((c) => c && c.id === cid)) return json({ error: 'not found' }, 404, headers);
        }
        const { res } = await pulseOp(env, { t: 'best', id: postId, pid: pilot.id, cid: cid || null });
        return json({ ok: !!res?.ok, postId, best: res?.best || null }, res?.ok ? 200 : 403, headers);
      }
      m = path.match(/^\/pulse\/([^/]+)\/comments\/([^/]+)$/);
      if (req.method === 'DELETE' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const postId = safeDecode(m[1]);
        const cid = safeDecode(m[2]);
        if (!POST_ID_RE.test(postId) || !COMMENT_ID_RE.test(cid)) return json({ error: 'not found' }, 404, headers);
        const lim = await limitOr429(env, headers, [['rl:comx:p:' + pilot.id, 60, 3600]]);
        if (lim) return lim;
        const ckey = 'pcom:' + postId;
        let list = (await kvJson(env.PITLANE, ckey)) || [];
        if (!Array.isArray(list)) list = [];
        const c = list.find((x) => x && x.id === cid);
        if (!c) return json({ error: 'not found' }, 404, headers);
        // only the comment's author can delete it
        if (c.pilotId !== pilot.id) return json({ error: 'forbidden' }, 403, headers);
        list = list.filter((x) => x !== c);
        if (list.length) await env.PITLANE.put(ckey, JSON.stringify(list));
        else await env.PITLANE.delete(ckey);
        const rows = await readList(env.PITLANE, 'pulse');
        const post = rows.find((x) => x && x.id === postId);
        if (post) await pulseOp(env, { t: 'cc', map: { [postId]: list.length }, last: { [postId]: pcomLast(list) }, unbest: { [postId]: cid } });
        return json({ ok: true, postId, count: list.length }, 200, headers);
      }

      m = path.match(/^\/pulse\/([^/]+)$/);
      if (req.method === 'DELETE' && m) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const id = safeDecode(m[1]).slice(0, 64);
        // Only the author (by account id) can delete a post.
        const { res, rows } = await pulseOp(env, { t: 'del', id, pid: pilot.id });
        if (res.deleted && POST_ID_RE.test(id)) await env.PITLANE.delete('pcom:' + id);
        const outRows = await attachAvaVer(env.PITLANE, rows.slice(0, 200), 30); // v314: после удаления аватарки/значки не пропадают
        await attachPass(env.PITLANE, outRows, 30);
        return json(publicPulseList(outRows, viewer), 200, headers);
      }

      // —— v127: миниатюра аватарки пилота (кэшируемая; только уже сохранённые thumbs ≤16 КБ или Telegram CDN) ——
      m = path.match(/^\/pilot\/([^/]+)\/avatar$/);
      if (req.method === 'GET' && m) {
        const pid = safeDecode(m[1]);
        if (!isPilotUuid(pid)) return json({ error: 'not found' }, 404, headers);
        const meta = await kvJson(env.PITLANE, 'pilotmeta:' + pid);
        const av = sanitizeAvatar(meta?.avatar) || sanitizeAvatar((await loadPilot(env.PITLANE, pid))?.photoRef); // v311: фолбэк на фото из Telegram
        if (!av) return json({ error: 'not found' }, 404, headers);
        const cache = { 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'cross-origin' };
        if (av.startsWith('data:')) {
          const mm = av.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
          if (!mm) return json({ error: 'not found' }, 404, headers);
          const bin = Uint8Array.from(atob(mm[2]), (ch) => ch.charCodeAt(0));
          return new Response(bin, { status: 200, headers: { ...cache, 'Content-Type': mm[1].toLowerCase().replace('jpg', 'jpeg') } });
        }
        return new Response(null, { status: 302, headers: { ...cache, Location: av } });
      }

      // —— v131: подписки на пилота / команду ——
      if (path === '/me/follows' && req.method === 'GET') {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const items = await listFollows(env.PITLANE, pilot.id, NOTIFY_H);
        const out = [];
        for (const x of items) {
          let name = x.name;
          if (x.kind === 'pilot') { const mt = await kvJson(env.PITLANE, 'pilotmeta:' + x.id); const rec = mt ? null : await loadPilot(env.PITLANE, x.id); if (!mt && !rec) continue; name = safeName(mt?.nick || rec?.nick || name, 'Пилот'); }
          else { const c = await kvJson(env.PITLANE, 'crew:' + x.id); if (!c) continue; name = safeName(c.name, 'Команда'); }
          out.push({ kind: x.kind, id: x.kind === 'pilot' ? pubId(x.id) : x.id, name, at: x.at || null });
        }
        return json({ ok: true, items: out, max: FOLLOW_MAX }, 200, headers);
      }
      if (path === '/follow' && req.method === 'POST') {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const lim = await limitOr429(env, headers, [['rl:follow:p:' + pilot.id, 60, 3600]]);
        if (lim) return lim;
        const body = await readJson(req, 2048);
        const kind = body?.kind === 'team' ? 'team' : body?.kind === 'pilot' ? 'pilot' : null;
        const id = String(body?.id || '').slice(0, 64);
        if (!kind || !id) return json({ error: 'bad request', code: 'bad_target' }, 400, headers);
        let name = '';
        if (kind === 'pilot') {
          if (!isPilotUuid(id)) return json({ error: 'not found', code: 'not_found' }, 404, headers);
          if (id === pilot.id) return json({ error: 'self', code: 'self' }, 400, headers);
          const mt = await kvJson(env.PITLANE, 'pilotmeta:' + id); const rec = mt ? null : await loadPilot(env.PITLANE, id);
          if (!mt && !rec) return json({ error: 'not found', code: 'not_found' }, 404, headers);
          name = safeName(mt?.nick || rec?.nick, 'Пилот');
        } else {
          if (!/^[\w-]{3,64}$/.test(id)) return json({ error: 'not found', code: 'not_found' }, 404, headers);
          const c = await kvJson(env.PITLANE, 'crew:' + id);
          if (!c) return json({ error: 'not found', code: 'not_found' }, 404, headers);
          name = safeName(c.name, 'Команда');
        }
        const r = await setFollow(env.PITLANE, pilot.id, { kind, id, name, on: body?.on !== false }, NOTIFY_H);
        if (r.code) return json({ error: r.code, code: r.code, max: FOLLOW_MAX }, 409, headers);
        return json({ ok: true, following: body?.on !== false, count: r.items.length, max: FOLLOW_MAX }, 200, headers);
      }

      // —— v83: public pilot profile (public fields only) ——
      m = path.match(/^\/pilot\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const pid = safeDecode(m[1]);
        if (!isPilotUuid(pid)) return json({ error: 'not found' }, 404, headers);
        const prof = await buildPilotProfile(env.PITLANE, pid, viewer);
        if (!prof) return json({ error: 'not found' }, 404, headers);
        try { const tmp = { pilotId: pid }; await attachPass(env.PITLANE, [tmp]); if (tmp.pp) prof.pp = tmp.pp; Object.assign(prof, nickBadges(tmp)); } catch (_) {} // v206; v314: номер и титул: рамка/номер/пин в чужом профиле
        try { const mc = await loadMyCar(env.PITLANE, pid, ROOM_H); if (mc && Array.isArray(mc.mods) && mc.mods.length) prof.carMods = { model: mc.model, carId: mc.carId || null, mods: mc.mods.slice(0, 16) }; } catch (_) {} // v305: доработки машины
        return json(prof, 200, headers);
      }


      // —— v89: Ghosts ——
      if (req.method === 'POST' && path === '/ghost') {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const lim = await limitOr429(env, headers, [
          ['rl:ghost:ip:' + ip, 40, 3600], ['rl:ghost:p:' + pilot.id, 20, 3600], ['rl:ghostd:p:' + pilot.id, 100, 86400],
        ]);
        if (lim) return lim;
        const body = await readJson(req, BODY_LIMITS.ghost);
        if (!body) return json({ error: 'invalid json' }, 400, headers);
        if (body.pilotId && String(body.pilotId) !== pilot.id) return json({ error: 'pilot mismatch' }, 403, headers);
        const res = sanitizeGhostBody(body);
        if (res.error) return json({ error: res.error }, 400, headers);
        // v104: призрак принимается только к своему серверно зачтённому результату с тем же временем
        {
          const key = res.row.kind === 'lap' ? 'lap:' + res.row.ref : 'drag:' + res.row.ref;
          const srvMs = (r) => (res.row.kind === 'lap' ? Number(r.ms) : Number(r.t) * 1000);
          const tol = Math.max(150, res.row.tMs * 0.005); // клиентские ворота/интерполяция ≠ серверные на доли секунды
          const mine = (await readList(env.PITLANE, key)).filter((r) => r && r.pilotId === pilot.id && isValidGpsRow(r) &&
            Math.abs(srvMs(r) - res.row.tMs) <= tol).sort((x, y) => Math.abs(srvMs(x) - res.row.tMs) - Math.abs(srvMs(y) - res.row.tMs))[0];
          if (!mine) return rejectRun('not_verified', headers);
          res.row.gpsQ = mine.gpsQ;
          res.row.tMs = Math.round(srvMs(mine)); // время призрака = серверное время зачтённого результата
          res.row.srv = 1;
        }
        const rec = await loadPilot(env.PITLANE, pilot.id);
        const name = safeName(rec?.nick || pilot.name);
        const up = await upsertGhost(env.PITLANE, pilot, name, res.row, res.data);
        const top = (await readList(env.PITLANE, 'ghosts:' + res.row.kind + ':' + res.row.ref)).slice(0, 3).map(publicGhostMeta);
        return json({ ok: true, ...up, top }, 200, headers);
      }
      m = path.match(/^\/ghost\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        if (await burstLimited(env, 'RL_GHOST', ip)) return json({ error: 'rate limit', retry: 60 }, 429, { ...headers, 'Retry-After': '60' });
        const id = safeDecode(m[1]);
        if (!GHOST_ID_RE.test(id)) return json({ error: 'not found' }, 404, headers);
        const g = await kvJson(env.PITLANE, 'ghost:' + id);
        if (!g) return json({ error: 'not found' }, 404, headers);
        return json(publicGhost(g), 200, headers);
      }
      m = path.match(/^\/ghosts\/top\/(?:(drag)\/)?([^/]+)$/);
      if (req.method === 'GET' && m) {
        if (await burstLimited(env, 'RL_GHOST', ip)) return json({ error: 'rate limit', retry: 60 }, 429, { ...headers, 'Retry-After': '60' });
        const kind = m[1] ? 'drag' : 'lap';
        const ref = ghostRef(kind, safeDecode(m[2]));
        if (!ref) return json({ error: kind === 'drag' ? 'ghosts only for 0-100 and 402m' : 'bad track id' }, 400, headers);
        return json(await ghostTop(env.PITLANE, kind, ref), 200, headers);
      }

      // —— v89: Profile banner ——
      // —— v314: аватарка с сайта → сервер (чтобы в чате/топах её видели другие, даже без нового поста) ——
      if (path === '/me/avatar' && (req.method === 'PUT' || req.method === 'DELETE')) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const lim = await limitOr429(env, headers, [['rl:mava:p:' + pilot.id, 20, 3600]]);
        if (lim) return lim;
        const rec = await loadPilot(env.PITLANE, pilot.id);
        if (!rec) return json({ error: 'account not found' }, 404, headers);
        const body = req.method === 'PUT' ? await readJson(req, BODY_LIMITS.auth) : null;
        const av = req.method === 'PUT' ? sanitizeAvatar(body && body.ava) : null;
        if (req.method === 'PUT' && !av) return json({ error: 'invalid avatar' }, 400, headers);
        await rememberPilotMeta(env.PITLANE, pilot.id, rec.nick || '', av, { force: true }); // DELETE → снова фото Telegram (photoRef)
        const cur = av || sanitizeAvatar(rec.photoRef);
        return json({ ok: true, ava: cur ? avatarVer(cur) : null, custom: !!av }, 200, headers);
      }

      if (path === '/me/banner' && (req.method === 'PUT' || req.method === 'DELETE')) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const lim = await limitOr429(env, headers, [['rl:ban:ip:' + ip, 40, 3600], ['rl:ban:p:' + pilot.id, 20, 3600]]);
        if (lim) return lim;
        const rec = await loadPilot(env.PITLANE, pilot.id);
        if (!rec) return json({ error: 'account not found' }, 404, headers);
        const body = req.method === 'PUT' ? await readJson(req, BODY_LIMITS.banner) : null;
        if (req.method === 'DELETE' || body?.id === null || body?.id === '') {
          delete rec.banner;
          await env.PITLANE.delete('pbanner:' + pilot.id);
        } else if (body?.image) {
          const img = sanitizeBannerImage(body.image);
          if (img.error) return json({ error: img.error }, 400, headers);
          const v = Date.now().toString(36);
          await env.PITLANE.put('pbanner:' + pilot.id, JSON.stringify({ mime: img.mime, b64: img.b64, v, at: Date.now() }));
          rec.banner = 'custom:' + v;
        } else if (body?.id != null) {
          if (!bannerIdOk(body.id)) return json({ error: 'unknown banner' }, 400, headers);
          rec.banner = String(body.id);
          await env.PITLANE.delete('pbanner:' + pilot.id);
        } else {
          return json({ error: 'id or image required' }, 400, headers);
        }
        await savePilot(env.PITLANE, rec);
        return json({ ok: true, pilotId: rec.id, banner: publicBanner(rec) }, 200, headers);
      }
      // —— v132: фото своей машины ——
      if (path === '/me/car-photo' && (req.method === 'PUT' || req.method === 'DELETE')) {
        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const lim = await limitOr429(env, headers, [['rl:cph:ip:' + ip, 40, 3600], ['rl:cph:p:' + pilot.id, 20, 3600]]);
        if (lim) return lim;
        const rec = await loadPilot(env.PITLANE, pilot.id);
        if (!rec) return json({ error: 'account not found' }, 404, headers);
        if (req.method === 'DELETE') {
          delete rec.carPhoto; delete rec.carPhotoShare;
          await env.PITLANE.delete(carPhotoKey(pilot.id));
        } else {
          const body = await readJson(req, PCAR_BODY);
          if (!body || typeof body !== 'object') return json({ error: 'image or share required', code: 'bad_request' }, 400, headers);
          if (body.image != null) {
            const img = sanitizeCarPhoto(body.image);
            if (img.error) return json({ error: img.error, code: img.code, max: PCAR_MAX }, img.code === 'too_large' ? 413 : 400, headers);
            const v = Date.now().toString(36);
            await env.PITLANE.put(carPhotoKey(pilot.id), JSON.stringify({ mime: img.mime, b64: img.b64, v, at: Date.now() }));
            rec.carPhoto = v;
          } else if (typeof body.share !== 'boolean') return json({ error: 'image or share required', code: 'bad_request' }, 400, headers);
          if (typeof body.share === 'boolean') {
            if (!rec.carPhoto) return json({ error: 'no photo', code: 'no_photo' }, 409, headers);
            rec.carPhotoShare = body.share;
          }
        }
        await savePilot(env.PITLANE, rec);
        return json({ ok: true, pilotId: rec.id, carPhoto: publicCarPhoto(rec, true) }, 200, headers);
      }
      m = path.match(/^\/car-photo\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        if (await burstLimited(env, 'RL_GHOST', ip)) return json({ error: 'rate limit', retry: 60 }, 429, { ...headers, 'Retry-After': '60' });
        const pid = safeDecode(m[1]);
        if (!isPilotUuid(pid)) return json({ error: 'not found' }, 404, headers);
        const b = await kvJson(env.PITLANE, carPhotoKey(pid));
        if (!b || !b.b64 || !['image/webp', 'image/jpeg', 'image/avif'].includes(b.mime)) return json({ error: 'not found' }, 404, headers);
        const bin = atob(b.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, { status: 200, headers: { ...headers, 'Content-Type': b.mime, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=604800, immutable' } });
      }
      m = path.match(/^\/banner\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        if (await burstLimited(env, 'RL_GHOST', ip)) return json({ error: 'rate limit', retry: 60 }, 429, { ...headers, 'Retry-After': '60' });
        const pid = safeDecode(m[1]);
        if (!isPilotUuid(pid)) return json({ error: 'not found' }, 404, headers);
        const b = await kvJson(env.PITLANE, 'pbanner:' + pid);
        if (!b || !b.b64 || (b.mime !== 'image/webp' && b.mime !== 'image/jpeg')) return json({ error: 'not found' }, 404, headers);
        const bin = atob(b.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, {
          status: 200,
          headers: {
            ...headers,
            'Content-Type': b.mime,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'",
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'Cache-Control': 'public, max-age=86400',
          },
        });
      }

      // —— Duels / Challenge ——
      if (req.method === 'POST' && path === '/duel') {
        const deniedD = requireAuth(pilot, headers);
        if (deniedD) return deniedD;
        const body = await readJson(req, BODY_LIMITS.run);
        const type = body?.type === 'lap' ? 'lap' : body?.type === 'drag' ? 'drag' : null;
        if (!type) return json({ error: 'type must be drag|lap' }, 400, headers);
        const trackId = type === 'lap' ? String(body?.trackId || '').trim().slice(0, 64) : null;
        if (type === 'lap' && !slugOk(trackId)) return json({ error: 'trackId required for lap' }, 400, headers);
        const who = pilotLabel(pilot, body);
        if (!who.id) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        if (!who.name) return json({ error: 'createdBy / nick required' }, 400, headers);
        const lim = await limitOr429(env, headers, [['rl:duel:ip:' + ip, 20, 3600], ['rl:duel:p:' + who.id, 20, 86400]]);
        if (lim) return lim;
        const note = body?.note != null ? cleanLabel(body.note, 140) : '';
        // v89: duel length 1 / 3 / 7 days (default 7 — old clients unchanged)
        const days = body?.days == null ? 7 : Number(body.days);
        if (![1, 3, 7].includes(days)) return json({ error: 'days must be 1, 3 or 7' }, 400, headers);
        const id = duelId();
        const now = Date.now();
        const duel = {
          id,
          type,
          trackId,
          note,
          status: 'open',
          createdAt: now,
          expiresAt: now + days * 86400_000,
          days,
          createdBy: who,
          challenger: null,
          creatorRun: null,
          challengerRun: null,
          winner: null,
        };
        // v118: класс вызова: 'c' — телефон на телефон, 'ab' — только внешний GPS; не задан — по первому заезду
        if (body?.cls === 'c' || body?.cls === 'ab') duel.cls = body.cls;
        // v121: вызов конкретному пилоту (из его профиля / топа) → ему «Тебя вызвали»; занять слот соперника может только он
        let toRec = null;
        if (body?.to != null && body.to !== '') {
          const toId = String(body.to);
          if (!isPilotUuid(toId) || toId === who.id) return json({ error: 'bad addressee' }, 400, headers);
          toRec = await loadPilot(env.PITLANE, toId);
          if (!toRec) return json({ error: 'pilot not found' }, 404, headers);
          const limTo = await limitOr429(env, headers, [['rl:duelto:p:' + who.id, 10, 86400]]);
          if (limTo) return limTo;
          duel.to = { id: toId, name: safeName(toRec.nick) };
        }
        // v89: "beat my lap / run" — attach the creator's ghost (frozen copy) and lock in the target time
        if (body?.ghostId != null) {
          if (!pilot.authed) return json({ error: 'auth required for ghost duel' }, 401, headers);
          const gid = String(body.ghostId);
          const src = GHOST_ID_RE.test(gid) ? await kvJson(env.PITLANE, 'ghost:' + gid) : null;
          if (!src) return json({ error: 'ghost not found' }, 404, headers);
          if (src.pilotId !== pilot.id) return json({ error: 'not your ghost' }, 403, headers);
          if (src.srv !== 1) return rejectRun('not_verified', headers);
          if (type === 'lap' && (src.kind !== 'lap' || src.ref !== trackId)) return json({ error: 'ghost track mismatch' }, 400, headers);
          if (type === 'drag' && src.kind !== 'drag') return json({ error: 'ghost discipline mismatch' }, 400, headers);
          const dgid = ghostId();
          const copy = { ...src, id: dgid, duel: id, at: Date.now() };
          await env.PITLANE.put('ghost:' + dgid, JSON.stringify(copy), {
            expirationTtl: days * 86400 + 86400,
            metadata: { pid: pilot.id, kind: src.kind, ref: src.ref, duel: id },
          });
          duel.ghostId = dgid;
          if (type === 'drag') duel.disc = src.ref;
          duel.creatorRun = {
            name: who.name,
            car: src.car || '',
            t: type === 'lap' ? fmtLapMsStr(src.tMs) : Math.round(src.tMs) / 1000,
            ms: type === 'lap' ? src.tMs : undefined,
            gps: true,
            valid: true,
            gpsQ: src.gpsQ,
            cls: src.gpsQ === 'C' ? 'c' : 'ab',
            pilotId: pilot.id,
            ghost: true,
            at: now,
          };
          duel.cls = duel.creatorRun.cls;
        }
        await env.PITLANE.put('duel:' + id, JSON.stringify(duel), { expirationTtl: days * 86400 + 86400 });
        await indexDuelEnd(env.PITLANE, duel); // v121: «дуэль заканчивается» — только для новых дуэлей
        if (duel.to) {
          await defer(notifyEvent(env, duel.to.id, { type: 'challenge', key: 'ch:' + id, msg: msgChallenge({ duelId: id, fromName: safeName(who.name), type, disc: DISC_TITLE[duel.disc] || null, trackId, days, cls: duel.cls }) }, NOTIFY_H));
          const tidx = 'duelidx:' + duel.to.id;
          let ti = [];
          try { ti = JSON.parse((await env.PITLANE.get(tidx)) || '[]'); if (!Array.isArray(ti)) ti = []; } catch { ti = []; }
          ti = [...new Set([id, ...ti])].slice(0, 40);
          await env.PITLANE.put(tidx, JSON.stringify(ti), { expirationTtl: DUEL_TTL + 86400 });
        }
        // index for mine list
        const ikey = 'duelidx:' + who.id;
        let idx = [];
        try {
          const raw = await env.PITLANE.get(ikey);
          if (raw) idx = JSON.parse(raw);
          if (!Array.isArray(idx)) idx = [];
        } catch { idx = []; }
        idx.unshift(id);
        idx = [...new Set(idx)].slice(0, 40);
        await env.PITLANE.put(ikey, JSON.stringify(idx), { expirationTtl: DUEL_TTL + 86400 });
        return json(publicDuel(duel), 200, headers);
      }

      if (req.method === 'GET' && path === '/duels') {
        const mine = String(url.searchParams.get('mine') || '').trim().slice(0, 64);
        if (!mine) return json({ error: 'mine= required' }, 400, headers);
        // v80: only your own list (was: anyone could list any pilot's duels by id)
        if (mine !== viewerId(pilot)) return json([], 200, headers);
        let ids = [];
        try {
          const raw = await env.PITLANE.get('duelidx:' + mine);
          if (raw) ids = JSON.parse(raw);
          if (!Array.isArray(ids)) ids = [];
        } catch { ids = []; }
        const out = [];
        for (const id of ids.slice(0, 40)) {
          const raw = await env.PITLANE.get('duel:' + id);
          if (!raw) continue;
          try {
            let d = JSON.parse(raw);
            const before = d.status;
            d = refreshDuelStatus(d);
            if (d.status !== before) {
              await env.PITLANE.put('duel:' + id, JSON.stringify(d), { expirationTtl: duelKvTtl(d) });
            }
            out.push(publicDuel(d));
          } catch (_) {}
        }
        return json(out, 200, headers);
      }

      m = path.match(/^\/duel\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const id = safeDecode(m[1]).slice(0, 64);
        const raw = await env.PITLANE.get('duel:' + id);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        let d;
        try { d = JSON.parse(raw); } catch { return json({ error: 'corrupt' }, 500, headers); }
        const before = d.status;
        d = refreshDuelStatus(d);
        if (d.status !== before) {
          await env.PITLANE.put('duel:' + id, JSON.stringify(d), { expirationTtl: duelKvTtl(d) });
        }
        const out = publicDuel(d);
        // v89: profile banners for the VS header (2 bounded reads, accounts only)
        for (const k of ['createdBy', 'challenger']) {
          const pid = d[k]?.id;
          if (out[k] && isPilotUuid(pid)) {
            const prec = await loadPilot(env.PITLANE, pid);
            const b = publicBanner(prec);
            if (b) out[k].banner = b;
          }
        }
        return json(out, 200, headers);
      }

      m = path.match(/^\/duel\/([^/]+)\/run$/);
      if (req.method === 'POST' && m) {
        const id = safeDecode(m[1]).slice(0, 64);
        const raw = await env.PITLANE.get('duel:' + id);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        let d;
        try { d = JSON.parse(raw); } catch { return json({ error: 'corrupt' }, 500, headers); }
        d = refreshDuelStatus(d);
        if (d.status === 'expired') return json({ error: 'duel expired', duel: publicDuel(d) }, 410, headers);
        if (d.status === 'ready') return json({ error: 'duel locked', duel: publicDuel(d) }, 409, headers);

        const denied = requireAuth(pilot, headers);
        if (denied) return denied;
        const body = await readJson(req, BODY_LIMITS.run);
        const who = pilotLabel(pilot, body);
        if (!who.id) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        const lim = await limitOr429(env, headers, [['rl:drun:ip:' + ip, 30, 3600]]);
        if (lim) return lim;
        const run = sanitizeDuelRun(body, { id: who.id, name: who.name }, d.type, d.trackId, d.disc);
        if (!run || run.code) return rejectRun(run?.code || 'gps_c', headers);
        // v118: сравнение только внутри класса. A/B-вызов — ответ только A/B (телефон несопоставим → отказ).
        // C-вызов (телефон) принимает любой честный заезд, а считает его по худшему классу — «зачёт C».
        {
          const dc = duelCls(d);
          if (dc === 'ab' && run.cls === 'c') return rejectRun('class_mismatch', headers);
          if (dc === 'c' && run.cls !== 'c') { run.cls = 'c'; run.asC = true; }
          if (!d.cls) d.cls = run.cls;
        }
        { const g = await guardRun(env, req, run, who.id, headers); if (g) return g; }
        // v107: обе стороны дуэли с одного устройства (два аккаунта) или одним треком — не зачитываем
        {
          const other = [d.creatorRun, d.challengerRun].find((r) => r && r.pilotId && r.pilotId !== who.id);
          if (other && ((run.dev && other.dev && run.dev === other.dev) || (run.th && other.th && run.th === other.th))) return rejectRun('duplicate', headers);
        }
        if (d.type === 'lap' && d.trackId && body?.trackId && String(body.trackId) !== String(d.trackId)) {
          return json({ error: 'track mismatch' }, 400, headers);
        }
        if (d.disc && GHOST_DRAG_DISCS.includes(d.disc)) {
          const b = DRAG_DISCIPLINES[d.disc];
          if (!(run.t >= b.lo && run.t <= b.hi)) return json({ error: 'implausible time for ' + d.disc }, 400, headers);
        }

        const isCreator = !!(who.id && d.createdBy?.id && who.id === d.createdBy.id);
        const isChallenger = !!(who.id && d.challenger?.id && who.id === d.challenger.id);
        if (d.to?.id && !isCreator && who.id !== d.to.id) return json({ error: 'duel is addressed to another pilot', code: 'addressed' }, 403, headers);

        async function indexMine(pid) {
          if (!pid) return;
          const ikey = 'duelidx:' + pid;
          let idx = [];
          try {
            const iraw = await env.PITLANE.get(ikey);
            if (iraw) idx = JSON.parse(iraw);
            if (!Array.isArray(idx)) idx = [];
          } catch { idx = []; }
          idx.unshift(id);
          idx = [...new Set(idx)].slice(0, 40);
          await env.PITLANE.put(ikey, JSON.stringify(idx), { expirationTtl: DUEL_TTL + 86400 });
        }

        // Each side: one locked A/B run. Creator first match by id; else first other pilot = challenger.
        if (isCreator) {
          if (d.creatorRun) return json({ error: 'creator already submitted', duel: publicDuel(d) }, 409, headers);
          d.creatorRun = run;
          d.createdBy = { id: who.id, name: who.name || d.createdBy?.name || 'пилот' };
        } else if (isChallenger) {
          if (d.challengerRun) return json({ error: 'challenger already submitted', duel: publicDuel(d) }, 409, headers);
          d.challengerRun = run;
          d.challenger = { id: who.id, name: who.name };
        } else if (!d.creatorRun && !d.challenger) {
          // Creator attaching first run (same device/session)
          if (isCreator || who.id === d.createdBy?.id) {
            d.creatorRun = run;
            d.createdBy = { id: who.id, name: who.name || d.createdBy?.name || 'пилот' };
          } else {
            // Friend accepts via link before creator attached — become challenger
            d.challenger = { id: who.id, name: who.name };
            d.challengerRun = run;
            await indexMine(who.id);
          }
        } else if (!d.creatorRun && who.id === d.createdBy?.id) {
          d.creatorRun = run;
          d.createdBy = { id: who.id, name: who.name || d.createdBy?.name || 'пилот' };
        } else if (!d.challengerRun && who.id !== d.createdBy?.id) {
          d.challenger = { id: who.id, name: who.name };
          d.challengerRun = run;
          await indexMine(who.id);
        } else if (who.id === d.createdBy?.id && d.creatorRun) {
          return json({ error: 'creator already submitted', duel: publicDuel(d) }, 409, headers);
        } else {
          return json({ error: 'slot unavailable', duel: publicDuel(d) }, 409, headers);
        }

        d = refreshDuelStatus(d);
        await env.PITLANE.put('duel:' + id, JSON.stringify(d), { expirationTtl: duelKvTtl(d) });
        await defer(notifyDuel(env, d, who.id));
        return json(publicDuel(d), 200, headers);
      }


      // —— v121: настройки уведомлений бота ——
      if (path === '/me/notify' && (req.method === 'GET' || req.method === 'PUT')) {
        const deniedN = requireAuth(pilot, headers);
        if (deniedN) return deniedN;
        if (req.method === 'PUT') {
          const limN = await limitOr429(env, headers, [['rl:npref:p:' + pilot.id, 30, 3600]]);
          if (limN) return limN;
          const body = await readJson(req, 2048);
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid body' }, 400, headers);
          await savePrefs(env.PITLANE, pilot.id, body);
        }
        const prefs = await loadPrefs(env.PITLANE, pilot.id, NOTIFY_H);
        const chat = await tgChatOf(env, pilot.id);
        const st = chat ? await chatState(env.PITLANE, chat) : null;
        return json({ ok: true, prefs, types: NOTIFY_TYPES, labels: NOTIFY_LABELS, dailyMax: NOTIFY_DAILY_MAX, linked: !!chat, started: st === '1', botStopped: st === 'stop', bot: telegramConfig(env).username || null }, 200, headers);
      }

      // —— v114: сезонный зачёт экипажей (публичный, read-only) ——
      { const cr = await citySeasonRoute({ req, env, path, url, headers, ip, h: ROOM_H }); if (cr) return cr; } // v280
      { const chr = await chalRoute({ req, env, path, pilot, headers, ip, h: ROOM_H }); if (chr) return chr; } // v280
      { const sr = await stampRoute({ req, env, path, pilot, headers, ip, h: ROOM_H }); if (sr) return sr; } // v282
      { const pnr = await pnumRoute({ req, env, path, pilot, headers, ip, h: ROOM_H, salesOn: passSalesOn }); if (pnr) return pnr; } // v280
      { const fr = await funnelRoute({ req, env, path, headers, ip, h: ROOM_H }); if (fr) return fr; } // v280
      { const sr = await seasonRoute({ req, env, path, url, headers, ip, h: ROOM_H }); if (sr) return sr; }
      // —— v115: музыка в профиле (список + стрим-прокси файлов бота) ——
      { const mr = await musicRoute({ req, env, path, url, headers, ip, pilot, h: MUSIC_H }); if (mr) return mr; }
      // —— v116: PITLANE GPS по Wi-Fi (привязка чипа + live через Durable Object) ——
      { const gr = await gpsRoute({ req, env, path, url, headers, ip, pilot, h: GPS_H }); if (gr) return gr; }
      // —— v137: магазин (заявки, без онлайн-оплаты) ——
      // —— v141: предложить / откалибровать трассу (модерация через бота) ——
      { const tsr = await trackSuggestRoute({ req, env, path, headers, ip, pilot, h: SHOP_H }); if (tsr) return tsr; }
      { const ppr = await passRoute({ req, env, path, pilot, headers, h: ROOM_H }); if (ppr) return ppr; } // v192
      { const shr = await shopRoute({ req, env, path, headers, ip, pilot, h: SHOP_H }); if (shr) return shr; }

      // —— v97: «Это моя машина» + комнаты экипажей (+ Stars season) ——
      {
        const tr = await teamsRoute({ req, env, path, url, pilot, headers, ip, h: ROOM_H });
        if (tr) return tr;
        const rr = await roomsRoute({ req, env, path, url, pilot, headers, ip, h: ROOM_H, onRoomLap: async (room, lap, laps) => { await teamsOnLap(env, room, lap, laps, ROOM_H); await defer(notifyRoomBest(env, room, lap, laps)); } });
        if (rr) return rr;
      }

      // —— Crews / Экипажи ——
      if (req.method === 'POST' && path === '/crew') {
        const body = await readJson(req);
        const name = cleanLabel(body?.name, 48);
        const trackId = String(body?.trackId || '').trim().slice(0, 64);
        if (!name || containsPhone(name)) return json({ error: 'name required' }, 400, headers);
        if (!slugOk(trackId)) return json({ error: 'trackId required' }, 400, headers);
        const who = pilotLabel(pilot, {
          pilotId: body?.pilotId,
          name: body?.nick || body?.createdBy,
          createdBy: body?.createdBy,
        });
        if (!who.id) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        const lim = await limitOr429(env, headers, [['rl:crew:ip:' + ip, 10, 3600], ['rl:crew:p:' + who.id, 10, 86400]]);
        if (lim) return lim;
        const id = crewId();
        let code = inviteCode();
        // rare collision retry
        for (let i = 0; i < 4; i++) {
          const exists = await env.PITLANE.get('crewinv:' + code);
          if (!exists) break;
          code = inviteCode();
        }
        const now = Date.now();
        const crew = {
          id,
          name,
          trackId,
          inviteCode: code,
          createdAt: now,
          createdBy: { id: who.id, name: who.name },
          members: [{ pilotId: who.id, nick: who.name, joinedAt: now }],
          memberBests: {},
        };
        await env.PITLANE.put('crew:' + id, JSON.stringify(crew));
        await env.PITLANE.put('crewinv:' + code, id);
        await indexCrewMine(env.PITLANE, who.id, id);
        return json({ ...publicCrew(crew, who.id), inviteCode: code }, 200, headers);
      }

      if (req.method === 'GET' && path === '/crews') {
        const mine = String(url.searchParams.get('mine') || '').trim().slice(0, 64);
        if (!mine) return json({ error: 'mine= required' }, 400, headers);
        // v80: only your own list (was: anyone could list any pilot's crews + invite codes)
        if (mine !== viewerId(pilot)) return json([], 200, headers);
        let ids = [];
        try {
          const raw = await env.PITLANE.get('crewidx:' + mine);
          if (raw) ids = JSON.parse(raw);
          if (!Array.isArray(ids)) ids = [];
        } catch { ids = []; }
        const out = [];
        for (const id of ids.slice(0, 40)) {
          const raw = await env.PITLANE.get('crew:' + id);
          if (!raw) continue;
          try {
            out.push(publicCrew(JSON.parse(raw), mine));
          } catch (_) {}
        }
        return json(out, 200, headers);
      }

      // join by invite code
      if (req.method === 'POST' && path === '/crew/join') {
        const body = await readJson(req);
        const code = String(body?.code || body?.inviteCode || '').trim().toUpperCase().slice(0, 12);
        if (!/^[A-Z0-9]{4,12}$/.test(code)) return json({ error: 'code required' }, 400, headers);
        // invite-code guessing guard
        const lim = await limitOr429(env, headers, [['rl:cjoin:ip:' + ip, 20, 3600]]);
        if (lim) return lim;
        const cid = await env.PITLANE.get('crewinv:' + code);
        if (!cid) return json({ error: 'invalid invite' }, 404, headers);
        // fall through by rewriting to /crew/:id/join via internal hop — handled below by cloning logic
        const raw = await env.PITLANE.get('crew:' + cid);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        let crew;
        try { crew = JSON.parse(raw); } catch { return json({ error: 'corrupt' }, 500, headers); }
        const who = pilotLabel(pilot, body);
        const nick = who.name; // v312
        const pilotId = who.id;
        if (!pilotId) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        crew.members = Array.isArray(crew.members) ? crew.members : [];
        const existing = crew.members.find((m) => m.pilotId === pilotId);
        if (existing) {
          existing.nick = nick;
          await env.PITLANE.put('crew:' + crew.id, JSON.stringify(crew));
          await indexCrewMine(env.PITLANE, pilotId, crew.id);
          return json(publicCrew(crew, pilotId), 200, headers);
        }
        if (crew.members.length >= CREW_MAX) return json({ error: 'crew full', max: CREW_MAX }, 409, headers);
        crew.members.push({ pilotId, nick, joinedAt: Date.now() });
        await env.PITLANE.put('crew:' + crew.id, JSON.stringify(crew));
        await indexCrewMine(env.PITLANE, pilotId, crew.id);
        return json(publicCrew(crew, pilotId), 200, headers);
      }

      m = path.match(/^\/crew\/([^/]+)$/);
      if (m) {
        const id = safeDecode(m[1]).slice(0, 64);
        if (req.method === 'GET') {
          const raw = await env.PITLANE.get('crew:' + id);
          if (!raw) return json({ error: 'not found' }, 404, headers);
          try {
            return json(publicCrew(JSON.parse(raw), viewerId(pilot)), 200, headers);
          } catch {
            return json({ error: 'corrupt' }, 500, headers);
          }
        }
      }

      m = path.match(/^\/crew\/([^/]+)\/join$/);
      if (req.method === 'POST' && m) {
        const id = safeDecode(m[1]).slice(0, 64);
        const body = await readJson(req);
        const lim = await limitOr429(env, headers, [['rl:cjoin:ip:' + ip, 20, 3600]]);
        if (lim) return lim;
        const raw = await env.PITLANE.get('crew:' + id);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        let crew;
        try { crew = JSON.parse(raw); } catch { return json({ error: 'corrupt' }, 500, headers); }
        const who = pilotLabel(pilot, body);
        const nick = who.name; // v312
        const pilotId = who.id;
        if (!pilotId) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        crew.members = Array.isArray(crew.members) ? crew.members : [];
        const existing = crew.members.find((x) => x.pilotId === pilotId);
        if (existing) {
          existing.nick = nick;
          await env.PITLANE.put('crew:' + id, JSON.stringify(crew));
          await indexCrewMine(env.PITLANE, pilotId, id);
          return json(publicCrew(crew, pilotId), 200, headers);
        }
        if (crew.members.length >= CREW_MAX) return json({ error: 'crew full', max: CREW_MAX }, 409, headers);
        crew.members.push({ pilotId, nick, joinedAt: Date.now() });
        await env.PITLANE.put('crew:' + id, JSON.stringify(crew));
        await indexCrewMine(env.PITLANE, pilotId, id);
        return json(publicCrew(crew, pilotId), 200, headers);
      }

      m = path.match(/^\/crew\/([^/]+)\/board$/);
      if (req.method === 'GET' && m) {
        const id = safeDecode(m[1]).slice(0, 64);
        const raw = await env.PITLANE.get('crew:' + id);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        let crew;
        try { crew = JSON.parse(raw); } catch { return json({ error: 'corrupt' }, 500, headers); }
        const board = await buildCrewBoard(env.PITLANE, crew);
        return json(board, 200, headers);
      }

      m = path.match(/^\/crew\/([^/]+)\/best$/);
      if (req.method === 'POST' && m) {
        const id = safeDecode(m[1]).slice(0, 64);
        const body = await readJson(req, BODY_LIMITS.run);
        const lim = await limitOr429(env, headers, [['rl:cbest:ip:' + ip, 60, 3600]]);
        if (lim) return lim;
        const raw = await env.PITLANE.get('crew:' + id);
        if (!raw) return json({ error: 'not found' }, 404, headers);
        let crew;
        try { crew = JSON.parse(raw); } catch { return json({ error: 'corrupt' }, 500, headers); }
        const who = pilotLabel(pilot, body);
        const pilotId = who.id;
        if (!pilotId) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        const member = (crew.members || []).find((x) => x.pilotId === pilotId);
        if (!member) return json({ error: 'not a member' }, 403, headers);
        const trackId = String(body?.trackId || crew.trackId || '').trim();
        if (trackId !== crew.trackId) {
          return json({ error: 'track mismatch', trackId: crew.trackId }, 400, headers);
        }
        const res = sanitizeLap(body, { id: pilotId, name: member.nick || who.name }, crew.trackId);
        if (res.code) return rejectRun(res.code, headers);
        const row = res.row;
        if (row.cls === 'c') return rejectRun('crew_ab_only', headers); // v118: борд экипажа и сезон — только A/B
        { const g = await guardRun(env, req, row, pilotId, headers); if (g) return g; }
        const ms = parseLapMs(row.t);
        if (ms == null) return json({ error: 'bad time' }, 400, headers);
        const mk = monthKey();
        crew.memberBests = crew.memberBests || {};
        const prev = crew.memberBests[pilotId];
        if (!prev || prev.monthKey !== mk || (parseLapMs(prev.time) ?? Infinity) > ms) {
          crew.memberBests[pilotId] = {
            time: row.t,
            gpsQ: row.gpsQ,
            at: Date.now(),
            car: row.car || '',
            monthKey: mk,
          };
          member.nick = who.name; // v312
          await env.PITLANE.put('crew:' + id, JSON.stringify(crew));
        }
        const board = await buildCrewBoard(env.PITLANE, crew);
        return json({ ok: true, best: crew.memberBests[pilotId] || null, board }, 200, headers);
      }



      // —— Session of the day (track-day soft) ——
      if (req.method === 'GET' && path === '/session/today') {
        let manual = null;
        const mraw = await env.PITLANE.get('session:day');
        if (mraw) {
          try { manual = JSON.parse(mraw); } catch { manual = null; }
        }
        const picked = pickSessionOfDay(manual);
        const rows = (await readList(env.PITLANE, `lap:${picked.trackId}`))
          .filter(isAbLapRow)
          .filter((r) => r && r.at && moscowDateKey(Number(r.at)) === picked.date);
        rows.sort((a, b) => (parseLapMs(a.t) ?? 1e15) - (parseLapMs(b.t) ?? 1e15));
        const tops = rows.slice(0, 25).map((r) => ({
          name: safeName(r.name),
          car: r.car,
          t: r.t,
          gpsQ: r.gpsQ,
          weather: r.weather || null,
          at: r.at || null,
        }));
        let attendees = [];
        const akey = `session:att:${picked.date}:${picked.trackId}`;
        const araw = await env.PITLANE.get(akey);
        if (araw) {
          try {
            const arr = JSON.parse(araw);
            if (Array.isArray(arr)) attendees = arr;
          } catch (_) {}
        }
        return json(
          {
            trackId: picked.trackId,
            title: picked.title,
            date: picked.date,
            source: picked.source,
            tops,
            attendees: attendees.slice(0, 40).map((a) => ({
              nick: safeName(a.nick),
              at: a.at || null,
            })),
          },
          200,
          headers
        );
      }

      if (req.method === 'POST' && path === '/session/today/checkin') {
        const body = await readJson(req);
        const lim = await limitOr429(env, headers, [['rl:chk:ip:' + ip, 10, 3600]]);
        if (lim) return lim;
        let manual = null;
        const mraw = await env.PITLANE.get('session:day');
        if (mraw) {
          try { manual = JSON.parse(mraw); } catch { manual = null; }
        }
        const picked = pickSessionOfDay(manual);
        const who = pilotLabel(pilot, body);
        const nick = who.name; // v312
        const pilotId = who.id;
        if (!pilotId) return json({ error: 'auth required', code: 'no_account' }, 401, headers);
        const akey = `session:att:${picked.date}:${picked.trackId}`;
        let attendees = [];
        const araw = await env.PITLANE.get(akey);
        if (araw) {
          try {
            const arr = JSON.parse(araw);
            if (Array.isArray(arr)) attendees = arr;
          } catch (_) {}
        }
        const now = Date.now();
        const existing = pilotId
          ? attendees.find((a) => a && a.pilotId === pilotId)
          : attendees.find((a) => a && a.nick === nick);
        if (existing) {
          existing.nick = nick;
          existing.at = now;
        } else {
          attendees.push({ nick, pilotId: pilotId || null, at: now });
        }
        attendees = attendees
          .slice()
          .sort((a, b) => (b.at || 0) - (a.at || 0))
          .slice(0, 60);
        // expire ~36h after midnight Moscow roughly via TTL 2d
        await env.PITLANE.put(akey, JSON.stringify(attendees), { expirationTtl: 172800 });
        return json(
          {
            ok: true,
            trackId: picked.trackId,
            date: picked.date,
            attendees: attendees.slice(0, 40).map((a) => ({
              nick: safeName(a.nick),
              at: a.at || null,
            })),
          },
          200,
          headers
        );
      }


      return json({ error: 'not found' }, 404, headers);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status, headers);
      // never leak internals / stack traces to clients; details go to Workers logs only
      console.error('pitlane-api error', req.method, path, err && err.stack ? err.stack : err);
      return json({ error: 'internal error' }, 500, headers);
    }
  },
};

export { GpsLive, PulseHub };
export { tgRoute, tgWebhookPath, BOT_COMMANDS, BOT_DESCRIPTION, BOT_SHORT_DESCRIPTION, ROOM_SEASON_DAYS, ROOM_SEASON_STARS };
