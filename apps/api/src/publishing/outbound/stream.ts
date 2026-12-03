import type { IncomingHttpHeaders, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Transform, type Readable } from 'node:stream';
import {
  isRestrictedAddress,
  OutboundBlockedError,
  parseDestination,
  resolveDestination,
  type OutboundPolicy,
  type ResolvedAddress,
} from './ssrf.js';

/**
 * A GET to an admin-configured destination whose response is read as a stream (plan promotion: bundles and
 * media files from an upstream instance). The same rules as `sendOutbound` (request.ts): SSRF-checked, pinned
 * to the checked address (TLS still verified against the host name), no redirects followed, bounded time;
 * and the response is capped in bytes while it streams, so a body over the cap fails the read instead of
 * filling memory or disk. `insecureHttpPrivateOnly`: plain `http:` only to a private address the policy
 * allows (an upstream on the operator's own network); a public host over http is refused.
 */
export type OutboundStreamRequest = {
  url: string;
  headers?: Record<string, string>;
  policy: OutboundPolicy;
  /** Time allowed until the response headers arrive, and between two chunks of the body after that. */
  timeoutMs: number;
  /**
   * Time allowed for the whole exchange, headers and body (a server that drips one byte at a time never
   * trips `timeoutMs`). Past it the request or the body fails with `OutboundDeadlineError`.
   */
  deadlineMs?: number;
  /** Body bytes allowed; more fails the stream with `OutboundTooLargeError`. */
  maxBytes: number;
  /** Refuses plain http unless the pinned address is a private one (the policy must allow it too). */
  insecureHttpPrivateOnly?: boolean;
  signal?: AbortSignal;
};

export type OutboundStream = {
  status: number;
  headers: IncomingHttpHeaders;
  /** The body, capped at `maxBytes`. Read it to the end or destroy it. */
  body: Readable;
};

/** The response body (or its announced length) is over the request's cap. */
export class OutboundTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`The response is larger than ${limit} bytes`);
    this.name = 'OutboundTooLargeError';
    this.limit = limit;
  }
}

/** The whole exchange took longer than the request's `deadlineMs`. */
export class OutboundDeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`The request did not finish within ${deadlineMs} ms`);
    this.name = 'OutboundDeadlineError';
  }
}

/** Every lookup the socket makes returns the address that passed the check. */
export const pinnedLookup =
  (pinned: ResolvedAddress): LookupFunction =>
  (_hostname, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (error: null, addresses: ResolvedAddress[]) => void)(null, [pinned]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };

/** Plain http is for an upstream on the operator's private network only (never a public host). */
const assertTransport = (url: URL, pinned: ResolvedAddress, input: OutboundStreamRequest) => {
  if (url.protocol === 'http:' && input.insecureHttpPrivateOnly && !isRestrictedAddress(pinned.address)) {
    throw new OutboundBlockedError(
      'Use https. Plain http is allowed only to a private address listed in OUTBOUND_PRIVATE_NETWORK_ALLOWLIST, ' +
        'with "Allow private network" on.',
    );
  }
};

/** Counts body bytes and fails the stream past the cap. */
const byteCap = (limit: number) => {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      done(seen > limit ? new OutboundTooLargeError(limit) : null, chunk);
    },
  });
};

const announcedLength = (headers: IncomingHttpHeaders) => {
  const value = Number(headers['content-length']);
  return Number.isFinite(value) ? value : undefined;
};

/** Wires the response into a capped body that stops on inactivity, past the deadline and on abort. */
const cappedBody = (
  res: IncomingMessage,
  input: OutboundStreamRequest,
  deadline: { remaining: () => number },
): Readable => {
  const body = byteCap(input.maxBytes);
  const fail = (error: Error) => {
    res.destroy();
    body.destroy(error);
  };
  res.setTimeout(input.timeoutMs, () => fail(new Error(`No data for ${input.timeoutMs} ms`)));
  if (input.deadlineMs !== undefined) {
    const timer = setTimeout(
      () => fail(new OutboundDeadlineError(input.deadlineMs ?? 0)),
      Math.max(deadline.remaining(), 0),
    );
    timer.unref();
    body.on('close', () => clearTimeout(timer));
  }
  if (input.signal) {
    const abort = () => fail(new Error('The request was aborted'));
    input.signal.addEventListener('abort', abort, { once: true });
    body.on('close', () => input.signal?.removeEventListener('abort', abort));
  }
  res.on('error', (error) => body.destroy(error));
  body.on('close', () => res.destroy());
  // The error stays on the destroyed body: whoever reads it (iteration, pipeline) gets it. Without a listener
  // here, an error raised before the caller starts reading would be thrown as unhandled.
  body.on('error', () => undefined);
  res.pipe(body);
  return body;
};

/** Opens the GET; resolves once the response headers arrived (any status: the caller reads the status). */
export const openOutboundStream = async (input: OutboundStreamRequest): Promise<OutboundStream> => {
  const url = parseDestination(input.url);
  const pinned = await resolveDestination(url, input.policy);
  assertTransport(url, pinned, input);
  const options: RequestOptions = {
    method: 'GET',
    headers: { 'user-agent': 'Shapio', ...input.headers },
    lookup: pinnedLookup(pinned),
    timeout: input.timeoutMs,
    agent: false,
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const started = Date.now();
  const whole = { remaining: () => (input.deadlineMs ?? Infinity) - (Date.now() - started) };
  return new Promise<OutboundStream>((resolve, reject) => {
    const firstByte = Math.min(input.timeoutMs, whole.remaining());
    const deadline = setTimeout(() => {
      req.destroy(
        firstByte < input.timeoutMs
          ? new OutboundDeadlineError(input.deadlineMs ?? 0)
          : new Error(`Request timed out after ${input.timeoutMs} ms`),
      );
    }, firstByte);
    const req = send(url, options, (res) => {
      clearTimeout(deadline);
      const length = announcedLength(res.headers);
      if (length !== undefined && length > input.maxBytes) {
        res.destroy();
        reject(new OutboundTooLargeError(input.maxBytes));
        return;
      }
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: cappedBody(res, input, whole) });
    });
    req.on('timeout', () => req.destroy(new Error(`Request timed out after ${input.timeoutMs} ms`)));
    req.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    req.end();
  });
};

/** Reads a whole (capped) body into memory: for small responses (JSON). */
export const readBody = async (body: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};
