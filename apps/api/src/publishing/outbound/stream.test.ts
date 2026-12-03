import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BlockList } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboundBlockedError, type OutboundPolicy } from './ssrf.js';
import { openOutboundStream, OutboundDeadlineError, OutboundTooLargeError, readBody } from './stream.js';

const allowLocal = (): OutboundPolicy => {
  const allowlist = new BlockList();
  allowlist.addSubnet('127.0.0.1', 32, 'ipv4');
  return {
    allowPrivateNetwork: true,
    allowlist,
    resolve: async (host) => [{ address: host === 'public.test' ? '93.184.216.34' : '127.0.0.1', family: 4 }],
  };
};

describe('openOutboundStream', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write(Buffer.alloc(600, 'a'));
        res.end(Buffer.alloc(600, 'b'));
      } else if (req.url === '/announced') {
        res.writeHead(200, { 'content-length': '5000' });
        res.end(Buffer.alloc(5000));
      } else if (req.url === '/drip') {
        // A hostile upstream: one byte at a time, each well inside the idle timeout, never ending.
        res.writeHead(200);
        const timer = setInterval(() => res.write('a'), 20);
        res.on('close', () => clearInterval(timer));
      } else if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
        res.end();
      } else {
        res.writeHead(200);
        res.end('hello');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const local = new URL('http://127.0.0.1');
    local.port = String((server.address() as AddressInfo).port);
    base = local.origin;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('streams a body within its cap', async () => {
    const response = await openOutboundStream({
      url: `${base}/ok`,
      policy: allowLocal(),
      timeoutMs: 2000,
      maxBytes: 100,
    });
    expect(response.status).toBe(200);
    expect((await readBody(response.body)).toString()).toBe('hello');
  });

  it('fails the stream once the body passes the cap', async () => {
    const response = await openOutboundStream({
      url: `${base}/big`,
      policy: allowLocal(),
      timeoutMs: 2000,
      maxBytes: 1000,
    });
    await expect(readBody(response.body)).rejects.toBeInstanceOf(OutboundTooLargeError);
  });

  it('refuses an announced length over the cap before reading the body', async () => {
    await expect(
      openOutboundStream({ url: `${base}/announced`, policy: allowLocal(), timeoutMs: 2000, maxBytes: 1000 }),
    ).rejects.toBeInstanceOf(OutboundTooLargeError);
  });

  it('does not follow redirects', async () => {
    const response = await openOutboundStream({
      url: `${base}/redirect`,
      policy: allowLocal(),
      timeoutMs: 2000,
      maxBytes: 100,
    });
    expect(response.status).toBe(302);
    response.body.destroy();
  });

  it('refuses plain http to a public address when only private http is allowed', async () => {
    await expect(
      openOutboundStream({
        url: 'http://public.test/bundle',
        policy: allowLocal(),
        timeoutMs: 2000,
        maxBytes: 100,
        insecureHttpPrivateOnly: true,
      }),
    ).rejects.toThrow(/Use https/);
  });

  it('refuses a private address the policy does not allow', async () => {
    await expect(
      openOutboundStream({
        url: `${base}/ok`,
        policy: { ...allowLocal(), allowPrivateNetwork: false },
        timeoutMs: 2000,
        maxBytes: 100,
        insecureHttpPrivateOnly: true,
      }),
    ).rejects.toBeInstanceOf(OutboundBlockedError);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      openOutboundStream({
        url: `${base}/ok`,
        policy: allowLocal(),
        timeoutMs: 2000,
        maxBytes: 100,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it('ends a drip-fed body at the whole-request deadline, though no gap trips the idle timeout', async () => {
    const response = await openOutboundStream({
      url: `${base}/drip`,
      policy: allowLocal(),
      timeoutMs: 1000,
      deadlineMs: 300,
      maxBytes: 1_000_000,
    });
    await expect(readBody(response.body)).rejects.toBeInstanceOf(OutboundDeadlineError);
  });

  it('stops reading a body when aborted after the headers arrived (a canceled pull)', async () => {
    const controller = new AbortController();
    const response = await openOutboundStream({
      url: `${base}/drip`,
      policy: allowLocal(),
      timeoutMs: 1000,
      maxBytes: 1_000_000,
      signal: controller.signal,
    });
    const reading = readBody(response.body);
    controller.abort();
    await expect(reading).rejects.toThrow(/aborted/);
  });
});
