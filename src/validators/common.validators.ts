/**
 * Reusable validation building blocks, shared by resource validators.
 *
 * Validator files describe the INPUT CONTRACT of the API (what clients may send).
 * Keep them separate from how data is stored: the two often look similar but change
 * for different reasons — e.g. clients must never send `id` or `createdAt`.
 *
 * Remember: query strings and URL params always arrive as STRINGS, so numeric values
 * need z.coerce.number() (which turns "20" into 20).
 */
import { z } from 'zod';

/** `/:id` where id is a UUID (matches the uuid primary keys we'll use in tables). */
export const idParams = z.object({
  id: z.uuid({ error: 'Must be a valid UUID' }),
});

/** `?page=2&limit=20` — 1-based page, capped page size so clients can't request millions of rows. */
export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type Pagination = z.output<typeof paginationQuery>;
