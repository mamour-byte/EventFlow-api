import { Logger } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';

describe('GlobalExceptionFilter — erreurs SQL PostgreSQL / Prisma 7', () => {
  const filter = new GlobalExceptionFilter();

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function run(exception: unknown) {
    const mockRes = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => mockRes,
        getRequest: () => ({
          originalUrl: '/api/v1/orders?token=secret',
          url: '/api/v1/orders?token=secret',
          requestId: 'req-test-1',
        }),
      }),
    } as unknown as ArgumentsHost;

    filter.catch(exception, host);
    expect(mockRes.status).toHaveBeenCalledTimes(1);
    expect(mockRes.json).toHaveBeenCalledTimes(1);
    return {
      status: mockRes.status.mock.calls[0][0] as number,
      body: mockRes.json.mock.calls[0][0] as Record<string, unknown>,
    };
  }

  it('23514 (check_violation) -> 409 BUSINESS_RULE_CONFLICT (direct, meta.code P2010, cause, driverAdapterError)', () => {
    const cases = [
      { code: '23514', message: 'check constraint "chk_order_total" violated' },
      { code: 'P2010', meta: { code: '23514' } },
      { name: 'PrismaClientKnownRequestError', code: 'P2010', meta: { code: '23514' } },
      { code: 'P2010', cause: { code: '23514' } },
      { code: 'P2010', driverAdapterError: { cause: { code: '23514' } } },
    ];
    for (const err of cases) {
      const { status, body } = run(err);
      expect(status).toBe(409);
      expect(body.code).toBe('BUSINESS_RULE_CONFLICT');
      expect(body.path).toBe('/api/v1/orders');
      expect(JSON.stringify(body)).not.toContain('token=secret');
    }
  });

  it('23502 (not_null_violation) -> 400 VALIDATION_ERROR sans jamais exposer le nom de colonne', () => {
    const cases = [
      {
        code: '23502',
        message:
          'null value in column "subtotalAmount" of relation "Order" violates not-null constraint',
      },
      { code: 'P2010', meta: { code: '23502', column: 'subtotalAmount' } },
      { code: 'P2010', driverAdapterError: { code: '23502' } },
    ];
    for (const err of cases) {
      const { status, body } = run(err);
      expect(status).toBe(400);
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(body)).not.toContain('subtotalAmount');
    }
  });

  it('conflits de sérialisation / deadlock -> 409 CONCURRENCY_CONFLICT', () => {
    for (const code of ['P2034', '40001', '40P01']) {
      const { status, body } = run({ code });
      expect(status).toBe(409);
      expect(body.code).toBe('CONCURRENCY_CONFLICT');
    }
    const { status, body } = run({ code: 'P2010', meta: { code: '40P01' } });
    expect(status).toBe(409);
    expect(body.code).toBe('CONCURRENCY_CONFLICT');
  });

  it('unicité / FK -> 409 RESOURCE_CONFLICT', () => {
    for (const code of ['P2002', 'P2003', '23505', '23503']) {
      const { status, body } = run({ code });
      expect(status).toBe(409);
      expect(body.code).toBe('RESOURCE_CONFLICT');
    }
  });

  it('formes réelles Prisma 7 + adapter-pg (meta.driverAdapterError.cause.originalCode sans code)', () => {
    // Observed on PostgreSQL 17 + Prisma 7.10 + @prisma/adapter-pg:
    // - raw CHECK failure: root P2010, cause { code: '23514', originalCode: '23514' }
    // - raw NOT NULL failure: root P2010, cause { originalCode: '23502' } (no code)
    // - model.create unique violation: root P2002, cause { originalCode: '23505' } (no code)
    // - raw unique violation: root P2010, cause { originalCode: '23505' } (no code)
    const realShapes: Array<{ err: unknown; status: number; code: string }> = [
      {
        err: {
          name: 'PrismaClientKnownRequestError',
          code: 'P2010',
          meta: {
            driverAdapterError: {
              name: 'DriverAdapterError',
              cause: {
                originalCode: '23514',
                code: '23514',
                kind: 'postgres',
                detail: 'Failing row contains (-1).',
              },
            },
          },
        },
        status: 409,
        code: 'BUSINESS_RULE_CONFLICT',
      },
      {
        err: {
          name: 'PrismaClientKnownRequestError',
          code: 'P2010',
          meta: {
            driverAdapterError: {
              name: 'DriverAdapterError',
              cause: {
                originalCode: '23502',
                kind: 'NullConstraintViolation',
              },
            },
          },
        },
        status: 400,
        code: 'VALIDATION_ERROR',
      },
      {
        err: {
          name: 'PrismaClientKnownRequestError',
          code: 'P2002',
          meta: {
            driverAdapterError: {
              name: 'DriverAdapterError',
              cause: {
                originalCode: '23505',
                kind: 'UniqueConstraintViolation',
              },
            },
          },
        },
        status: 409,
        code: 'RESOURCE_CONFLICT',
      },
      {
        err: {
          name: 'PrismaClientKnownRequestError',
          code: 'P2010',
          meta: {
            driverAdapterError: {
              name: 'DriverAdapterError',
              cause: {
                originalCode: '23505',
                kind: 'UniqueConstraintViolation',
              },
            },
          },
        },
        status: 409,
        code: 'RESOURCE_CONFLICT',
      },
      {
        err: {
          name: 'PrismaClientKnownRequestError',
          code: 'P2010',
          meta: {
            driverAdapterError: {
              name: 'DriverAdapterError',
              cause: {
                originalCode: '40P01',
                code: '40P01',
                kind: 'postgres',
              },
            },
          },
        },
        status: 409,
        code: 'CONCURRENCY_CONFLICT',
      },
    ];

    for (const { err, status, code } of realShapes) {
      const result = run(err);
      expect(result.status).toBe(status);
      expect(result.body.code).toBe(code);
      expect(JSON.stringify(result.body)).not.toContain('Failing row');
      expect(JSON.stringify(result.body)).not.toContain('token=secret');
    }
  });

  it('SQLSTATE non mappé (42P01 undefined_table, 22P02 invalid_text_representation) reste en 500 sans fuite', () => {
    for (const originalCode of ['42P01', '22P02']) {
      const { status, body } = run({
        name: 'PrismaClientKnownRequestError',
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: { originalCode, code: originalCode, kind: 'postgres' },
          },
        },
      });
      expect(status).toBe(500);
      expect(body.code).toBe('INTERNAL_SERVER_ERROR');
      expect(JSON.stringify(body)).not.toContain(originalCode);
    }
  });

  it('graphe cyclique (cause.auto-référence) ne boucle pas à l’infini', () => {
    const cyclic: { code: string; meta: Record<string, unknown>; cause?: unknown } = {
      code: 'P2010',
      meta: {},
    };
    cyclic.cause = cyclic;
    cyclic.meta.driverAdapterError = { cause: cyclic };
    const { status, body } = run(cyclic);
    expect(status).toBe(500);
    expect(body.code).toBe('INTERNAL_SERVER_ERROR');
  });
});
