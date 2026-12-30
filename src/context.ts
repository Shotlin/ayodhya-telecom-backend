import type { FastifyInstance } from 'fastify';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import type { FileStore, Push, Sms } from './providers.ts';
import type { Ocr } from './ocr/engine.ts';

export type Ctx = {
  config: Config;
  db: Db;
  sms: Sms;
  push: Push;
  /** Calls to outside services go through this, so tests can stand in for them. */
  http: typeof fetch;
  log: (s: string) => void;
  files: FileStore;
  ocr: Ocr;
};
export type Routes = (app: FastifyInstance, ctx: Ctx) => void;
