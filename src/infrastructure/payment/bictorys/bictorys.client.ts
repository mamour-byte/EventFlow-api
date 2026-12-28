import { randomBytes } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { PaymentProviderException } from '../payment-gateway.port';

export interface BictorysClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

function traceId(): string {
  const timePart = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  return `Root=1-${timePart}-${randomBytes(12).toString('hex')}`;
}

export class BictorysClient {
  private readonly timeoutMs: number;

  constructor(private readonly options: BictorysClientOptions) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async createCharge(
    paymentType: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    return this.request(
      'POST',
      `/charges?payment_type=${encodeURIComponent(paymentType)}`,
      body,
      [200, 201, 202],
    );
  }

  async getTransaction(
    transactionId: string,
  ): Promise<Record<string, unknown>> {
    const { data } = await this.request(
      'GET',
      `/transactions/${encodeURIComponent(transactionId)}`,
      undefined,
      [200],
    );
    return data;
  }

  async refundTransaction(
    transactionId: string,
    idempotencyKey?: string,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    return this.request(
      'PUT',
      `/transactions/${encodeURIComponent(transactionId)}/refund`,
      undefined,
      [200, 202],
      idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    );
  }

  private async request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: Record<string, unknown>,
    acceptedStatuses: number[] = [200],
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const url = `${this.options.baseUrl.replace(/\/$/, '')}${path}`;
    const headers: Record<string, string> = {
      'X-API-Key': this.options.apiKey,
      Accept: 'application/json',
      'X-Amzn-Trace-Id': traceId(),
      ...extraHeaders,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      };
      if (method !== 'GET' && body !== undefined) {
        init.body = JSON.stringify(body);
      }
      response = await fetch(url, init);
    } catch (error) {
      throw new PaymentProviderException(
        'Impossible de joindre la plateforme de paiement (timeout ou réseau).',
        {
          code: 'PAYMENT_PROVIDER_UNREACHABLE',
          status: HttpStatus.BAD_GATEWAY,
          isRetryable: true,
          details: { cause: error instanceof Error ? error.name : 'unknown' },
        },
      );
    }

    const text = await response.text();
    let data: Record<string, unknown> = {};
    if (text.length > 0) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        data = {};
      }
    }

    if (!acceptedStatuses.includes(response.status)) {
      const title = typeof data.title === 'string' ? data.title : response.statusText;
      const details = typeof data.details === 'string' ? data.details : undefined;
      const safeDetails = (details ?? '').slice(0, 300);
      const isRetryable =
        response.status >= 500 || response.status === 429 || response.status === 408;

      throw new PaymentProviderException(
        `Bictorys a refusé la requête (${response.status}): ${title}${safeDetails ? ' - ' + safeDetails : ''}`,
        {
          code: 'PAYMENT_PROVIDER_REJECTED',
          status:
            response.status === 400 || response.status === 422
              ? HttpStatus.BAD_REQUEST
              : isRetryable
                ? HttpStatus.BAD_GATEWAY
                : HttpStatus.BAD_GATEWAY,
          isRetryable,
          httpStatusFromProvider: response.status,
          details: { providerStatus: response.status, title },
        },
      );
    }

    return { status: response.status, data };
  }
}
