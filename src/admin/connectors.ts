// The keys of outside services, for the owner only. Values go in, only masked ones come out,
// and every change is written to the audit log by field name, never by value.
import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { admin } from '../auth.ts';
import type { Routes } from '../context.ts';
import { clear, connector, CONNECTOR_IDS, describe, noteTest, save, setEnabled, type ConnectorId } from '../connectors.ts';
import { audit, limit, missing, parse } from '../lib/http.ts';
import { mobileOk, phone10 } from '../lib/util.ts';
import { ola } from '../maps/ola.ts';
import { GatewayError, razorpay } from '../pay/razorpay.ts';
import { postCode } from '../providers.ts';

export const connectorRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const owner = (req: FastifyRequest) => admin(ctx, req, []);
  const idOf = (req: FastifyRequest) => {
    const id = (req.params as { id: string }).id as ConnectorId;
    if (!CONNECTOR_IDS.includes(id)) throw missing('There is no such connector.');
    return id;
  };

  app.get('/admin/connectors', async (req) => {
    await owner(req);
    const items = [];
    for (const id of CONNECTOR_IDS) items.push(await describe(ctx, id));
    return { items };
  });

  app.put('/admin/connectors/:id', async (req) => {
    const who = await owner(req);
    const id = idOf(req);
    const b = parse(z.object({ values: z.record(z.string().max(40), z.string().trim().max(8000)).default({}), settings: z.record(z.string().max(40), z.number()).default({}), enabled: z.boolean().optional() }), req.body);
    await db.tx(async (tx) => {
      const changed = await save(ctx, tx, id, b.values, b.settings, who.label);
      if (b.enabled !== undefined) await setEnabled(ctx, tx, id, b.enabled, who.label);
      await audit(tx, who.label, 'connector-set', id, { fields: changed, enabled: b.enabled }, null, req.ip);
    });
    return describe(ctx, id);
  });

  app.post('/admin/connectors/:id/enable', async (req) => {
    const who = await owner(req);
    const id = idOf(req);
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    await db.tx(async (tx) => {
      await setEnabled(ctx, tx, id, on, who.label);
      await audit(tx, who.label, on ? 'connector-on' : 'connector-off', id, {}, null, req.ip);
    });
    return describe(ctx, id);
  });

  // Forgets what was saved here, so the value in .env counts again.
  app.delete('/admin/connectors/:id', async (req) => {
    const who = await owner(req);
    const id = idOf(req);
    await db.tx(async (tx) => {
      await clear(ctx, tx, id);
      await audit(tx, who.label, 'connector-cleared', id, {}, null, req.ip);
    });
    return describe(ctx, id);
  });

  async function tryIt(id: ConnectorId, phone?: string): Promise<{ ok: boolean; note: string }> {
    const c = await connector(ctx, id);
    if (!c.ready) return { ok: false, note: 'A needed key is missing.' };
    if (id === 'razorpay') {
      const g = await razorpay(ctx);
      if (!g) return { ok: false, note: ctx.config.production ? 'The live server needs live keys.' : 'Online payment is turned off on this server.' };
      try {
        await g.call('GET', '/orders?count=1');
        return { ok: true, note: `Razorpay accepted the keys (${g.testMode ? 'test' : 'live'} mode).` };
      } catch (e) {
        if (!(e instanceof GatewayError)) throw e;
        return { ok: false, note: e.status === 401 ? 'Razorpay refused these keys.' : e.message };
      }
    }
    if (id === 'olamaps') {
      try {
        await ola(ctx, '/places/v1/reverse-geocode?latlng=26.79220,82.19980', { api: null, keep: 0, keyOverride: c.values.apiKey });
        return { ok: true, note: 'Ola Maps answered.' };
      } catch {
        return { ok: false, note: 'Ola Maps did not accept the key or could not be reached.' };
      }
    }
    if (id === 'sms') {
      if (!phone) return { ok: false, note: 'Send a phone number: testing sends one real message to it.' };
      try {
        await postCode(ctx, c.values.url, c.values.token, phone, '0000');
        return { ok: true, note: 'The gateway accepted a test message with the code 0000.' };
      } catch (e) {
        return { ok: false, note: (e as Error).message };
      }
    }
    return { ok: false, note: 'Push messages are not built yet, so there is nothing to test.' };
  }

  app.post('/admin/connectors/:id/test', async (req) => {
    const who = await owner(req);
    const id = idOf(req);
    const b = parse(z.object({ phone: z.string().max(20).transform(phone10).refine(mobileOk, 'Write a 10-digit phone number.').optional() }), req.body);
    await limit(db, `connector-test:${who.adminId}`, 20, 600);
    const out = await tryIt(id, b.phone);
    await noteTest(ctx, id, out.ok, out.note);
    await audit(db, who.label, 'connector-tested', id, { ok: out.ok }, null, req.ip);
    return { ...out, message: out.note };
  });
};
