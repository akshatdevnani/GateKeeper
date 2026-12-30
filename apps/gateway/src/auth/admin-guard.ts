import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { ApiError } from '../errors.ts';
import { assertSameSiteMutation } from './session.ts';
import type { Sessions } from './session.ts';

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

export interface AdminGuardOptions {
  adminToken: string | undefined;
  sessions: Sessions | undefined;
  dashboardUrl: string | undefined;
}

/**
 * onRequest guard for operator routes: a valid `Authorization: Bearer <ADMIN_TOKEN>` (scripts, no
 * CSRF risk since browsers never attach it on their own) or a valid dashboard session cookie
 * (mutations then also need a JSON content-type and a matching Origin).
 */
export function createAdminGuard(opts: AdminGuardOptions): (request: FastifyRequest) => void {
  const expected = opts.adminToken === undefined ? undefined : sha256(opts.adminToken);
  return (request) => {
    const header = request.headers.authorization;
    if (header !== undefined) {
      const token = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)?.[1];
      if (
        expected !== undefined &&
        token !== undefined &&
        timingSafeEqual(sha256(token), expected)
      ) {
        return;
      }
      throw new ApiError(401, 'Invalid admin token.', {
        headers: { 'www-authenticate': 'Bearer' },
      });
    }
    const login = opts.sessions?.read(request);
    if (login !== undefined) {
      assertSameSiteMutation(request, opts.dashboardUrl, { requireJson: true });
      return;
    }
    throw new ApiError(401, 'Invalid admin token.', {
      headers: { 'www-authenticate': 'Bearer' },
    });
  };
}
