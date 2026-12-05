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
/* 迁移清单的位置。发布包与测试可以指到别处；默认仍是 server/migrations。
   注意：指到空目录/不存在的目录会让启动检查直接拒绝启动 —— 这不是绕过开关。 */
export const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR
  ? path.resolve(process.env.MIGRATIONS_DIR)
  : path.join(SERVER_ROOT, 'migrations');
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

/* ---------------- 运行模式与浏览器来源 ---------------- */

export const NODE_ENV = (process.env.NODE_ENV || 'development').trim();
export const IS_PROD = NODE_ENV === 'production';

/**
 * 本机演示模式的开关。默认没有这个环境变量 —— 也就是说
 * 不显式设置就等于关闭：演示控制台、演示总览、改价、暂停营业全部不可用。
 */
export const DEMO_OPS = (process.env.DEMO_OPS || '').trim();

/**
 * 允许跨域访问 API 的来源（精确匹配，逗号分隔）。
 * 例如 CORS_ORIGINS=http://127.0.0.1:5178,http://localhost:3000
 */
export const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

/**
 * 是否放行任意回环来源（http://127.0.0.1:<任意端口> / http://localhost:<任意端口>）。
 * 页面测试的静态服务端口是随机的，靠这条才不用每跑一次就改配置。
 * 生产模式下一律不放行 —— 除非显式写进 CORS_ORIGINS。
 */
export const ALLOW_LOOPBACK_ORIGIN = process.env.ALLOW_LOOPBACK_ORIGIN !== '0';
