import { ConflictException, NotFoundException, type ArgumentsHost } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ProblemDetailsFilter } from './problem.filter.js';

/** A Fastify reply that records what the filter sends. */
function capture() {
  const sent = { status: 0, headers: {} as Record<string, string>, body: undefined as unknown };
  const reply = {
    status(code: number) {
      sent.status = code;
      return reply;
    },
    header(key: string, value: string) {
      sent.headers[key.toLowerCase()] = value;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return reply;
    },
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => reply, getRequest: () => ({}) }),
  } as unknown as ArgumentsHost;
  return { sent, host };
}

describe('ProblemDetailsFilter', () => {
  it('sends problem details that no cache may keep: an error is often only for now', () => {
    const filter = new ProblemDetailsFilter();
    for (const exception of [new NotFoundException('not in a ledger block yet'), new ConflictException('not yet tallied')]) {
      const { sent, host } = capture();
      filter.catch(exception, host);
      expect(sent.headers).toEqual({ 'content-type': 'application/problem+json', 'cache-control': 'no-store' });
      expect(sent.body).toMatchObject({ status: exception.getStatus(), detail: exception.message });
    }
  });

  it('sends an unexpected error as a bare 500, not cached either', () => {
    const filter = new ProblemDetailsFilter();
    const error = vi.spyOn(filter['logger'], 'error').mockImplementation(() => undefined);
    const { sent, host } = capture();
    filter.catch(new Error('database password is hunter2'), host);
    expect(sent.status).toBe(500);
    expect(sent.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(sent.body)).not.toContain('hunter2');
    expect(error).toHaveBeenCalledOnce();
  });
});
