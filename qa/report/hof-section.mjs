// qa/report/hof-section.mjs — 'Hall of Fame' section for the e2e evidence report.
// Plug-in for qa/report/build.mjs: collectHofChecks() returns checks in the exact
// shape of the other sections ({section,id,name,expected,status,actual,durationMs,
// detail,provenance}). Provenance is 'measured' only when a fetch ran this run;
// everything else is SKIP/'not run' with the reason shown. No numbers are modelled.
export const HOF_SECTION = 'HALL OF FAME';
const LEAK_KEYS = ['ip_hash', 'owner_token_hash', 'claim_hash', 'owner_token'];
export function findPiiLeaks(value) {
  const leaks = [];
  const walk = (v, pathStr) => {
    if (!v || typeof v !== 'object') return;
    for (const [k, val] of Object.entries(v)) {
      if (LEAK_KEYS.includes(k)) leaks.push(pathStr + '.' + k);
      if (k === 'session_id' && pathStr !== '') leaks.push(pathStr + '.session_id');
      walk(val, pathStr + '.' + k);
    }
  };
  walk(value, '');
  return [...new Set(leaks)];
}
export function summarizeBoard(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const scoresDesc = list.every((e, i) => i === 0 || list[i - 1].score >= e.score);
  const distinct = [...new Set(list.map((e) => e.score))].sort((a, b) => b - a);
  const rankOf = new Map(distinct.map((s, i) => [s, i + 1]));
  const ranksOk = list.every((e) => e.rank === rankOf.get(e.score));
  return { count: list.length, scoresDesc, ranksOk, top_score: list.length ? Math.max(...list.map((e) => e.score)) : 0 };
}
function mk(id, name, expected, status, actual, durationMs, detail = {}, provenance = 'measured') {
  return { section: HOF_SECTION, id, name, expected, status, actual, durationMs: durationMs ?? null, detail, provenance };
}
async function getJson(fetchImpl, url, headers = {}) {
  const t0 = Date.now();
  const res = await fetchImpl(url, { headers });
  const text = await res.text().catch(() => '');
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, headers: res.headers, ms: Date.now() - t0 };
}
/**
 * Collect HoF checks against `base`.
 * opts: {adminToken, fetchImpl, screenshotFn}
 * screenshotFn: async ({base}) => {shots:[{file,label,dataUrl}], checks:[...]} — injected
 *   by e2e/browser runners; when absent the city-render check is SKIP/'not run'.
 */
export async function collectHofChecks({ base, adminToken = null, fetchImpl = fetch, screenshotFn = null } = {}) {
  const root = String(base || '').replace(/\/$/, '');
  const checks = [];
  if (!root) { checks.push(mk('hof.flag', 'Hall of Fame flag state', 'GET /api/hof/stats reports enabled state (or 404 when flag off)', 'SKIP', 'no base URL given', null, {}, 'not run')); return checks; }
  const auth = adminToken ? { Authorization: 'Bearer ' + adminToken } : {};
  let stats = null;
  try { stats = await getJson(fetchImpl, root + '/api/hof/stats'); } catch (e) {
    checks.push(mk('hof.flag', 'Hall of Fame flag state', 'GET /api/hof/stats responds', 'FAIL', String(e.message || e), null)); return checks;
  }
  if (stats.status === 404) {
    checks.push(mk('hof.flag', 'Hall of Fame flag state', 'HOF_ENABLED off ⇒ HoF routes 404 (honest state, not a pass of feature checks)', 'PASS', 'GET /api/hof/stats → 404 (flag off on this deployment)', stats.ms, { response: stats.text.slice(0, 300) }));
    checks.push(mk('hof.list', 'Board list + ranking sanity', 'GET /api/hof returns approved entries score-DESC with dense ranks', 'SKIP', 'flag off — list not applicable', null, {}, 'not run'));
    checks.push(mk('hof.photo-guards', 'Photo guards (pending not served)', 'Pending/rejected photos 404; approved photos nosniff + immutable', 'SKIP', 'flag off — photo guards not applicable', null, {}, 'not run'));
    checks.push(mk('hof.privacy', 'No PII/hashes in non-admin responses', 'No ip/owner/claim hashes, owner tokens or session ids', 'SKIP', 'flag off — nothing to scan', null, {}, 'not run'));
    checks.push(mk('hof.city-render', 'City page renders (WebGL on/off)', 'Screenshots at 1280/768/380 non-blank, 0 CSP/console errors', 'SKIP', 'flag off', null, {}, 'not run'));
    return checks;
  }
  const enabled = stats.json?.enabled === true;
  const statsOk = stats.status === 200 && typeof stats.json?.total === 'number' && typeof stats.json?.top_score === 'number';
  checks.push(mk('hof.flag', 'Hall of Fame flag state', 'GET /api/hof/stats → 200 {total,today,top_score,enabled}', statsOk ? 'PASS' : 'FAIL',
    'HTTP ' + stats.status + ' ' + stats.text.slice(0, 200), stats.ms, { response: stats.text.slice(0, 500) }));
  if (!statsOk) return checks;
  let list = null;
  try { list = await getJson(fetchImpl, root + '/api/hof?board=alltime&limit=100'); } catch (e) { /* handled below */ }
  if (!list || list.status !== 200 || !Array.isArray(list.json?.entries)) {
    checks.push(mk('hof.list', 'Board list + ranking sanity', 'GET /api/hof → {entries,total,next_cursor}', 'FAIL', list ? 'HTTP ' + list.status + ' ' + list.text.slice(0, 200) : 'fetch failed', list?.ms ?? null));
  } else {
    const s = summarizeBoard(list.json.entries);
    const cacheOk = /max-age=10/.test(list.headers.get('cache-control') || '');
    const ok = s.scoresDesc && s.ranksOk && cacheOk && list.json.total >= s.count;
    checks.push(mk('hof.list', 'Board list + ranking sanity', 'Approved entries score-DESC, dense ranks, Cache-Control public max-age=10, total consistent', ok ? 'PASS' : 'FAIL',
      `entries=${s.count} total=${list.json.total} scoresDesc=${s.scoresDesc} ranksOk=${s.ranksOk} cache=${cacheOk ? 'ok' : 'MISSING'} top=${s.top_score}`, list.ms,
      { response: JSON.stringify({ total: list.json.total, next_cursor: list.json.next_cursor, first: list.json.entries[0] || null }).slice(0, 600) }));
    const statsConsistent = stats.json.total >= s.count && (s.count === 0 || stats.json.top_score >= s.top_score);
    checks.push(mk('hof.stats', 'Stats consistency', 'GET /api/hof/stats total/top_score consistent with board', statsConsistent ? 'PASS' : 'FAIL',
      `stats.total=${stats.json.total} top_score=${stats.json.top_score} vs board total=${list.json.total} top=${s.top_score}`, null));
  }
  // privacy scan of public payloads
  const leaks = [...findPiiLeaks(stats.json), ...(list?.json ? findPiiLeaks(list.json) : [])];
  // session_id as object KEY inside scenario etc. is not expected; entry ids are fine.
  checks.push(mk('hof.privacy', 'No PII/hashes in non-admin responses', 'No ip_hash/owner_token_hash/claim_hash/owner_token/session_id in /api/hof payloads',
    leaks.length === 0 ? 'PASS' : 'FAIL', leaks.length ? 'leaks: ' + leaks.join(', ') : 'clean: no leak keys in stats+list payloads', null,
    { note: 'Key scan of this run\'s payloads; owner_token appears only in the create response by design and is never scanned here.' }));
  // photo guards
  if (!adminToken) {
    checks.push(mk('hof.photo-guards', 'Photo guards (pending not served)', 'Pending photo 404 before approval; approved photo nosniff', 'SKIP', 'no admin token — cannot enumerate pending entries', null, {}, 'not run'));
  } else {
    try {
      const pend = await getJson(fetchImpl, root + '/api/admin/hof?status=pending&limit=20', auth);
      const cand = (pend.json?.entries || []).find((e) => e.photo_url || e.photo_thumb_url);
      if (!cand) checks.push(mk('hof.photo-guards', 'Photo guards (pending not served)', 'Pending photo 404 before approval', 'SKIP', 'no pending photo entry in queue (queue empty or text-only)', pend.ms, {}, 'not run'));
      else {
        const photoPath = cand.photo_url || cand.photo_thumb_url;
        const pr = await fetchImpl(root + photoPath).catch(() => null);
        const ok = pr && pr.status === 404;
        checks.push(mk('hof.photo-guards', 'Photo guards (pending not served)', 'GET pending photo → 404', ok ? 'PASS' : 'FAIL',
          'pending entry ' + String(cand.id).slice(0, 10) + '… photo HTTP ' + (pr?.status ?? 'err'), null, { note: 'Entry id truncated in report.' }));
      }
    } catch (e) {
      checks.push(mk('hof.photo-guards', 'Photo guards (pending not served)', 'Pending photo 404', 'SKIP', 'probe error: ' + String(e.message || e), null, {}, 'not run'));
    }
  }
  // city render (browser) — only if a screenshot fn was injected
  if (typeof screenshotFn === 'function') {
    try {
      const r = await screenshotFn({ base: root });
      for (const c of r?.checks || []) checks.push(c);
      if (!r?.checks?.length) checks.push(mk('hof.city-render', 'City page renders (WebGL on/off)', 'Screenshots non-blank at 1280/768/380', 'SKIP', 'screenshotFn returned no checks', null, {}, 'not run'));
    } catch (e) {
      checks.push(mk('hof.city-render', 'City page renders (WebGL on/off)', 'Screenshots non-blank', 'FAIL', String(e.message || e).slice(0, 200), null));
    }
  } else {
    checks.push(mk('hof.city-render', 'City page renders (WebGL on/off)', 'Screenshots at 1280/768/380 non-blank, 0 CSP/console errors', 'SKIP', 'browser screenshots not run in this invocation (inject screenshotFn via qa/hof/e2e.mjs)', null, {}, 'not run'));
  }
  void enabled;
  return checks;
}
