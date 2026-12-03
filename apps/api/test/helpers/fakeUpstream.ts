import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { SHAPIO_VERSION } from '../../src/constants/version.js';
import {
  PROMOTION_FORMAT,
  PROMOTION_FORMAT_VERSION,
  toPromotionLine,
  type PromotionRecord,
} from '../../src/content/promotion/format.js';
import { createUrlBuilder } from '../../src/helpers/publicUrl.js';
import { createJobHandlers } from '../../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../../src/jobs/worker.js';
import { createPublishingJobEnvironment } from '../../src/publishing/jobEnvironment.js';
import { createPublishingJobHandlers } from '../../src/publishing/jobs.js';
import { createPublishingRuntime } from '../../src/publishing/runtime.js';
import type { TestApp } from './createTestApp.js';
import type { FakeDns } from './publishing.js';
import { silentLogger } from './silentLogger.js';

/**
 * A fake upstream for pull tests (plan promotion WP5, security review): it answers the export endpoints from
 * what a test registers (bundles and media files), and lets a test take over any request to play a hostile or
 * broken upstream (wrong error shapes, 429s, a body that never ends). Requests without the expected bearer
 * token, or with a schema version header, get a 401.
 */
export type UpstreamAnswer = { status: number; body: string | Buffer; headers?: Record<string, string> };
/** Takes over one request (path without the export prefix); return false to let the default answer it. */
export type UpstreamInterceptor = (path: string, req: IncomingMessage, res: ServerResponse) => boolean;

export const UPSTREAM_TOKEN = 'upstream-token';

export const sha256Hex = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export const startFakeUpstream = async () => {
  const bundles = new Map<string, () => UpstreamAnswer>();
  const files = new Map<string, UpstreamAnswer>();
  const sockets = new Set<Socket>();
  const seen: string[] = [];
  let interceptor: UpstreamInterceptor | undefined;
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').replace('/api/admin/promotion-export', '');
    seen.push(path);
    if (interceptor?.(path, req, res)) {
      return;
    }
    let answer: UpstreamAnswer = { status: 404, body: '{"error":{"code":"NOT_FOUND","message":"nope"}}' };
    if (
      req.headers['shapio-schema-version'] !== undefined ||
      req.headers.authorization !== `Bearer ${UPSTREAM_TOKEN}`
    ) {
      answer = { status: 401, body: '{"error":{"code":"UNAUTHORIZED","message":"no"}}' };
    } else if (path === '/capabilities') {
      answer = {
        status: 200,
        body: JSON.stringify({
          shapioVersion: SHAPIO_VERSION,
          workspace: { key: 'main', name: 'Main' },
          schemaVersion: 'up:1',
          snapshot: 3,
          exportOnly: true,
        }),
      };
    } else if (path.startsWith('/change-sets?') || path === '/change-sets') {
      answer = { status: 200, body: JSON.stringify({ items: [], nextCursor: null }) };
    } else {
      const bundle = /^\/change-sets\/([^/]+)\/bundle$/.exec(path);
      const media = /^\/change-sets\/[^/]+\/media\/([^/]+)$/.exec(path);
      answer = (bundle && bundles.get(bundle[1] ?? '')?.()) || (media && files.get(media[1] ?? '')) || answer;
    }
    res.writeHead(answer.status, { 'content-type': 'application/octet-stream', ...answer.headers });
    res.end(answer.body);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Paths requested so far (without the export prefix). */
    seen,
    serve: (setId: string, records: PromotionRecord[] | string) =>
      bundles.set(setId, () => ({
        status: 200,
        body: typeof records === 'string' ? records : records.map(toPromotionLine).join(''),
      })),
    file: (assetId: string, answer: UpstreamAnswer) => files.set(assetId, answer),
    intercept: (next: UpstreamInterceptor | undefined) => {
      interceptor = next;
    },
    /** Open connections (a body that never ends keeps one). */
    openConnections: () => sockets.size,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

export type FakeUpstream = Awaited<ReturnType<typeof startFakeUpstream>>;

/** A bundle header for `setId` from `upstream` (the target never trusts its URL; see provenance.ts). */
export const bundleHeader = (
  upstream: { url: string },
  setId: string,
  title = 'Launch',
): PromotionRecord => ({
  type: 'header',
  format: PROMOTION_FORMAT,
  formatVersion: PROMOTION_FORMAT_VERSION,
  shapioVersion: SHAPIO_VERSION,
  upstream: { url: upstream.url, siteKey: 'main', schemaVersion: 'up:1' },
  changeSet: {
    id: setId,
    title,
    description: 'From dev',
    shippedSeq: 3,
    shippedAt: new Date().toISOString(),
    promotedFrom: null,
  },
  counts: {},
});

export const BUNDLE_END: PromotionRecord = { type: 'end', counts: {} };

/** One published (entry, locale) of `modelId` (non-localized, `en`). */
export const entryRecordOf = (
  modelId: string,
  id: string,
  data: Record<string, unknown> | null,
  {
    expectedHash = null,
    action = 'publish',
  }: { expectedHash?: string | null; action?: 'publish' | 'unpublish' } = {},
): PromotionRecord => ({
  type: 'entry',
  id,
  modelId,
  singleton: false,
  locales: [
    {
      locale: 'en',
      action,
      data: action === 'unpublish' ? null : data,
      expectedHash,
      source: { revisionId: randomUUID(), createdAt: new Date().toISOString() },
    },
  ],
});

/** A media asset record for a file the upstream serves (`storageKey` is the upstream's: never used here). */
export const assetRecordOf = (
  id: string,
  file: Buffer,
  { filename = 'file.png', mimeType = 'image/png' }: { filename?: string; mimeType?: string } = {},
): PromotionRecord => ({
  type: 'mediaAsset',
  id,
  folderId: null,
  filename,
  mimeType,
  sizeBytes: file.length,
  width: null,
  height: null,
  sha256: sha256Hex(file),
  alt: '',
  caption: '',
  focalX: null,
  focalY: null,
  visibility: 'public',
  storageKey: `public/${id}/${filename}`,
});

/** A worker that runs pull jobs the way the server's does (storage, upload limits, allowed types). */
export const createPullWorker = (testApp: TestApp & { dns: FakeDns }): Worker => {
  const { app } = testApp;
  const runtime = createPublishingRuntime({
    db: testApp.db,
    signingSecret: app.signingSecret,
    urls: createUrlBuilder(app.config.server),
    config: app.config.publishing,
    log: silentLogger,
    resolve: testApp.dns.resolver,
  });
  return createWorker({
    db: testApp.db,
    handlers: createJobHandlers(
      createPublishingJobHandlers(createPublishingJobEnvironment(runtime), {
        storage: app.mediaStorage,
        maxUploadBytes: app.config.storage.maxUploadBytes,
        allowedTypes: app.config.storage.allowedTypes,
      }),
    ),
    subscribers: [],
    workerId: `test-${randomUUID()}`,
    concurrency: 2,
    pollIntervalMs: 20,
    leaseMs: 10_000,
    log: silentLogger,
  });
};
