import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { PromotionPlan, ShapioClient } from '@shapio/client';
import { describe, expect, it, vi } from 'vitest';
import { createShapioMcpServer } from '../server.js';

const PIN = `pin:${'b'.repeat(64)}`;

const planOf = (overwritten: boolean): PromotionPlan =>
  ({
    definitions: [],
    entries: [
      {
        entryId: 'e1',
        upstreamEntryId: 'e1',
        locale: 'en',
        status: 'conflict',
        reason: 'changedOnTarget',
        targetPin: PIN,
        overwrite: overwritten,
      },
    ],
    conflicts: overwritten ? 0 : 1,
    ok: overwritten,
  }) as unknown as PromotionPlan;

const fakeClient = () => {
  const dryRun = vi.fn(async (_id: string, body: { overwrite?: unknown[] }) =>
    planOf(body.overwrite !== undefined),
  );
  const pull = vi.fn(async () => ({ id: 'p1', status: 'queued' }));
  const client = {
    admin: {
      environments: {
        list: async () => [{ id: 'env-1', name: 'Staging' }],
        incoming: async () => ({ items: [], nextCursor: null }),
        dryRun,
      },
      promotions: { pull, get: async () => ({ id: 'p1', status: 'done', changeSetId: 'cs9' }) },
    },
  } as unknown as ShapioClient;
  return { client, dryRun, pull };
};

const connect = async (client: ShapioClient) => {
  const server = createShapioMcpServer(
    { baseUrl: 'http://cms.test', token: 't', allowShip: false, mediaRoot: process.cwd() },
    client,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  return mcp;
};

const textOf = (result: { content?: unknown }) =>
  JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? 'null') as Record<string, unknown>;

describe('pull tools', () => {
  it('offers the environment and pull tools without --allow-ship', async () => {
    const mcp = await connect(fakeClient().client);
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'environments_list',
        'environments_incoming',
        'change_sets_pull',
        'change_sets_pull_status',
      ]),
    );
  });

  it('only runs the dry run without confirm, and pulls nothing while conflicts remain', async () => {
    const { client, pull } = fakeClient();
    const mcp = await connect(client);
    const dry = textOf(
      await mcp.callTool({
        name: 'change_sets_pull',
        arguments: { environment: 'staging', changeSetId: 'up1', overwrite: [{ entryId: 'e1' }] },
      }),
    );
    expect(dry).toMatchObject({ pulled: false, plan: { ok: true } });
    const conflicted = textOf(
      await mcp.callTool({
        name: 'change_sets_pull',
        arguments: { environment: 'staging', changeSetId: 'up1', confirm: true },
      }),
    );
    expect(conflicted).toMatchObject({ pulled: false, plan: { ok: false, conflicts: 1 } });
    expect(pull).not.toHaveBeenCalled();
  });

  it('pulls nothing when a set here already holds the upstream set', async () => {
    const { client, dryRun, pull } = fakeClient();
    dryRun.mockResolvedValue({
      definitions: [],
      entries: [],
      conflicts: 0,
      ok: true,
      alreadyPulled: { changeSetId: 'cs1', status: 'open' },
    } as unknown as PromotionPlan);
    const mcp = await connect(client);
    const result = textOf(
      await mcp.callTool({
        name: 'change_sets_pull',
        arguments: {
          environment: 'staging',
          changeSetId: 'up1',
          overwrite: [{ entryId: 'e1' }],
          confirm: true,
        },
      }),
    );
    expect(result).toEqual({ pulled: false, alreadyPulled: { changeSetId: 'cs1', status: 'open' } });
    expect(pull).not.toHaveBeenCalled();
  });

  it('pulls with confirm, sending the overwrite with the pin from the plan', async () => {
    const { client, dryRun, pull } = fakeClient();
    const mcp = await connect(client);
    const result = textOf(
      await mcp.callTool({
        name: 'change_sets_pull',
        arguments: {
          environment: 'Staging',
          changeSetId: 'up1',
          overwrite: [{ entryId: 'e1', locale: 'en' }],
          confirm: true,
        },
      }),
    );
    const overwrite = [{ entryId: 'e1', locale: 'en', targetPin: PIN }];
    expect(dryRun.mock.calls.map((call) => call[1])).toEqual([
      { changeSetId: 'up1' },
      { changeSetId: 'up1', overwrite },
    ]);
    expect(pull).toHaveBeenCalledWith({ environmentId: 'env-1', changeSetId: 'up1', overwrite });
    expect(result).toMatchObject({ pulled: true, promotion: { id: 'p1' } });
  });

  it("takes the upstream's version of a differing content type the set's entries need", async () => {
    const { client, dryRun, pull } = fakeClient();
    const differing = {
      id: 'd1',
      apiKey: 'page',
      reason: 'definitionDiffers',
      dependency: true,
      targetPin: PIN,
      overwrite: false,
    };
    dryRun.mockImplementation(async (_id: string, body: { overwrite?: unknown[] }) => {
      const chosen = body.overwrite !== undefined;
      return {
        entries: [],
        definitions: [chosen ? { ...differing, reason: null, overwrite: true } : differing],
        conflicts: chosen ? 0 : 1,
        ok: chosen,
      } as unknown as PromotionPlan;
    });
    const mcp = await connect(client);
    const result = textOf(
      await mcp.callTool({
        name: 'change_sets_pull',
        arguments: { environment: 'staging', changeSetId: 'up1', useUpstream: ['page'], confirm: true },
      }),
    );
    expect(pull).toHaveBeenCalledWith({
      environmentId: 'env-1',
      changeSetId: 'up1',
      overwrite: [{ definitionId: 'd1', targetPin: PIN }],
    });
    expect(result).toMatchObject({ pulled: true });
    const refused = await mcp.callTool({
      name: 'change_sets_pull',
      arguments: { environment: 'staging', changeSetId: 'up1', useUpstream: ['post'] },
    });
    expect(refused.isError).toBe(true);
  });

  it('refuses an overwrite of an entry the set does not hold, and an unknown environment', async () => {
    const mcp = await connect(fakeClient().client);
    const badEntry = await mcp.callTool({
      name: 'change_sets_pull',
      arguments: { environment: 'staging', changeSetId: 'up1', overwrite: [{ entryId: 'nope' }] },
    });
    expect(badEntry.isError).toBe(true);
    const badEnvironment = await mcp.callTool({
      name: 'environments_incoming',
      arguments: { environment: 'production' },
    });
    const { error } = textOf(badEnvironment) as { error: { message: string } };
    expect(error.message).toContain('Known: Staging');
  });
});
