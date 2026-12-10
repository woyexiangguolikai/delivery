/* Issue #30 复审修复的回归测试（ops/stage 下的 shell 脚本 + 演练临时目录）。
 *
 * 覆盖三件容易「看起来通过了」的事：
 *   1. 连接串里的密码是否进了子进程的 argv（`ps -ef` 就能看到，审计系统还会留存）；
 *   2. 密钥扫描分不清「没命中」和「没扫成」（grep 不在、npm 连不上都曾退出 0）；
 *   3. 演练的临时目录说删了、其实没删。
 *
 * 做法：给 pg_dump / psql / sudo / grep / npm 放假替身，把它们的 argv 与 stdin
 * 原样记下来再断言 —— 不靠读源码猜，只看进程真正收到了什么。
 *
 *   npm run test:stage-ops
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createWorkspace, disposeWorkspace } from '../scripts/drill-workspace.ts';

const CHECKS: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, cond: boolean, detail = ''): boolean {
  CHECKS.push({ name, ok: !!cond, detail: cond ? '' : detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + detail}`);
  return !!cond;
}
function eq(name: string, want: unknown, got: unknown): boolean {
  const ok = JSON.stringify(want) === JSON.stringify(got);
  return check(name, ok, `预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const REPO = path.resolve(SERVER, '..');
const IS_WIN = process.platform === 'win32';

/** bash 拿的是 Windows 路径会踩反斜杠转义，统一换成 / */
const posix = (p: string) => p.replace(/\\/g, '/');

const work: string[] = [];
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  work.push(d);
  return d;
}

/** 测试用口令：名字里带 canary，仓库里的密钥扫描会按约定排除它 */
const PW = 'not_a_secret_test_canary_pw_0123456789';
/** 连接串在运行时拼出来：源码里不留「user:pass@host」的完整形态，免得被自家扫描器报成命中 */
const PG_URL = 'postgres://dsh_app:' + PW + '@127.0.0.1:5432/dsh_stage';

interface RunResult { code: number; out: string; err: string }

/** bash 的绝对路径：窄 PATH 用例里不能再靠 PATH 找 bash 自己 */
let BASH_BIN = 'bash';

function runBash(args: string[], opts: { cwd?: string; env?: Record<string, string>; timeout?: number } = {}) {
  return new Promise<RunResult>(resolve => {
    const p = spawn(BASH_BIN, args, {
      cwd: opts.cwd ?? REPO,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let out = '', err = '';
    p.stdout!.on('data', d => { out += d; });
    p.stderr!.on('data', d => { err += d; });
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, opts.timeout ?? 60000);
    p.on('error', e => { clearTimeout(timer); resolve({ code: -2, out, err: String(e) }); });
    p.on('exit', code => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
  });
}

function writeStub(dir: string, name: string, body: string) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body, 'utf8');
  fs.chmodSync(p, 0o755);
  return p;
}

/** 取某个命令的真实绝对路径（用于在窄 PATH 里转发） */
async function which(cmd: string): Promise<string> {
  const r = await runBash(['-c', `command -v ${cmd}`]);
  return r.out.trim();
}

async function main() {
  /* bash 的绝对路径先钉住：后面的「窄 PATH」用例里 PATH 里没有 bash。
     MSYS 下 `command -v bash` 给的是 /usr/bin/bash，Node 在 Windows 上 exec 不了，
     需要用 cygpath 换成 C:\... 形式。 */
  {
    const r = await runBash(['-c', 'command -v bash']);
    const raw = r.out.trim();
    if (raw) {
      const w = await runBash(['-c', `if command -v cygpath >/dev/null 2>&1; then cygpath -w '${raw}'; else printf '%s' '${raw}'; fi`]);
      BASH_BIN = w.out.trim() || raw;
    }
    check('0.1 找到可执行的 bash（这些脚本的验证依赖它）',
      !!BASH_BIN && fs.existsSync(BASH_BIN), `${raw} → ${BASH_BIN}`);
  }

  /* =========================================================================
   * 一、stage-backup.sh：密码不进 argv，但备份逻辑照常工作
   * ========================================================================= */
  console.log('\n=== 一、备份脚本：argv 里没有口令 ===');
  const b = tmp('dsh-ops-backup-');
  const bBin = path.join(b, 'bin');
  fs.mkdirSync(bBin, { recursive: true });
  const bArgv = path.join(b, 'argv.log');

  writeStub(bBin, 'pg_dump', `#!/bin/sh
{
  echo "ARGV: $*"
  echo "ENV: PGDATABASE=\${PGDATABASE:-} PGHOST=\${PGHOST:-} PGPORT=\${PGPORT:-} PGUSER=\${PGUSER:-}"
  echo "PGPASSFILE: \${PGPASSFILE:-<none>}"
  if [ -n "\${PGPASSFILE:-}" ] && [ -f "$PGPASSFILE" ]; then
    echo "PASSMODE: $(stat -c %a "$PGPASSFILE" 2>/dev/null || echo unknown)"
    echo "PASSHAS: $(grep -c 'not_a_secret_test_canary' "$PGPASSFILE" 2>/dev/null || echo 0)"
  fi
} >> "$ARGV_LOG"
out=""
for a in "$@"; do case "$a" in --file=*) out="\${a#--file=}";; esac; done
[ -n "$out" ] && printf 'FAKE-DUMP' > "$out"
exit 0
`);

  writeStub(bBin, 'psql', `#!/bin/sh
{ echo "ARGV: $*"; echo "ENV: PGDATABASE=\${PGDATABASE:-}"; } >> "$ARGV_LOG"
printf 'orders 3\\npayments 3\\nrefunds 1\\nafter_sales 1\\nafter_sales_refunds 1\\ntasks 3\\n'
exit 0
`);

  const bEnvFile = path.join(b, 'env');
  fs.writeFileSync(bEnvFile, [
    'NODE_ENV=production',
    'DEMO_OPS=',
    'HOST=127.0.0.1',
    'PORT=5178',
    `DATABASE_URL=${PG_URL}`,
    `MOCK_REFUND_STORE=${posix(path.join(b, 'refunds', 'mock-refunds.json'))}`,
    ''
  ].join('\n'), 'utf8');

  const backupRoot = path.join(b, 'backups');
  const backupRun = await runBash([posix(path.join(REPO, 'ops/stage/stage-backup.sh'))], {
    env: {
      ENV_FILE: posix(bEnvFile),
      BACKUP_ROOT: posix(backupRoot),
      ARGV_LOG: posix(bArgv),
      PATH: `${posix(bBin)}:${process.env.PATH}`
    },
    timeout: 90000
  });
  eq('1.1 备份脚本退出 0', 0, backupRun.code);
  check('1.2 备份脚本正常输出完成信息', /\[stage\] 完成/.test(backupRun.out), backupRun.out.slice(-300));

  const argvText = fs.existsSync(bArgv) ? fs.readFileSync(bArgv, 'utf8') : '';
  const argvLines = argvText.split('\n').filter(l => l.startsWith('ARGV:'));
  check('1.3 确实调用过 pg_dump 与 psql（不是空跑）',
    argvLines.some(l => /--format=custom/.test(l)) && argvLines.some(l => /-c/.test(l)),
    argvText.slice(0, 400));

  const leaks = argvLines.filter(l => l.includes(PW) || l.includes('not_a_secret_test_canary'));
  eq('1.4 子进程 argv 里没有测试密码', [], leaks);

  const urlLeaks = argvLines.filter(l => /postgres(ql)?:\/\//.test(l));
  eq('1.5 子进程 argv 里没有完整连接串', [], urlLeaks);

  const dbnameArgs = argvLines.filter(l => /(^|\s)(-d|--dbname)[=\s]/.test(l));
  eq('1.6 pg_dump/psql 没有收到 -d/--dbname（连接参数走环境变量）', [], dbnameArgs);

  check('1.7 连接参数确实通过环境变量到达 pg_dump（PGDATABASE/PGHOST/PGUSER）',
    /PGDATABASE=dsh_stage PGHOST=127\.0\.0\.1 PGPORT=5432 PGUSER=dsh_app/.test(argvText),
    argvText.slice(0, 400));

  check('1.8 pg_dump 运行期间 PGPASSFILE 存在且包含口令（证明密码确实走了文件）',
    /PASSHAS: 1/.test(argvText), argvText.slice(0, 600));

  if (!IS_WIN) {
    check('1.9 PGPASSFILE 权限是 0600', /PASSMODE: 600/.test(argvText), argvText.slice(0, 600));
  } else {
    // NTFS 上 chmod 是空操作，stat 恒为 644；这条只能在 POSIX 上判，别在这里假装通过
    console.log('SKIP  1.9 PGPASSFILE 权限 0600 —— Windows 上 chmod 不生效，需在 POSIX 上验证');
  }

  const passfilePath = (argvText.match(/PGPASSFILE: (\S+)/) || [])[1] || '';
  check('1.10 脚本退出后 PGPASSFILE 已删除',
    !!passfilePath && !fs.existsSync(passfilePath), `残留 ${passfilePath}`);
  if (passfilePath) {
    check('1.11 临时凭据目录也一并删除', !fs.existsSync(path.dirname(passfilePath)),
      `残留 ${path.dirname(passfilePath)}`);
  }

  const dirs = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : [];
  const one = dirs[0] ? path.join(backupRoot, dirs[0]) : '';
  check('1.12 备份目录里 db.dump / counts.txt / sha256.txt 都在',
    !!one && ['db.dump', 'counts.txt', 'sha256.txt'].every(f => fs.existsSync(path.join(one, f))),
    dirs.join(','));
  const counts = one && fs.existsSync(path.join(one, 'counts.txt'))
    ? fs.readFileSync(path.join(one, 'counts.txt'), 'utf8').trim().split('\n').length : 0;
  eq('1.13 计数清单是 psql 的真实输出（6 行）', 6, counts);

  /* 再验一次「不覆盖」：同一秒内重复跑不该覆盖已有目录（放在同一秒里才有意义，
     跨秒会自然生成新目录，所以这里只断言「不会覆盖已有内容」） */
  const before1 = one ? fs.readFileSync(path.join(one, 'db.dump'), 'utf8') : '';
  await runBash([posix(path.join(REPO, 'ops/stage/stage-backup.sh'))], {
    env: {
      ENV_FILE: posix(bEnvFile), BACKUP_ROOT: posix(backupRoot), ARGV_LOG: posix(bArgv),
      PATH: `${posix(bBin)}:${process.env.PATH}`
    },
    timeout: 90000
  });
  check('1.14 重复备份不会覆盖已有备份内容',
    !!one && fs.readFileSync(path.join(one, 'db.dump'), 'utf8') === before1, one);

  /* =========================================================================
   * 二、pg-init.sh：密码只走 stdin，不进 psql 的 -c
   * ========================================================================= */
  console.log('\n=== 二、初始化脚本：密码只走 stdin ===');
  const p = tmp('dsh-ops-pginit-');
  const pBin = path.join(p, 'bin');
  fs.mkdirSync(pBin, { recursive: true });
  const pLog = path.join(p, 'calls.log');

  writeStub(pBin, 'sudo', `#!/bin/sh
# 剥掉 "-u postgres"，其余原样执行
shift 2
exec "$@"
`);
  writeStub(pBin, 'psql', `#!/bin/sh
{ echo "ARGV: $*"; } >> "$CALL_LOG"
if [ ! -t 0 ]; then
  stdin="$(cat)"
  [ -n "$stdin" ] && { echo "STDIN: $stdin"; } >> "$CALL_LOG"
fi
case "$*" in
  *"from pg_roles"*) [ "\${ROLE_EXISTS:-0}" = "1" ] && echo 1 ;;
  *"from pg_database"*) [ "\${DB_EXISTS:-0}" = "1" ] && echo 1 ;;
esac
exit 0
`);

  const pwFile = path.join(p, 'pw.txt');
  fs.writeFileSync(pwFile, PW + '\n', 'utf8');
  const initBase = {
    PATH: `${posix(pBin)}:${process.env.PATH}`,
    CALL_LOG: posix(pLog),
    PG_APP_PASSWORD: '',
    PG_APP_PASSWORD_FILE: ''
  };

  const initCreate = await runBash([posix(path.join(REPO, 'ops/stage/pg-init.sh')), 'dsh_stage', 'dsh_app'], {
    env: { ...initBase, PG_APP_PASSWORD_FILE: posix(pwFile), ROLE_EXISTS: '0', DB_EXISTS: '0' },
    timeout: 60000
  });
  eq('2.1 建角色 + 建库路径退出 0', 0, initCreate.code);
  check('2.2 走了「创建角色」分支', /创建角色 dsh_app/.test(initCreate.out), initCreate.out);
  check('2.3 走了「创建数据库」分支', /创建数据库 dsh_stage/.test(initCreate.out), initCreate.out);

  const initLog = fs.existsSync(pLog) ? fs.readFileSync(pLog, 'utf8') : '';
  const initArgv = initLog.split('\n').filter(l => l.startsWith('ARGV:'));
  const initStdin = initLog.split('\n').filter(l => l.startsWith('STDIN:'));
  eq('2.4 psql 的 argv 里没有密码', [], initArgv.filter(l => l.includes(PW)));
  check('2.5 psql 的 argv 里没有 -c（SQL 不走命令行参数）',
    !initArgv.some(l => /(^|\s)-c(\s|$)/.test(l)), initArgv.join(' | ').slice(0, 300));
  check('2.6 密码确实通过 stdin 送到了 psql（建角色语句）',
    initStdin.some(l => l.includes(`create role dsh_app login password '${PW}'`)),
    initStdin.join(' | ').slice(0, 300));
  check('2.7 权限收紧语句也走 stdin',
    initStdin.some(l => /revoke all on schema public from public/.test(l)),
    initStdin.join(' | ').slice(0, 300));

  fs.writeFileSync(pLog, '', 'utf8');
  const initUpdate = await runBash([posix(path.join(REPO, 'ops/stage/pg-init.sh')), 'dsh_stage', 'dsh_app'], {
    env: { ...initBase, PG_APP_PASSWORD_FILE: posix(pwFile), ROLE_EXISTS: '1', DB_EXISTS: '1' },
    timeout: 60000
  });
  eq('2.8 角色/库已存在时退出 0', 0, initUpdate.code);
  check('2.9 走了「仅更新密码」分支', /仅更新密码/.test(initUpdate.out), initUpdate.out);
  check('2.10 已存在时跳过建库', /跳过创建/.test(initUpdate.out), initUpdate.out);
  const updLog = fs.readFileSync(pLog, 'utf8');
  eq('2.11 更新密码路径的 argv 也没有密码', [],
    updLog.split('\n').filter(l => l.startsWith('ARGV:') && l.includes(PW)));
  check('2.12 更新密码语句走 stdin',
    updLog.includes(`alter role dsh_app password '${PW}'`), updLog.slice(0, 300));

  const shortPw = path.join(p, 'short.txt');
  fs.writeFileSync(shortPw, 'short\n', 'utf8');
  const initShort = await runBash([posix(path.join(REPO, 'ops/stage/pg-init.sh'))], {
    env: { ...initBase, PG_APP_PASSWORD_FILE: posix(shortPw), ROLE_EXISTS: '0', DB_EXISTS: '0' },
    timeout: 60000
  });
  eq('2.13 密码少于 16 位 → 退出 2', 2, initShort.code);
  check('2.14 并说明拒绝原因', /少于 16 位/.test(initShort.err), initShort.err);

  const initNoSrc = await runBash([posix(path.join(REPO, 'ops/stage/pg-init.sh'))], {
    env: { ...initBase, ROLE_EXISTS: '0', DB_EXISTS: '0' },
    timeout: 60000
  });
  eq('2.15 没有密码来源且非交互 → 退出 2（不会挂起等输入）', 2, initNoSrc.code);
  check('2.16 并给出可操作提示', /PG_APP_PASSWORD_FILE/.test(initNoSrc.err), initNoSrc.err);

  /* =========================================================================
   * 三、scan-secrets.sh：分清「没命中」与「没扫成」
   * ========================================================================= */
  console.log('\n=== 三、密钥扫描：没命中 ≠ 没扫成 ===');

  /** 复制一份 ops/stage 到临时工作区，ROOT 就是临时目录，不会污染仓库 */
  function scanWorkspace(withHit: boolean): string {
    const root = tmp('dsh-ops-scan-');
    fs.mkdirSync(path.join(root, 'ops', 'stage'), { recursive: true });
    fs.mkdirSync(path.join(root, 'server'), { recursive: true });
    for (const f of ['scan-secrets.sh', 'stage-tmp.sh', 'summarize-audit.mjs']) {
      fs.copyFileSync(path.join(REPO, 'ops/stage', f), path.join(root, 'ops', 'stage', f));
    }
    fs.writeFileSync(path.join(root, 'clean.txt'), 'nothing to see here\n', 'utf8');
    if (withHit) {
      // 故意留一处「带密码的连接串」当命中样本；同样在运行时拼接，避免源码里出现完整形态
      fs.writeFileSync(path.join(root, 'leak.txt'),
        'DATABASE_URL=postgres://u:' + 'hunter2hunter2' + '@127.0.0.1:5432/x\n', 'utf8');
    }
    return root;
  }

  // 3.1 正常：无命中 + 审计无漏洞
  {
    const root = scanWorkspace(false);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    writeStub(bin, 'npm', `#!/bin/sh
echo '{"auditReportVersion":2,"vulnerabilities":{},"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}}}'
exit 0
`);
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: `${posix(bin)}:${process.env.PATH}` }, timeout: 120000
    });
    eq('3.1 干净工作区：退出 0', 0, r.code);
    check('3.2 明确说「未发现疑似密钥」', /未发现疑似密钥/.test(r.out), r.out);
    check('3.3 明确说审计通过', /生产依赖无已知漏洞/.test(r.out), r.out);
  }

  // 3.4 有命中：退出 3，不能报通过
  {
    const root = scanWorkspace(true);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    writeStub(bin, 'npm', `#!/bin/sh
echo '{"metadata":{"vulnerabilities":{"total":0}}}'
exit 0
`);
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: `${posix(bin)}:${process.env.PATH}` }, timeout: 120000
    });
    eq('3.4 有疑似密钥：退出 3', 3, r.code);
    check('3.5 报出命中数量', /发现 1 处疑似密钥/.test(r.err + r.out), r.out + r.err);
  }

  // 3.6 grep 不可用：BLOCKED + 4
  {
    const root = scanWorkspace(false);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    // 窄 PATH：只留脚本真正需要的外部命令，唯独没有 grep
    for (const cmd of ['dirname', 'mktemp', 'rm', 'head', 'tr', 'node']) {
      const real = await which(cmd);
      if (!real) { check(`3.6 准备窄 PATH 失败：找不到 ${cmd}`, false, cmd); break; }
      writeStub(bin, cmd, `#!/bin/sh\nexec "${real}" "$@"\n`);
    }
    writeStub(bin, 'npm', `#!/bin/sh
echo '{"metadata":{"vulnerabilities":{"total":0}}}'
exit 0
`);
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: posix(bin) }, timeout: 60000
    });
    eq('3.6 grep 不可用：退出 4（BLOCKED）', 4, r.code);
    check('3.7 明说 BLOCKED 且点名 grep', /BLOCKED/.test(r.err) && /grep/.test(r.err), r.err);
    check('3.8 没有报「未发现疑似密钥」', !/未发现疑似密钥/.test(r.out), r.out);
  }

  // 3.9 grep 运行失败（退出码 2）：BLOCKED + 4
  {
    const root = scanWorkspace(false);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    writeStub(bin, 'grep', `#!/bin/sh
echo "grep: 读取失败（模拟）" >&2
exit 2
`);
    writeStub(bin, 'npm', `#!/bin/sh
echo '{"metadata":{"vulnerabilities":{"total":0}}}'
exit 0
`);
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: `${posix(bin)}:${process.env.PATH}` }, timeout: 60000
    });
    eq('3.9 grep 退出 2：脚本退出 4（BLOCKED）', 4, r.code);
    check('3.10 诊断里带上 grep 的退出码', /退出码 2/.test(r.err), r.err);
    check('3.11 没有报「未发现疑似密钥」', !/未发现疑似密钥/.test(r.out), r.out);
  }

  // 3.12 npm audit 命令本身失败：BLOCKED + 4
  {
    const root = scanWorkspace(false);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    writeStub(bin, 'npm', `#!/bin/sh
echo "npm ERR! network" >&2
exit 2
`);
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: `${posix(bin)}:${process.env.PATH}` }, timeout: 60000
    });
    eq('3.12 npm audit 失败：退出 4（BLOCKED）', 4, r.code);
    check('3.13 诊断里点名 npm audit', /npm audit 执行失败/.test(r.err), r.err);
  }

  // 3.14 审计结果不可解析：BLOCKED + 4
  {
    const root = scanWorkspace(false);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    writeStub(bin, 'npm', `#!/bin/sh
echo 'not json at all'
exit 0
`);
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: `${posix(bin)}:${process.env.PATH}` }, timeout: 60000
    });
    eq('3.14 审计结果不可解析：退出 4（BLOCKED）', 4, r.code);
    check('3.15 诊断里说明不可解析', /不可解析|无法解析/.test(r.err), r.err);
  }

  // 3.16 npm 不存在：BLOCKED + 4（没审 ≠ 无漏洞）
  {
    const root = scanWorkspace(false);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const cmd of ['dirname', 'mktemp', 'rm', 'head', 'tr', 'grep', 'node']) {
      const real = await which(cmd);
      if (!real) { check(`3.16 准备窄 PATH 失败：找不到 ${cmd}`, false, cmd); break; }
      writeStub(bin, cmd, `#!/bin/sh\nexec "${real}" "$@"\n`);
    }
    const r = await runBash([posix(path.join(root, 'ops/stage/scan-secrets.sh'))], {
      env: { PATH: posix(bin) }, timeout: 60000
    });
    eq('3.16 npm 不可用：退出 4（BLOCKED）', 4, r.code);
    check('3.17 明说没审不等于无漏洞', /没审 ≠ 无漏洞/.test(r.err), r.err);
  }

  /* =========================================================================
   * 四、演练临时目录：默认清理、--out-dir 留存、清理失败要报
   * ========================================================================= */
  console.log('\n=== 四、演练临时目录 ===');

  // 4.1 工作区模块：正常删除
  {
    const d = createWorkspace('dsh-drill-unit-');
    check('4.1 工作区建出来后存在', fs.existsSync(d), d);
    const r = await disposeWorkspace(d);
    check('4.2 disposeWorkspace 删除成功并复查', r.ok && !fs.existsSync(d), JSON.stringify(r));
  }

  // 4.3 工作区模块：删不掉必须返回失败（不能静默）
  {
    const d = createWorkspace('dsh-drill-unit-fail-');
    const r = await disposeWorkspace(d, { rm: () => { throw new Error('EBUSY: 资源被占用'); }, retries: 2, delayMs: 10 });
    check('4.3 删除失败时返回 ok=false', !r.ok, JSON.stringify(r));
    check('4.4 失败原因带得出来', /EBUSY/.test(r.error || ''), r.error || '');
    fs.rmSync(d, { recursive: true, force: true });
  }

  // 4.5 端到端：跑一次完整演练，确认临时目录真的被删了、报告只在 --out-dir 里
  {
    const outDir = path.join(tmp('dsh-drill-out-'), 'report');
    const r = await new Promise<RunResult>(resolve => {
      const p = spawn(process.execPath,
        ['--import', 'tsx', 'scripts/stage-drill.ts', '--out-dir', outDir],
        { cwd: SERVER, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '', err = '';
      p.stdout!.on('data', d => { out += d; });
      p.stderr!.on('data', d => { err += d; });
      const timer = setTimeout(() => { try { p.kill(); } catch {} }, 300000);
      p.on('exit', code => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
    });
    eq('4.5 演练（--out-dir）退出 0', 0, r.code);
    check('4.6 演练判据 13/13', /13\/13 通过/.test(r.out), r.out.slice(-500));
    check('4.7 T13 临时目录已清理 判据通过', /PASS {2}T13/.test(r.out), r.out.slice(-800));

    const tmpLine = (r.out.match(/\[drill\] 临时目录 (\S+)/) || [])[1] || '';
    check('4.8 打印出来的临时目录在进程结束后确实不存在',
      !!tmpLine && !fs.existsSync(tmpLine), `残留 ${tmpLine}`);

    const reportPath = path.join(outDir, 'drill-report.json');
    check('4.9 --out-dir 里生成了 drill-report.json', fs.existsSync(reportPath), outDir);
    if (fs.existsSync(reportPath)) {
      const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      check('4.10 报告里 13 项判据全为 ok', Array.isArray(rep.checks) && rep.checks.length === 13 && rep.checks.every((c: any) => c.ok),
        JSON.stringify(rep.checks?.filter((c: any) => !c.ok)));
      check('4.11 报告里 kept=false（默认语义就是删）', rep.kept === false, String(rep.kept));
    }
    check('4.12 --out-dir 里同时留了走查摘要', fs.existsSync(path.join(outDir, 'scenario.json')), outDir);
  }

  /* ---------------- 汇总 ---------------- */
  const failed = CHECKS.filter(c => !c.ok);
  console.log(`\n${CHECKS.length - failed.length}/${CHECKS.length} 通过`);
  if (failed.length) {
    console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));
  }
  process.exitCode = failed.length ? 1 : 0;
}

main()
  .catch(e => {
    console.error('\n[致命] 测试中断：', e);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const d of work) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 句柄可能未释放 */ }
    }
  });
