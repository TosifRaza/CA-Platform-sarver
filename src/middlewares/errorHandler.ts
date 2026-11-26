import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

export const errorHandler = (
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  console.error('[Error Handler]:', err);

  // Zod Validation Error
  if (err instanceof ZodError) {
    const first = err.errors[0];
    const fieldName = first?.path?.length ? first.path.join('.') : '';
    res.status(400).json({
      success: false,
      message: fieldName ? `${fieldName}: ${first.message}` : (first?.message || 'Validation failed'),
      errors: err.errors.map((e) => ({
        field: e.path.join('.'),
        message: e.message,
      })),
    });
    return;
  }

  // Prisma unique constraint error
  if (err.code === 'P2002') {
    let field = Array.isArray(err.meta?.target)
      ? err.meta.target.join(', ')
      : err.meta?.target;
    if (!field && typeof err.message === 'string') {
      const match = err.message.match(/constraint failed on the.*?:\s*\(`?([^`)\n]+)`?\)/i)
        || err.message.match(/for key '([^']+)'/i);
      if (match?.[1]) field = match[1];
    }
    res.status(409).json({
      success: false,
      message: `Duplicate value for ${field || 'unique field'}. A record already exists.`,
      field: field || 'unknown',
    });
    return;
  }

  if (err.code === 'P2025') {
    res.status(400).json({
      success: false,
      message: 'The requested record was not found.',
    });
    return;
  }

  // Default error response
  const statusCode = err.statusCode || 500;
  res.status(statusCode).json({
    success: false,
    message: err.message || 'Internal server error',
  });
};
