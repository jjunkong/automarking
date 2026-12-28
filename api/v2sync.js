// /api/v2sync.js
// KKJ 채점 v2 전용 동기화 엔드포인트
// 기존 /api/sync.js 는 건드리지 않습니다 (별도 키 네임스페이스 kkjv2:)

const KV_URL =
  process.env.KV_REST_API_URL ||
  process.env.UPSTASH_REDIS_REST_URL ||
  '';

const KV_TOKEN =
  process.env.KV_REST_API_TOKEN ||
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  '';

// Upstash REST: POST 본문에 ["GET","key"] 같은 명령 배열
async function kv(cmd) {
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(cmd),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`KV ${r.status}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch (_) { return { result: null }; }
}

// ── 병합 ──────────────────────────────────────────────
// ⚠ grading-v2.html의 itemTime·mergeList와 같은 규칙이어야 한다 — 고치면 양쪽을 같이 고칠 것.
// 어긋나면 기기마다 다른 결과를 보게 된다.
const KINDS = ['classes', 'students', 'books', 'answerKeys', 'history'];
const HISTORY_MAX = 1200;
// Vercel 함수의 요청·응답 한도는 4.5MB. 합친 값이 이를 넘으면 어느 기기도 pull을 못 하게 된다.
const MAX_BYTES = 4 * 1024 * 1024;

const arr = (v) => (Array.isArray(v) ? v : []);

function itemTime(x) {
  const v = x && (x.updatedAt || x.createdAt || x.savedAt);
  return Number(v) || Date.parse(v) || 0;   // savedAt은 ISO 문자열
}

// 같은 id는 더 최근 것으로 (같으면 올린 쪽), 삭제 목록에 있으면 제외
function mergeList(incoming, stored, deletedIds) {
  const gone = new Set(deletedIds);
  const map = new Map();
  arr(stored).forEach((it) => { if (it && it.id) map.set(it.id, it); });
  arr(incoming).forEach((it) => {
    if (!it || !it.id) return;
    const prev = map.get(it.id);
    if (!prev || itemTime(it) >= itemTime(prev)) map.set(it.id, it);
  });
  return Array.from(map.values()).filter((it) => !gone.has(it.id));
}

const savedTime = (h) => Date.parse(h && h.savedAt) || 0;

function mergeData(stored, data) {
  const old = stored && typeof stored === 'object' ? stored : {};
  const out = { ...old, ...data, deleted: {} };
  // 삭제 목록부터 합집합 → 그 다음 항목에 적용 (지운 게 되살아나지 않게)
  for (const k of KINDS) {
    out.deleted[k] = Array.from(new Set([...arr(old.deleted?.[k]), ...arr(data.deleted?.[k])]));
    out[k] = mergeList(data[k], old[k], out.deleted[k]);
  }
  out.history = out.history.sort((a, b) => savedTime(b) - savedTime(a)).slice(0, HISTORY_MAX);
  out.updatedAt = Date.now();
  return out;
}

// 직렬화. 한도를 넘으면 오래된 채점 기록부터 서버 사본에서만 뺀다 (기기에는 그대로 남는다)
function serialize(merged) {
  let payload = JSON.stringify(merged);
  let bytes = Buffer.byteLength(payload);
  let dropped = 0;
  while (bytes > MAX_BYTES && merged.history.length) {
    const n = Math.ceil(merged.history.length * 0.1);
    merged.history.length -= n;
    dropped += n;
    payload = JSON.stringify(merged);
    bytes = Buffer.byteLength(payload);
  }
  return { payload, bytes, dropped };
}

// 읽고 합치는 사이 다른 기기가 먼저 썼으면(rev가 바뀌었으면) 쓰지 않는다.
// 이 검사가 없으면 동시에 올린 두 기기 중 하나의 기록이 사라진다.
const CAS_SCRIPT = `
if (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[3])
redis.call('SET', KEYS[2], ARGV[2])
return 1`;
const CAS_TRIES = 12;

async function mergePush(key, data) {
  const revKey = `${key}:rev`;
  for (let i = 0; i < CAS_TRIES; i++) {
    const got = (await kv(['MGET', key, revKey])).result;
    // 못 읽은 것을 "비어 있음"으로 보면 전체를 덮어쓰게 된다 → 멈춘다
    if (!Array.isArray(got)) throw new Error('기존 데이터를 읽지 못해 저장하지 않았습니다');
    let stored = null;
    if (got[0]) {
      try { stored = JSON.parse(got[0]); }
      catch (_) { throw new Error('서버의 기존 데이터가 손상돼 덮어쓰지 않았습니다'); }
    }
    const merged = mergeData(stored, data);
    const { payload, bytes, dropped } = serialize(merged);
    if (bytes > MAX_BYTES) return { tooBig: bytes };
    const rev = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ok = (await kv(['EVAL', CAS_SCRIPT, '2', key, revKey, got[1] || '', rev, payload])).result;
    if (Number(ok) === 1) return { merged, bytes, dropped };
    await new Promise((r) => setTimeout(r, 30 + Math.random() * 120 * (i + 1)));
  }
  throw new Error('다른 기기들이 동시에 올리고 있어 저장하지 못했습니다. 잠시 후 다시 시도해주세요');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'POST only' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  } catch (_) {
    return res.status(400).json({ ok: false, error: 'bad json' });
  }

  const { action, code, data } = body;

  // 진단: 환경변수가 없을 때 쓰는 기능이라 환경변수·학원코드 검사보다 먼저 처리
  if (action === 'diag') {
    return res.status(200).json({ ok: true, diag: await diagnose() });
  }

  if (!KV_URL || !KV_TOKEN) {
    return res.status(500).json({
      ok: false,
      error: 'KV 환경변수가 없습니다. Vercel → Settings → Environment Variables 에서 KV_REST_API_URL / KV_REST_API_TOKEN 을 확인하세요.',
    });
  }

  if (!code || !/^[A-Za-z0-9_-]{3,40}$/.test(code)) {
    return res.status(400).json({ ok: false, error: '학원 코드가 올바르지 않습니다' });
  }

  const key = `kkjv2:${code}`;

  try {
    if (action === 'pull') {
      const r = await kv(['GET', key]);
      const raw = r && r.result;
      let parsed = null;
      if (raw) {
        try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
      }
      return res.status(200).json({ ok: true, data: parsed });
    }

    if (action === 'push') {
      if (!data || typeof data !== 'object') {
        return res.status(400).json({ ok: false, error: 'no data' });
      }
      const r = await mergePush(key, data);
      if (r.tooBig) {
        return res.status(413).json({
          ok: false,
          error: `데이터가 너무 큽니다 (${Math.round(r.tooBig / 1024)}KB). 쓰지 않는 정답표를 정리해 주세요.`,
        });
      }
      const counts = {};
      for (const k of KINDS) counts[k] = r.merged[k].length;
      return res.status(200).json({
        ok: true,
        updatedAt: r.merged.updatedAt,
        bytes: r.bytes,
        counts,               // 합친 뒤 서버에 있는 항목 수
        dropped: r.dropped,   // 용량 때문에 서버 사본에서 뺀 오래된 기록 수
      });
    }

    return res.status(400).json({ ok: false, error: 'unknown action' });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}

// ── 진단 ──────────────────────────────────────────────
// URL은 앞 30자만 공개. 단, redis://default:비밀번호@host 형식은
// 앞 30자 안에 비밀번호가 들어가므로 user:pass 부분을 *** 로 가린 뒤 자른다.
function maskUrl(v) {
  let s = String(v);
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      s = `${u.protocol}//***@${u.host}${u.pathname === '/' ? '' : u.pathname}`;
    }
  } catch (_) {
    const at = s.lastIndexOf('@');
    if (at !== -1) s = '***' + s.slice(at);
  }
  return s.slice(0, 30);
}

async function diagnose() {
  const urls = {};
  for (const name of ['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL', 'KV_URL', 'REDIS_URL']) {
    const v = process.env[name];
    urls[name] = v ? { set: true, head: maskUrl(v) } : { set: false };
  }

  // 토큰은 값 노출 금지 — 존재 여부와 길이만
  const tokens = {};
  for (const name of ['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']) {
    const v = process.env[name];
    tokens[name] = { set: !!v, length: v ? v.length : 0 };
  }

  let ping;
  if (!KV_URL || !KV_TOKEN) {
    ping = { ok: false, error: 'REST URL 또는 TOKEN 없음 — PING 생략' };
  } else {
    try {
      const r = await kv(['PING']);
      ping = { ok: true, result: r && r.result };
      // push가 쓰는 EVAL을 이 DB가 지원하는지 (아무것도 쓰지 않는다)
      const e = await kv(['EVAL', 'return 1', '0']);
      ping.eval = Number(e && e.result) === 1;
    } catch (e) {
      // kv()의 에러 메시지에는 응답 본문만 들어가고 토큰은 들어가지 않는다
      ping = { ok: false, error: String((e && e.message) || e) };
    }
  }

  return { urls, tokens, ping };
}
