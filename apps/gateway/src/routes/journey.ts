
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { adminAuth, orgScope, requirePermission } from '../middleware/adminAuth.js';
import { hashToken } from '../services/keyManager.js';
import { checkSlidingWindowRateLimit } from '../services/redisRateLimiter.js';
import { journeyReport, labelJourney, linkJourney, topics } from '../services/journey.js';

export const journeyRouter = Router();
const ipLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false });
const id = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
const link = z.object({ kind: z.enum(['visitor_lead', 'lead_customer']), from_id: id, to_id: id }).strict();
const topic = z.object({ session_id: id, topic: z.enum(topics) }).strict();

function fail(res: Response, status: number, message: string) {
  res.status(status).json({ error: { message } });
}

function write<T>(schema: z.ZodType<T>, action: (org: string, input: T, res: Response) => Promise<void>) {
  return [ipLimiter, async (req: Request, res: Response) => {
    if (!process.env.DATABASE_URL) return fail(res, 503, 'Database not configured');
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) return fail(res, 401, 'A virtual key is required');
    const input = schema.safeParse(req.body);
    if (!input.success) return fail(res, 400, input.error.issues[0].message);
    try {
      const { rows: [key] } = await getPool().query<{ id: string; organization_id: string }>(
        `SELECT id::text, organization_id::text FROM virtual_keys
         WHERE key_hash = $1 AND status = 'active' AND (expires_at IS NULL OR expires_at > now())`,
        [hashToken(header.slice(7).trim())],
      );
      if (!key) return fail(res, 401, 'Invalid or revoked key');
      const limit = await checkSlidingWindowRateLimit(`journey:${key.id}`, 120, 60);
      if (!limit.allowed) {
        res.setHeader('retry-after', String(Math.max(1, limit.resetAt - Math.floor(Date.now() / 1000))));
        return fail(res, 429, 'Journey write limit exceeded');
      }
      await action(key.organization_id, input.data, res);
    } catch (error) {
      console.error('[Journey write]', error);
      fail(res, 503, 'Could not record journey event');
    }
  }] as const;
}

journeyRouter.post('/journey/link', ...write(link, async (org, input, res) => {
  const result = await linkJourney(org, input.kind, input.from_id, input.to_id);
  if (result === 'missing') return fail(res, 404, 'Source identity not found');
  if (result === 'conflict') return fail(res, 409, 'Source identity already linked');
  res.status(result === 'created' ? 201 : 200).json({ status: result });
}));
journeyRouter.post('/journey/topic', ...write(topic, async (org, input, res) => {
  if (!await labelJourney(org, input.session_id, input.topic)) return fail(res, 404, 'Session not found');
  res.json({ status: 'labelled' });
}));

const query = z.object({
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  live_only: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const reads = [
  ['summary', 'summary'], ['people', 'people'], ['topics', 'topics'], ['people/:id', 'timeline'],
] as const;
for (const [path, report] of reads) {
  journeyRouter.get(`/admin/journey/${path}`, ipLimiter, adminAuth, requirePermission('spend:read_all'), async (req, res) => {
    if (!process.env.DATABASE_URL) return fail(res, 503, 'Database not configured');
    const scope = orgScope(req);
    if (!scope.ok) return fail(res, 400, scope.message);
    const parsed = query.safeParse(req.query);
    if (!parsed.success) return fail(res, 400, parsed.error.issues[0].message);
    const { limit, offset, live_only, since, until } = parsed.data;
    const end = until ?? new Date().toISOString();
    const start = since ?? new Date(Date.parse(end) - 30 * 86400_000).toISOString();
    if (Date.parse(start) >= Date.parse(end)) return fail(res, 400, 'since must precede until');
    const person = req.params.id;
    if (report === 'timeline' && (typeof person !== 'string' || !/^(visitor|lead|customer)\.[A-Za-z0-9_.-]{1,200}$/.test(person))) {
      return fail(res, 400, 'Invalid person id');
    }
    try {
      const result = await journeyReport(scope.organizationId, { since: start, until: end, liveOnly: live_only === 'true' },
        report, { limit, offset }, typeof person === 'string' ? person : undefined);
      if (report === 'timeline' && offset === 0 && Array.isArray(result) && !result.length) return fail(res, 404, 'Person not found');
      res.json({ data: result, since: start, until: end });
    } catch (error) {
      console.error('[Journey read]', error);
      fail(res, 500, 'Could not load customer economics');
    }
  });
}
