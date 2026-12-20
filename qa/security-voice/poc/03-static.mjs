// Frontend hosting (FRONTEND_DIR) + /admin + /play static surfaces. Raw paths (no URL normalisation).
import { check, raw, summary } from './_lib.mjs';

const leak = (label, cond, ev) => check(label, cond, ev);

let r = await raw('GET', '/');
leak('GET / serves SPA index', r.status === 200 && r.text.includes('SPA-INDEX'), `status=${r.status}`);
leak('index has CSP', /default-src 'self'/.test(r.headers['content-security-policy'] || ''), (r.headers['content-security-policy'] || '').slice(0, 200));
leak('index Cache-Control no-cache', (r.headers['cache-control'] || '').includes('no-cache'), r.headers['cache-control']);
leak('index Permissions-Policy present', /microphone=\(self\)/.test(r.headers['permissions-policy'] || ''), r.headers['permissions-policy']);
leak('nosniff/frame headers on SPA', r.headers['x-content-type-options'] === 'nosniff' && /DENY/.test(r.headers['x-frame-options'] || ''), JSON.stringify(r.headers['x-frame-options']));

r = await raw('GET', '/assets/app.js');
leak('hashed asset served, immutable cache', r.status === 200 && /immutable/.test(r.headers['cache-control'] || ''), `status=${r.status} cc=${r.headers['cache-control']}`);

r = await raw('GET', '/assets/app.js.map');
leak('[VULN?] .map sourcemap served if present in dist', r.status !== 200, `status=${r.status} body=${r.text.slice(0, 80)} (200 = source map exposure)`);

r = await raw('GET', '/.env');
leak('dotfile /.env not served', r.status === 404 && !r.text.includes('FAKE_ENV_SECRET'), `status=${r.status}`);
r = await raw('GET', '/%2eenv');
leak('encoded dotfile /%2eenv not served', !r.text.includes('FAKE_ENV_SECRET'), `status=${r.status}`);
r = await raw('GET', '/.git/config');
leak('/.git/config not served', r.status === 404, `status=${r.status}`);
r = await raw('GET', '/escape.txt');
leak('symlink escaping FRONTEND_DIR blocked', r.status === 404 && !r.text.includes('SECRET_OUTSIDE'), `status=${r.status} body=${r.text.slice(0, 60)}`);

for (const p of ['/../outside/secret.txt', '/%2e%2e/outside/secret.txt', '/%252e%252e/outside/secret.txt',
                 '/assets/../../outside/secret.txt', '/assets/%2e%2e%2f%2e%2e%2foutside%2fsecret.txt',
                 '/%5c..%5coutside%5csecret.txt', '/assets/app.js%00.png', '/..%2foutside%2fsecret.txt']) {
  r = await raw('GET', p);
  leak(`traversal blocked: ${p}`, !r.text.includes('SECRET_OUTSIDE') && r.status !== 200, `status=${r.status}`);
}

r = await raw('GET', '/some/client/route');
leak('extensionless unknown route -> SPA fallback 200', r.status === 200 && r.text.includes('SPA-INDEX'), `status=${r.status}`);
r = await raw('GET', '/missing-asset.js');
leak('missing asset with extension -> 404 (not SPA)', r.status === 404, `status=${r.status}`);
r = await raw('POST', '/');
leak('POST / -> 405', r.status === 405, `status=${r.status} allow=${r.headers.allow}`);
r = await raw('OPTIONS', '/');
leak('OPTIONS / -> 405 (frontend)', r.status === 405, `status=${r.status}`);
r = await raw('HEAD', '/');
leak('HEAD / 200 no body', r.status === 200 && r.text === '', `status=${r.status} len=${r.headers['content-length']}`);
r = await raw('GET', '/admin/');
leak('/admin/ serves admin UI index', r.status === 200 && /html/i.test(r.headers['content-type'] || ''), `status=${r.status} ct=${r.headers['content-type']}`);
r = await raw('GET', '/admin/../server/auth.js');
leak('admin traversal to server code blocked', !r.text.includes('timingSafeEqual'), `status=${r.status}`);
r = await raw('GET', '/admin/%2e%2e%2fserver%2fauth.js');
leak('admin encoded traversal blocked', !r.text.includes('timingSafeEqual'), `status=${r.status}`);
r = await raw('GET', '/play/');
leak('/play/ serves and carries CSP', r.status === 200 && /Content-Security-Policy/i.test(JSON.stringify(r.headers)), `status=${r.status} csp=${(r.headers['content-security-policy'] || '').slice(0, 120)}`);
r = await raw('GET', '//etc/passwd');
leak('//etc/passwd not served as file', !r.text.includes('root:'), `status=${r.status} body=${r.text.slice(0, 40)}`);
summary('static');
