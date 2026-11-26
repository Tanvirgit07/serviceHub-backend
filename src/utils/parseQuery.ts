import type { ZodType, z } from "zod";

/**
 * Parses `req.query` with a zod schema. (Express 5 exposes `req.query` as a read-only getter, so list
 * endpoints parse it here instead of through `validateRequest`.) ZodErrors become 400s via the error middleware.
 */
export const parseQuery = <S extends ZodType>(schema: S, query: unknown): z.infer<S> => schema.parse(query);
