// Photos and papers. Every private file is encrypted on disk and readable only by its owner
// (and, for shop papers, the approving team). Only copies made for a listed product are public.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { customer, seller } from './auth.ts';
import type { Ctx, Routes } from './context.ts';
import type { Tx } from './db.ts';
import { bad, Fail, limit, missing } from './lib/http.ts';
import { open, seal } from './lib/secure.ts';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
export const isJpeg = (b: Buffer) => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
export const isPng = (b: Buffer) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47;

export async function saveFile(ctx: Ctx, tx: Tx, owner: string, name: string, data: Buffer) {
  if (!NAME.test(name)) throw bad('That file name is not allowed.');
  if (!Buffer.isBuffer(data) || !isJpeg(data)) throw bad('Send a JPEG photo.');
  const hidden = owner !== 'public';
  await tx.q(
    `insert into files (owner, name, size, mime, encrypted) values ($1,$2,$3,'image/jpeg',$4)
     on conflict (owner, name) do update set size = excluded.size, created_at = now()`,
    [owner, name, data.length, hidden],
  );
  await ctx.files.put(`${owner}/${name}`, hidden ? seal(ctx.config.dataKey, data) : data);
}

export async function loadFile(ctx: Ctx, tx: Tx, owner: string, name: string): Promise<Buffer | null> {
  const f = await tx.one<{ encrypted: boolean }>('select encrypted from files where owner = $1 and name = $2', [owner, name]);
  if (!f) return null;
  const data = await ctx.files.get(`${owner}/${name}`);
  return data && (f.encrypted ? open(ctx.config.dataKey, data) : data);
}

export function sendJpeg(reply: FastifyReply, data: Buffer) {
  return reply.header('cache-control', 'private, max-age=3600').header('x-content-type-options', 'nosniff').type('image/jpeg').send(data);
}

export const fileRoutes: Routes = (app, ctx) => {
  const routes = (base: string, ownerOf: (req: FastifyRequest) => Promise<string>) => {
    app.put(`${base}/:name`, { bodyLimit: 6 * 1024 * 1024 }, async (req, reply) => {
      const owner = await ownerOf(req);
      await limit(ctx.db, `upload:${owner}`, 200, 3600);
      const { name } = req.params as { name: string };
      // A ceiling for one account, so photos cannot fill the disk.
      const kept = await ctx.db.one<{ n: number }>('select count(*)::int as n from files where owner = $1 and name <> $2', [owner, name]);
      if (kept!.n >= (owner.startsWith('shop:') ? 20_000 : 500)) throw new Fail(409, 'You have stored as many photos as allowed. Contact Ayodhya Telecom.');
      await saveFile(ctx, ctx.db, owner, name, req.body as Buffer);
      return reply.code(200).send();
    });
    app.get(`${base}/:name`, async (req, reply) => {
      const owner = await ownerOf(req);
      const data = await loadFile(ctx, ctx.db, owner, (req.params as { name: string }).name);
      if (!data) throw missing('This photo was not found.');
      return sendJpeg(reply, data);
    });
  };
  routes('/vendor/files', async (req) => `shop:${(await seller(ctx, req, { anyState: true })).shopId}`);
  routes('/files', async (req) => `user:${(await customer(ctx, req)).userId}`);
};
