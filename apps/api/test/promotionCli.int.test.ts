import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_ROOT } from './helpers/env.js';
import { startInstances, type InstanceClient, type TestInstances } from './helpers/instances.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * The pull commands of the `shapio` CLI against two real instances (plan promotion §9): `dev` ships change sets,
 * and the CLI, pointed at `target`, adds dev as an environment, tests it, lists what it offers, runs dry runs,
 * pulls a set, pulls and ships one, and gets exit code 2 for a conflict until it overwrites it.
 */
const run = promisify(execFile);

type ChangeSet = { id: string; status: string; version: number };
type Entry = { id: string; version: number; data: { title: string } };

const answerOf = <T>(answer: { status: number; body: unknown }, status: number, what: string): T => {
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer.body as T;
};

const getSet = async (client: InstanceClient, id: string) =>
  answerOf<ChangeSet>(await client.get(`/api/admin/change-sets/${id}`), 200, `get set ${id}`);

type CliResult = { code: number; stdout: string; stderr: string };

/** A CLI run's output, for failure messages. */
const outputOf = (result: CliResult) =>
  `exit ${result.code}\n--- stdout\n${result.stdout}--- stderr\n${result.stderr}`;

/** Ships a set through the API and waits until the instance's worker finished it. */
const ship = async (client: InstanceClient, id: string) => {
  const answer = await client.post(`/api/admin/change-sets/${id}/ship`, {
    expectedVersion: (await getSet(client, id)).version,
    acknowledgeBreaking: true,
    acknowledgeDestructive: true,
  });
  if (answer.status !== 200 && answer.status !== 202) {
    throw new Error(`ship ${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  await waitFor(async () => (await getSet(client, id)).status === 'shipped', {
    timeoutMs: 30_000,
    description: `set ${id} to ship`,
  });
};

/** A set on dev holding one entry publish, shipped. */
const shipEntrySet = async (dev: InstanceClient, title: string, entryId: string) => {
  const set = answerOf<ChangeSet>(await dev.post('/api/admin/change-sets', { title }), 201, 'create set');
  answerOf(
    await dev.post(`/api/admin/change-sets/${set.id}/items`, {
      modelKey: 'page',
      entryId,
      locale: 'en',
      action: 'publish',
    }),
    200,
    'add item',
  );
  await ship(dev, set.id);
  return set.id;
};

/** Saves a new title on an entry's draft. */
const retitle = async (client: InstanceClient, entryId: string, title: string) => {
  const entry = answerOf<Entry>(await client.get(`/api/admin/content/page/${entryId}?locale=en`), 200, 'get');
  return answerOf<Entry>(
    await client.put(`/api/admin/content/page/${entryId}`, {
      locale: 'en',
      data: { title },
      expectedVersion: entry.version,
    }),
    200,
    'save entry',
  );
};

describe('shapio environments, incoming, and pull', { timeout: 240_000 }, () => {
  let instances: TestInstances;
  let dev: InstanceClient;
  let target: InstanceClient;
  const modelId = randomUUID();

  /** Runs the `shapio` bin against the target instance, as its owner token. */
  const cli = async (args: string[], env: Record<string, string> = {}) => {
    const instance = instances.get('target');
    try {
      const { stdout, stderr } = await run(
        process.execPath,
        ['--conditions=@shapio/source', '--import', 'tsx', 'src/cli.ts', ...args],
        {
          cwd: API_ROOT,
          env: {
            PATH: process.env.PATH ?? '',
            HOME: process.env.HOME ?? '',
            NODE_ENV: 'test',
            LOG_LEVEL: 'silent',
            SHAPIO_URL: instance.url,
            SHAPIO_TOKEN: instance.token,
            ...env,
          },
        },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };

  beforeAll(async () => {
    instances = await startInstances([{ name: 'dev' }, { name: 'target' }], {
      env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: '127.0.0.1/32' },
    });
    dev = instances.get('dev').client;
    target = instances.get('target').client;
  }, 120_000);

  afterAll(async () => {
    await instances?.teardown();
  }, 120_000);

  it('adds, tests, and lists an environment without ever printing its token', async () => {
    const upstream = instances.get('dev');
    const added = await cli(
      [
        'environments',
        'add',
        '--name',
        'Dev',
        '--upstream-url',
        upstream.url,
        '--upstream-workspace',
        upstream.workspaceKey,
        '--allow-private-network',
      ],
      { SHAPIO_UPSTREAM_TOKEN: upstream.token },
    );
    expect(added, outputOf(added)).toMatchObject({ code: 0, stderr: '' });
    expect(added.stdout).toMatch(/^Added environment Dev \(.+\)\./);

    // The owner token can do more than export: a warning, and the test still passes.
    const tested = await cli(['environments', 'test', 'dev']);
    expect(tested.code, outputOf(tested)).toBe(0);
    expect(tested.stdout).toContain('Ready to pull from this environment.');
    expect(tested.stdout).toMatch(/ok\s+version:/);
    expect(tested.stdout).toMatch(/warning\s+exportOnly:/);

    const listed = await cli(['environments', 'list']);
    expect(listed.code, outputOf(listed)).toBe(0);
    expect(listed.stdout).toBe(`Dev\t${upstream.url}\tworkspace ${upstream.workspaceKey}\ttoken stored\n`);
    for (const output of [added, tested, listed]) {
      expect(output.stdout + output.stderr).not.toContain(upstream.token);
    }
  });

  it('lists incoming sets, dry-runs, and pulls a schema set, then pulls and ships a content set', async () => {
    const schemaSet = answerOf<ChangeSet>(
      await dev.post('/api/admin/change-sets', { title: 'Add pages' }),
      201,
      'create schema set',
    );
    answerOf(
      await dev.put(`/api/admin/change-sets/${schemaSet.id}/schema/${modelId}`, {
        category: 'model',
        definition: {
          id: modelId,
          kind: 'collection',
          apiKey: 'page',
          label: 'Page',
          fields: [{ apiKey: 'title', label: 'Title', type: 'string', required: true }],
        },
        baseVersion: null,
      }),
      200,
      'draft the model',
    );
    await ship(dev, schemaSet.id);

    const incoming = await cli(['incoming', 'Dev']);
    expect(incoming.code, outputOf(incoming)).toBe(0);
    expect(incoming.stdout).toMatch(
      new RegExp(`^${schemaSet.id}\\tsnapshot \\d+\\t.+\\tAdd pages\\tnot pulled$`, 'm'),
    );

    const dryRun = await cli(['pull', 'Dev', schemaSet.id, '--dry-run']);
    expect(dryRun.code, outputOf(dryRun)).toBe(0);
    expect(dryRun.stdout).toContain('Pull "Add pages"');
    expect(dryRun.stdout).toMatch(/create\s+collection page/);
    expect(dryRun.stdout).toContain('No conflicts: ready to pull.');

    // By title: it arrives as an open set and is not shipped.
    const pulled = await cli(['pull', 'Dev', 'Add pages']);
    expect(pulled.stderr, outputOf(pulled)).toBe('');
    expect(pulled.code, outputOf(pulled)).toBe(0);
    const arrivedId = /Arrived as open change set (\S+)\./.exec(pulled.stdout)?.[1] ?? '';
    expect(await getSet(target, arrivedId)).toMatchObject({ status: 'open' });
    expect((await cli(['incoming', 'Dev'])).stdout).toContain(`pulled as ${arrivedId} (open)`);
    await ship(target, arrivedId);

    // Pulling it again is refused: the target holds it already.
    const again = await cli(['pull', 'Dev', schemaSet.id]);
    expect(again.code, outputOf(again)).toBe(2);
    expect(again.stdout).toContain(`Already pulled (change set ${arrivedId}, status shipped)`);
    expect(again.stderr).toContain('Nothing was pulled.');

    const entry = answerOf<{ id: string }>(
      await dev.post('/api/admin/content/page', { locale: 'en', data: { title: 'Hello' } }),
      201,
      'create entry',
    );
    const contentSetId = await shipEntrySet(dev, 'Hello page', entry.id);
    const shipped = await cli(['pull', 'Dev', contentSetId, '--ship']);
    expect(shipped.stderr, outputOf(shipped)).toBe('');
    expect(shipped, outputOf(shipped)).toMatchObject({ code: 0 });
    expect(shipped.stdout).toMatch(/added\s+publish page/);
    expect(shipped.stdout).toMatch(/Shipped as snapshot \d+\./);
    const onTarget = answerOf<Entry>(
      await target.get(`/api/admin/content/page/${entry.id}?locale=en`),
      200,
      'entry on target',
    );
    expect(onTarget.data).toEqual({ title: 'Hello' });

    // The target publishes its own title, dev ships another: a conflict (exit 2) until it is overwritten.
    const edited = await retitle(target, entry.id, 'Target title');
    answerOf(
      await target.post(`/api/admin/content/page/${entry.id}/publish`, {
        locales: ['en'],
        expectedVersion: edited.version,
      }),
      200,
      'publish on target',
    );
    await retitle(dev, entry.id, 'Dev title');
    const laterSetId = await shipEntrySet(dev, 'Retitle', entry.id);

    const conflicted = await cli(['pull', 'Dev', laterSetId, '--dry-run']);
    expect(conflicted.code, outputOf(conflicted)).toBe(2);
    expect(conflicted.stdout).toMatch(
      /conflict\s+publish page .*the published content here is not what the upstream had before this set/,
    );
    expect(conflicted.stdout).toContain('title: "Target title" -> "Dev title"');
    expect(conflicted.stdout).toContain(`  ${entry.id}/en`);
    const refused = await cli(['pull', 'Dev', laterSetId]);
    expect(refused.code, outputOf(refused)).toBe(2);
    expect(refused.stderr).toContain('Nothing was pulled.');

    const overwritten = await cli(['pull', 'Dev', laterSetId, '--overwrite', `${entry.id}/en`, '--ship']);
    expect(overwritten.stderr, outputOf(overwritten)).toBe('');
    expect(overwritten.code, outputOf(overwritten)).toBe(0);
    expect(overwritten.stdout).toMatch(/overwrite\s+publish page/);
    const final = answerOf<Entry>(
      await target.get(`/api/admin/content/page/${entry.id}?locale=en`),
      200,
      'entry after overwrite',
    );
    expect(final.data).toEqual({ title: 'Dev title' });

    // The target relabels the content type; dev's next set needs dev's version of it: a conflict until the
    // upstream's version is chosen.
    const model = answerOf<{ definition: Record<string, unknown>; version: number }>(
      await target.get(`/api/admin/models/${modelId}`),
      200,
      'model on target',
    );
    answerOf(
      await target.put(`/api/admin/models/${modelId}`, {
        definition: { ...model.definition, label: 'Pages here' },
        expectedVersion: model.version,
      }),
      200,
      'relabel model on target',
    );
    await retitle(dev, entry.id, 'Third title');
    const thirdSetId = await shipEntrySet(dev, 'Third', entry.id);
    const differs = await cli(['pull', 'Dev', thirdSetId, '--dry-run']);
    expect(differs.code, outputOf(differs)).toBe(2);
    expect(differs.stdout).toMatch(
      /conflict\s+collection page, needed by this set's entries: it differs here/,
    );
    expect(differs.stdout).toContain('label: "Pages here" here, "Page" upstream');
    expect(differs.stdout).toContain(`page "Third title" ${entry.id}/en`);
    const chosen = await cli(['pull', 'Dev', thirdSetId, '--use-upstream', 'page', '--ship']);
    expect(chosen.stderr, outputOf(chosen)).toBe('');
    expect(chosen.code, outputOf(chosen)).toBe(0);
    expect(chosen.stdout).toMatch(/overwrite\s+collection page, needed by this set's entries/);
    const relabeled = answerOf<{ definition: { label: string } }>(
      await target.get(`/api/admin/models/${modelId}`),
      200,
      'model after pull',
    );
    expect(relabeled.definition.label).toBe('Page');
  });
});
