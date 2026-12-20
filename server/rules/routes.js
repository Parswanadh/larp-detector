// /api/* routing: auth gate, then dispatch to the rules service.
import { isAuthorized } from '../auth.js';
import { ApiError, discardBody, notFound, readJsonObject, sendJson, unauthorized, validationFailed } from './http.js';
import { createRulesService } from './service.js';
import { validateCreate, validateUpdate } from './validate.js';

function decodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw notFound();
  }
}

export function createApiHandler({ db, adminToken }) {
  const svc = createRulesService(db);
  svc.seedIfEmpty();

  async function handle(req, res, pathname) {
    const method = req.method;
    const parts = pathname.split('/').filter(Boolean).slice(1).map(decodeSegment); // drop "api"

    // Public
    if (method === 'GET' && parts.length === 1 && parts[0] === 'health') {
      return sendJson(res, 200, { ok: true, rubric_version: svc.latestVersion() });
    }

    if (!isAuthorized(req, adminToken)) {
      await discardBody(req);
      throw unauthorized();
    }

    const [a, b, c] = parts;

    if (a === 'rules') {
      if (parts.length === 1) {
        if (method === 'GET') {
          return sendJson(res, 200, { version: svc.latestVersion(), rules: svc.listRules() });
        }
        if (method === 'POST') {
          const body = await readJsonObject(req);
          const { errors, value } = validateCreate(body);
          if (errors.length) throw validationFailed(errors);
          return sendJson(res, 201, svc.createRule(value));
        }
      } else if (parts.length === 2) {
        if (method === 'PUT') {
          const body = await readJsonObject(req);
          svc.getRule(b); // 404 before validation errors
          const { errors, value } = validateUpdate(body);
          if (errors.length) throw validationFailed(errors);
          return sendJson(res, 200, svc.updateRule(b, value));
        }
        if (method === 'DELETE') {
          await discardBody(req);
          svc.deleteRule(b);
          res.writeHead(204);
          return res.end();
        }
      } else if (parts.length === 3 && c === 'reset' && method === 'POST') {
        await discardBody(req);
        return sendJson(res, 200, svc.resetRule(b));
      }
    } else if (a === 'rubric') {
      if (method === 'GET' && parts.length === 2 && b === 'active') {
        return sendJson(res, 200, svc.activeRubric());
      }
      if (method === 'GET' && parts.length === 2 && b === 'versions') {
        return sendJson(res, 200, svc.listVersions());
      }
      if (method === 'GET' && parts.length === 3 && b === 'versions') {
        if (!/^[1-9][0-9]{0,9}$/.test(c)) throw notFound(`Rubric version '${c}' not found`);
        return sendJson(res, 200, svc.getVersion(Number(c)));
      }
    }

    await discardBody(req);
    throw notFound();
  }

  return { handle, service: svc };
}

export { ApiError };
