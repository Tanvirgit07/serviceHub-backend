import type { Request, Response, NextFunction, RequestHandler } from "express";
import type { ZodType } from "zod";

const validateRequest = (schema: ZodType): RequestHandler => {
  const handler: RequestHandler = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = await schema.parseAsync({
        body: req.body,
        query: req.query,
        params: req.params,
      }) as { body?: any; query?: any; params?: any };

      if (parsed.body !== undefined)   req.body   = parsed.body;
      if (parsed.query !== undefined)  req.query  = parsed.query;
      if (parsed.params !== undefined) req.params = parsed.params;
      next();
    } catch (error) {
      next(error);
    }
  };
  (handler as unknown as { schema: ZodType }).schema = schema; // read by the API docs generator
  return handler;
};

export default validateRequest;