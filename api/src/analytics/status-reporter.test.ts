import { EventEmitter, once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createTelemetryCollector } from './collector.ts';
import { createAnalyticsStatusReporter } from './status-reporter.ts';

function healthFixture() {
  const collector = createTelemetryCollector({ log: () => {}, retryDelayMs: 0 });
  const clock = vi.fn(() => new Date(0));
  const respond = vi.fn(async () => new Response());
  const bodies: unknown[] = [];
  const reporter = createAnalyticsStatusReporter({
    directusUrl: 'https://cms.example',
    apiToken: 'test',
    environment: 'local',
    collector,
    clock,
    log: () => {},
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return respond();
    },
  });
  return { collector, clock, respond, bodies, reporter };
}

describe('analytics health', () => {
  it('writes only five-minute heartbeats across a full day of idle checks', async () => {
    const { clock, bodies, reporter } = healthFixture();
    for (let time = 0; time < 86_400_000; time += 30_000) {
      clock.mockReturnValue(new Date(time));
      await reporter.publish();
    }
    expect(bodies).toHaveLength(288);
    expect(bodies[0]).toMatchObject({ last_refresh_at: '1970-01-01T00:00:00.000Z' });
    expect(bodies[1]).toMatchObject({ last_refresh_at: '1970-01-01T00:05:00.000Z' });
  });

  it('reports new successes and failures at the next check, then skips unchanged counters', async () => {
    const { collector, bodies, reporter } = healthFixture();
    await reporter.publish();
    await collector.enqueue('events', 'first', async () => {});
    await reporter.publish();
    await collector.enqueue('events', 'second', async () => {
      throw new Error('offline');
    });
    await reporter.publish();
    await reporter.publish();
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toMatchObject({ succeeded: 1, failed: 0 });
    expect(bodies[2]).toMatchObject({ succeeded: 1, failed: 1, retries: 2 });
  });

  it('retries an unacknowledged heartbeat at the next check', async () => {
    const { clock, respond, bodies, reporter } = healthFixture();
    await reporter.publish();
    clock.mockReturnValue(new Date(300_000));
    respond.mockRejectedValue(new Error('offline'));
    await reporter.publish();
    expect(bodies).toHaveLength(4);
    clock.mockReturnValue(new Date(330_000));
    respond.mockResolvedValue(new Response());
    await reporter.publish();
    await reporter.publish();
    expect(bodies).toHaveLength(5);
    expect(bodies[4]).toMatchObject({ last_refresh_at: '1970-01-01T00:05:30.000Z' });
  });

  it('flushes the final counters after an older write finishes at shutdown', async () => {
    const { collector, respond, bodies, reporter } = healthFixture();
    const server = new EventEmitter();
    const reply = once(server, 'reply');
    respond.mockImplementationOnce(async () => {
      await reply;
      return new Response();
    });
    const writing = reporter.publish();
    await collector.enqueue('events', 'last', async () => {});
    await collector.shutdown();
    const flushing = reporter.flush();
    expect(bodies).toHaveLength(1);
    server.emit('reply');
    await Promise.all([writing, flushing]);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ pending: 0, succeeded: 1 });
  });

  it('sends a final timestamp even when the collector was idle', async () => {
    const { reporter, clock, bodies } = healthFixture();
    await reporter.publish();
    clock.mockReturnValue(new Date(30_000));
    await reporter.flush();
    expect(bodies[1]).toMatchObject({ last_refresh_at: '1970-01-01T00:00:30.000Z' });
  });

  it('persists failure counters after recovery and publishes a dated heartbeat without visitor data', async () => {
    const collector = createTelemetryCollector({ log: () => {}, retryDelayMs: 0 });
    await collector.enqueue('events', 'private', async () => {
      throw new Error('visitor@example.com');
    });
    const bodies: Record<string, unknown>[] = [];
    let online = false;
    let calls = 0;
    const reporter = createAnalyticsStatusReporter({
      directusUrl: 'https://cms.example',
      apiToken: 'test',
      environment: 'local',
      collector,
      clock: () => new Date('2026-10-22T12:00:00Z'),
      log: () => {},
      fetchImpl: async (_url, init) => {
        calls++;
        if (!online) throw new Error('offline');
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ data: {} });
      },
    });
    await reporter.publish();
    expect(calls).toBe(3);
    online = true;
    await reporter.publish();
    expect(bodies[0]).toMatchObject({
      component: 'api-collector',
      environment: 'local',
      last_refresh_at: '2026-10-22T12:00:00.000Z',
      failed: 1,
      pending: 0,
      last_failure_at: expect.any(String),
    });
    expect(JSON.stringify(bodies)).not.toContain('visitor@example');
  });
  it('coalesces concurrent health writes and updates the same process row after a lost response', async () => {
    const collector = createTelemetryCollector({ log: () => {} });
    const requests: { method: string; id: string }[] = [];
    const reporter = createAnalyticsStatusReporter({
      directusUrl: 'https://cms.example',
      apiToken: 'test',
      environment: 'local',
      collector,
      log: () => {},
      fetchImpl: async (_url, init) => {
        const row = JSON.parse(String(init?.body));
        requests.push({ method: String(init?.method), id: row.id });
        if (requests.length === 1) throw new Error('lost response');
        if (requests.length === 2)
          return Response.json(
            { errors: [{ extensions: { code: 'RECORD_NOT_UNIQUE' } }] },
            { status: 400 }
          );
        return Response.json({ data: {} });
      },
    });
    await Promise.all([reporter.publish(), reporter.publish()]);
    expect(requests.map((item) => item.method)).toEqual(['POST', 'POST', 'PATCH']);
    expect(new Set(requests.map((item) => item.id)).size).toBe(1);
  });
});
