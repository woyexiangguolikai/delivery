/* 运行配置：全部从环境变量读，默认值只服务本地验收。 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** server/ 目录 */
export const SERVER_ROOT = path.resolve(HERE, '..');
/** 仓库根目录 */
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

export const PUBLIC_DIR = path.join(SERVER_ROOT, 'public');
export const PROTOTYPE_DIR = path.join(REPO_ROOT, 'prototype');
export const MIGRATIONS_DIR = path.join(SERVER_ROOT, 'migrations');
export const SEED_DIR = path.join(SERVER_ROOT, 'seed');

/** PGlite 的数据目录（不设 DATABASE_URL 时生效） */
export const DATA_DIR = process.env.PGLITE_DIR
  ? path.resolve(process.env.PGLITE_DIR)
  : path.join(SERVER_ROOT, 'data', 'pg');

/** 设了 DATABASE_URL 就走真实 PostgreSQL，否则用 PGlite */
export const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
export const DRIVER: 'pg' | 'pglite' = DATABASE_URL ? 'pg' : 'pglite';

export const PORT = Number(process.env.PORT || 5178);
export const HOST = process.env.HOST || '127.0.0.1';

/** SERVE_STATIC=0 只开 API（页面测试另起静态服务，才能单独停掉 API） */
export const SERVE_STATIC = process.env.SERVE_STATIC !== '0';
