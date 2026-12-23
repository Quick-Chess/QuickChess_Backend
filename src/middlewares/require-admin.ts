/**
 * Protects the admin dashboard's routes (GitHub issue #133): the request needs the better-auth
 * session of a user whose role is 'admin'. Admins sign in like players (/api/auth); there is no
 * separate admin login, cookie or token.
 *
 *   router.get('/logs', requireAdmin, listLogs);
 *
 *   no session, or it ended     → 401 ADMIN_LOGIN_REQUIRED: the dashboard shows its sign-in form
 *   a session, not an admin     → 403 NOT_AN_ADMIN: the dashboard says so (and offers sign-out)
 *   an admin                    → go on; getAdmin(res) is who it is
 *
 * The session is read from the database on every admin request, never from the 5-minute cookie
 * cache (players.service.ts `uncached`): after signing out, a copied cookie gets 401 at once
 * (GitHub issue #8), and a ban or a role taken away applies at once too.
 */
import type { RequestHandler, Response } from 'express';
import { ADMIN_ROLE } from '../auth/auth.js';
import { ForbiddenError, InternalError, UnauthorizedError } from '../lib/errors/index.js';
import { setRequestPlayer } from '../lib/request-context/index.js';
import { getPlayerLogFields, readPlayerSession } from '../services/players.service.js';

/** The signed-in admin, as the dashboard sees it: no id. */
export interface AdminView {
  username: string;
  role: string;
}

export const requireAdmin: RequestHandler = async (req, res, next) => {
  const session = await readPlayerSession(req.headers, { uncached: true });
  if (!session) {
    throw new UnauthorizedError('Not logged in as an admin', { code: 'ADMIN_LOGIN_REQUIRED' });
  }
  // A renewed session comes with a new cookie: the browser keeps it, also on a 4xx answer.
  if (session.setCookies.length > 0) res.append('Set-Cookie', session.setCookies);
  setRequestPlayer(getPlayerLogFields(session.player)); // the logs of this request say who it was

  if (session.role !== ADMIN_ROLE) {
    throw new ForbiddenError('This account is not an admin', { code: 'NOT_AN_ADMIN' });
  }
  const admin: AdminView = { username: session.user.username, role: session.role };
  res.locals.admin = admin;
  next();
};

/** The admin making this request. Only works on routes protected by requireAdmin. */
export function getAdmin(res: Response): AdminView {
  const admin = res.locals.admin as AdminView | undefined;
  // A developer mistake (route forgot requireAdmin), not the client's fault → 500.
  if (!admin) throw new InternalError('getAdmin() called on a route without requireAdmin');
  return admin;
}
