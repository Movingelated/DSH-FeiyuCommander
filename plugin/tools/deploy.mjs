#!/usr/bin/env node
/**
 * tools/deploy.mjs —— 把「仓库版」同步到「运行中的位置」
 *
 * 背景：同一份东西有三份手工副本，没有任何同步。
 *   插件   repo → ~/.dsh/profiles/web/node_modules/@local/dsh-feiyu-commander/index.js
 *   skill  repo → ~/.dsh/skills/feiyu-commander/SKILL.md
 *   linter repo → <mod repo>/tools/lint-scar.mjs        （hook 跑的是那一份）
 *   lua    repo → <mod repo>/tools/lua-check.mjs
 * 改了仓库没同步时，所有检查都"看起来通过"，只是跑的还是旧代码。这个脚本让这件事立刻可见。
 *
 * 用法：
 *   node tools/deploy.mjs           只报告差异，不动文件（默认）
 *   node tools/deploy.mjs --apply   真的复制
 *   node tools/deploy.mjs --check   同默认，但给 CI / 收尾清单用（有差异 → exit 1）
 *   node tools/deploy.mjs --force   允许覆盖「live 有仓库没有的行」的文件（默认拒绝）
 *
 * 退出码：
 *   0  无差异；或 --apply 后全部同步成功
 *   1  有差异但没 --apply；或 live 有独有内容被拒；或源文件缺失
 *   2  部分成功：某对路径因为文件被占用（EBUSY/EPERM）没复制上，其余已同步
 *   64 参数用错
 *
 * 设计要点：
 *   - 相等与否**只由 sha256 决定**，mtime 只做展示（复制会保留源 mtime，避免假差异）
 *   - live 有仓库没有的行 → 默认拒绝覆盖，除非 --force（今天踩过：live 多 8 行，
 *     查下来是旧版本的同一段，可以覆盖，但这件事不能默认成立）
 *   - 插件是 Host 插件，进程启动时加载，复制完必须重启 DSH 才生效 —— 输出里必须喊出来
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 模组仓库的位置是机器相关的，不能写进仓库（脱敏体检会拦，而且换机器就错）。
// 解析顺序：环境变量 FEIYU_MOD_REPO → ~/.dsh/feiyu-mod-repo.txt → 报错。
//
// 为什么需要它：linter 和 lua-check 的正本在【模组仓库】的 tools/ 下
// （hook 跑的是那一份），本仓库里的是运行时副本。所以部署脚本必须知道
// 模组仓库在哪。
function resolveModRepo() {
  const env = process.env.FEIYU_MOD_REPO;
  if (env && fs.existsSync(env)) return env;
  const cfg = path.join(os.homedir(), '.dsh', 'feiyu-mod-repo.txt');
  try {
    const p = fs.readFileSync(cfg, 'utf8').trim();
    if (p && fs.existsSync(p)) return p;
  } catch {}
  console.error('找不到模组仓库。二选一：');
  console.error('  · 设环境变量 FEIYU_MOD_REPO=<模组仓库绝对路径>');
  console.error('  · 或把那个路径写进 ' + cfg);
  process.exit(2);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 项目根 = 从脚本位置往上第一个「含 plugin/index.js 的目录」。
//
// 为什么不能简单地 path.resolve(HERE, '..')：这个脚本会被放在不止一个位置
// （仓库的 tools/、以及模组仓库的 tools/ 那份副本），而上一层的名字并不总是
// 项目根。实测从模组仓库根跑时 REPO 算成模组仓库，于是 [1/4] 插件那一行
// 报「src 不存在」—— 一个看起来像「文件被移走」的假故障。
//
// 找不到就报清楚并退出，不要拿一个错的根继续跑。
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    try {
      if (fs.existsSync(path.join(dir, 'plugin', 'index.js'))) return dir;
    } catch {}
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

const REPO = findRepoRoot(HERE);
if (REPO === null) {
  console.error('找不到项目根：从 ' + HERE + ' 往上 8 层都没有 plugin/index.js。');
  console.error('这个脚本必须放在项目里（tools/ 或 plugin/tools/ 都行），不能单独拷出去用。');
  process.exit(2);
}
const HOME = os.homedir();

/** 唯一的驱动表。加一对路径 = 加一行，不要再去别处抄第三遍。 */
const MOD_REPO = resolveModRepo();

const TARGETS = [
  {
    id: 'plugin',
    name: '插件',
    src: 'plugin/index.js',
    dest: '~/.dsh/profiles/web/node_modules/@local/dsh-feiyu-commander/index.js',
    restart: true,
    why: 'Host 插件在 DSH 进程启动时加载，改文件不热更新',
  },
  {
    id: 'skill',
    name: 'skill',
    src: 'plugin/skill/SKILL.md',
    dest: '~/.dsh/skills/feiyu-commander/SKILL.md',
    restart: false,
    why: 'skill 正文每次 load 时读取',
  },
  {
    id: 'lint',
    name: 'linter',
    src: 'tools/lint-scar.mjs',
    dest: path.join(MOD_REPO, 'tools', 'lint-scar.mjs'),
    restart: false,
    why: 'hook 每次拉起新进程执行，复制即生效',
  },
  {
    id: 'lua',
    name: 'lua-check',
    src: 'tools/lua-check.mjs',
    dest: path.join(MOD_REPO, 'tools', 'lua-check.mjs'),
    restart: false,
    why: '同上，每次新进程执行',
  },
];

const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EROFS', 'EIO']);
const MAX_UNIQUE_SHOWN = 20;
const MAX_LINE_CHARS = 160;

// ─────────────────────────── 小工具 ───────────────────────────

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const red = c('31');
const green = c('32');
const yellow = c('33');
const dim = c('2');
const bold = c('1');

const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(HOME, p.slice(1)) : p);
const tilde = (p) => (p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p);
/** 展示用目标路径：表里写 ~ 的就按 ~ 显示，写绝对路径的按原生分隔符显示 */
const dispDest = (r) => (r.def.dest.startsWith('~') ? r.def.dest : tilde(path.normalize(r.destPath)));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const short = (h) => (h ? h.slice(0, 16) : '-');

function fmtTime(d) {
  if (!d) return '-';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const fmtSize = (n) => (n == null ? '-' : `${n} B`);

function parseArgs(argv) {
  const out = { mode: 'report', force: false, help: false };
  let apply = false;
  let check = false;
  for (const a of argv) {
    if (a === '--apply') apply = true;
    else if (a === '--check') check = true;
    else if (a === '--force') out.force = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else {
      console.error(`未知参数：${a}（--help 看用法）`);
      process.exit(64);
    }
  }
  if (apply && check) {
    console.error('--apply 与 --check 互斥：--check 是给 CI 的只读模式。');
    process.exit(64);
  }
  out.mode = apply ? 'apply' : check ? 'check' : 'report';
  return out;
}

function usage() {
  console.log(`大肥鱼 部署同步 —— 仓库 → 运行位置

  node tools/deploy.mjs            只报告差异，不动文件（默认）
  node tools/deploy.mjs --apply    真的复制
  node tools/deploy.mjs --check    有差异 → exit 1（给 CI / 收尾清单用）
  node tools/deploy.mjs --force    允许覆盖「live 有仓库没有的行」的文件

管的 ${TARGETS.length} 对路径：
${TARGETS.map((t) => `  ${t.id.padEnd(7)} ${t.src}  →  ${t.dest}`).join('\n')}

退出码：0 一致/已同步   1 有差异未同步 / live 有独有内容被拒   2 部分成功（文件被占用）

提示：插件是 Host 插件，进程启动时加载 —— 复制完必须重启 DSH。
     两边若是 junction / 硬链接（同一个文件），脚本报「一致（同一文件）」且绝不复制：
     copyFileSync 往同一 inode 上写会先把文件截断成 0 字节。`);
}

// ─────────────────────────── 探查 ───────────────────────────

function inspect(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return { path: p, exists: false };
  }
  if (!st.isFile()) return { path: p, exists: false, notFile: true };
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch (e) {
    return { path: p, exists: true, size: st.size, mtime: st.mtime, hash: null, readError: e.code || e.message };
  }
  return {
    path: p,
    exists: true,
    size: st.size,
    mtime: st.mtime,
    hash: sha256(buf),
    isText: !buf.includes(0),
    text: buf.includes(0) ? null : buf.toString('utf8'),
  };
}

/** 忽略行尾空白与纯空行；返回 live 独有的行（带 live 行号）、以及两侧新增/删除计数。 */
function lineDiff(srcRaw, destRaw) {
  // BOM 不是内容：live 带 BOM、仓库不带时，不该算成"live 独有的一行"
  const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  const bom = { src: srcRaw.charCodeAt(0) === 0xfeff, dest: destRaw.charCodeAt(0) === 0xfeff };
  const srcText = stripBom(srcRaw);
  const destText = stripBom(destRaw);
  const norm = (s) => s.replace(/\s+$/, '');
  const srcLines = srcText.split(/\r?\n/);
  const destLines = destText.split(/\r?\n/);

  const srcCount = new Map();
  for (const l of srcLines) {
    const k = norm(l);
    if (k) srcCount.set(k, (srcCount.get(k) || 0) + 1);
  }
  const destCount = new Map();
  for (const l of destLines) {
    const k = norm(l);
    if (k) destCount.set(k, (destCount.get(k) || 0) + 1);
  }

  const unique = [];
  const left = new Map(srcCount);
  for (let i = 0; i < destLines.length; i++) {
    const k = norm(destLines[i]);
    if (!k) continue;
    const n = left.get(k) || 0;
    if (n > 0) left.set(k, n - 1);
    else unique.push({ n: i + 1, text: destLines[i] });
  }

  let srcOnly = 0;
  const left2 = new Map(destCount);
  for (const l of srcLines) {
    const k = norm(l);
    if (!k) continue;
    const n = left2.get(k) || 0;
    if (n > 0) left2.set(k, n - 1);
    else srcOnly++;
  }

  return {
    srcLines: srcLines.length,
    destLines: destLines.length,
    unique, // live 独有（= destOnly）
    srcOnly, // 仓库独有（= 新增）
    bom,
  };
}

function plan(def) {
  const srcPath = path.resolve(REPO, def.src);
  const destPath = path.resolve(expandHome(def.dest));
  const src = inspect(srcPath);
  const dest = inspect(destPath);

  // 两边是不是"同一个文件"（junction / 符号链接 / 硬链接）。
  // 这一条是保命检查：copyFileSync 往同一 inode 上写会先把文件截断成 0 字节。
  let sameFile = false;
  let linkKind = null;
  if (src.exists && dest.exists) {
    try {
      if (fs.realpathSync.native(srcPath) === fs.realpathSync.native(destPath)) sameFile = true;
    } catch {
      /* realpath 失败就当不是 */
    }
    if (!sameFile) {
      const a = fs.statSync(srcPath, { bigint: true });
      const b = fs.statSync(destPath, { bigint: true });
      if (a.dev === b.dev && a.ino === b.ino) sameFile = true;
    }
    if (sameFile) {
      const d = path.dirname(destPath);
      let st = null;
      try {
        st = fs.lstatSync(d);
      } catch {
        /* ignore */
      }
      linkKind = st && st.isSymbolicLink() ? 'junction' : 'hardlink';
    }
  }

  let status;
  if (!src.exists) status = 'src-missing';
  else if (!dest.exists) status = 'missing';
  else if (sameFile) status = 'same-file';
  else if (src.hash && dest.hash && src.hash === dest.hash) status = 'same';
  else status = 'diff';

  let lines = null;
  if (status === 'diff' && src.isText && dest.isText) {
    lines = lineDiff(src.text, dest.text);
  }

  return { def, srcPath, destPath, src, dest, status, lines, sameFile, linkKind };
}

// ─────────────────────────── 输出 ───────────────────────────

function hr(ch = '─') {
  console.log(dim(ch.repeat(72)));
}

function head(mode) {
  const label = { report: '报告（不写文件）', apply: '同步（会写文件）', check: '检查（只读，有差异即 exit 1）' }[mode];
  console.log(bold('大肥鱼 部署同步'));
  console.log(` 仓库 ${REPO}`);
  console.log(` 模式 ${label}${mode === 'apply' ? '' : '  ← 默认不动文件'}`);
}

function printEntry(row, idx, total) {
  const { def, src, dest, status, lines } = row;
  const tag = `[${idx + 1}/${total}] ${def.name}`;
  const sx = src.exists
    ? `${fmtSize(src.size)}  sha256 ${short(src.hash)}  ${fmtTime(src.mtime)}`
    : '不存在';
  const dl = dest.exists
    ? `${fmtSize(dest.size)}  sha256 ${short(dest.hash)}  ${fmtTime(dest.mtime)}`
    : '不存在';

  console.log('');
  console.log(`${bold(tag)}  ${def.src}  →  ${dispDest(row)}`);
  console.log(`      src  ${sx}`);
  console.log(`      live ${dl}`);

  if (status === 'same-file') {
    const kind = row.linkKind === 'junction' ? 'junction 目录连接' : '硬链接';
    console.log(`      ${green('✓ 一致')}  ${yellow(`← 同一个文件（${kind}），不是副本`)}`);
    console.log(
      dim(
        `         改仓库就等于改 live；脚本不会复制（往同一 inode 写会先把文件截断成 0 字节）。` +
          (def.restart ? '插件改完仍需重启 DSH。' : ''),
      ),
    );
    return;
  }

  if (status === 'same') {
    const mtimeNote = src.mtime && dest.mtime && src.mtime.getTime() !== dest.mtime.getTime() ? '（mtime 不同，内容一致，正常）' : '';
    console.log(`      ${green('✓ 一致')}${mtimeNote ? dim(mtimeNote) : ''}`);
    return;
  }

  if (status === 'src-missing') {
    console.log(`      ${red('✗ 源文件不存在')}  ← 表里这一行配错了，或者文件被移走了`);
    return;
  }

  if (status === 'missing') {
    console.log(`      ${red('✗ 缺失')}  仓库有、运行位置没有`);
    return;
  }

  if (status === 'diff' && lines) {
    const delta = `行 ${lines.destLines} → ${lines.srcLines}（+${lines.srcOnly} / -${lines.unique.length}）`;
    console.log(`      ${red('✗ 不同')}   ${delta}`);
    if (lines.bom.src !== lines.bom.dest) {
      console.log(dim(`         （${lines.bom.dest ? 'live 带' : '仓库带'} UTF-8 BOM，另一边不带 —— 不算内容差异）`));
    }
  } else if (status === 'diff') {
    console.log(`      ${red('✗ 不同')}   （二进制或读不动，只比哈希）`);
  }

  if (dest.readError) {
    console.log(`      ${yellow('⚠ live 读取失败')}  ${dest.readError}`);
  }

  if (lines && lines.unique.length > 0) {
    console.log(`      ${yellow(`⚠ live 有 ${lines.unique.length} 行仓库没有的内容`)}：`);
    for (const u of lines.unique.slice(0, MAX_UNIQUE_SHOWN)) {
      const t = u.text.length > MAX_LINE_CHARS ? u.text.slice(0, MAX_LINE_CHARS) + '…' : u.text;
      console.log(dim(`         live:${u.n}  | ${t}`));
    }
    if (lines.unique.length > MAX_UNIQUE_SHOWN) {
      console.log(dim(`         …（共 ${lines.unique.length} 行，只显示前 ${MAX_UNIQUE_SHOWN} 行）`));
    }
  }
}

function printRestartSection(rows, copiedIds) {
  const hot = rows.filter((r) => r.def.restart);
  const cold = rows.filter((r) => !r.def.restart);
  if (hot.length === 0) return;

  console.log('');
  hr();
  console.log(bold(' 复制之后，哪些需要重启才生效'));
  for (const r of hot) {
    if (copiedIds.has(r.def.id)) {
      console.log(`  ${yellow('⚠')} ${r.def.name}  ${r.def.src}  ${yellow('← 需要重启')}`);
      console.log(dim(`     ${r.def.why}。`));
    } else if (r.status === 'diff' || r.status === 'missing') {
      console.log(`  ${dim('·')} ${r.def.name}  ${r.def.src}  ← 有差异但本次没同步，同步后同样需要重启`);
      console.log(dim(`     ${r.def.why}。`));
    }
  }
  const coldTxt = cold.map((r) => r.def.name).join(' / ');
  if (coldTxt) console.log(`  ${green('✓')} ${coldTxt}  ${dim('← 无需重启，下次调用即读')}`);
}

// ─────────────────────────── 复制 ───────────────────────────

function copyOne(row) {
  const { srcPath, destPath, src } = row;
  if (row.sameFile) {
    // 保险栓：同一 inode 上 copyFileSync 会截断文件
    return { ok: true, size: src.size, skippedSameFile: true };
  }
  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    // 保留源 mtime：否则每跑一次 apply，mtime 就永久落后，下次比对照样"看起来不同"
    try {
      fs.utimesSync(destPath, src.mtime, src.mtime);
    } catch {
      /* 时间戳设不上不影响内容 */
    }
  } catch (e) {
    return { ok: false, code: e.code || 'ERROR', message: e.message };
  }

  const after = inspect(destPath);
  if (!after.exists || after.hash !== src.hash) {
    return { ok: false, code: 'HASH_MISMATCH', message: `复制后哈希不一致（${short(after.hash)} ≠ ${short(src.hash)}）` };
  }
  return { ok: true, size: after.size };
}

// ─────────────────────────── 主流程 ───────────────────────────

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return usage();

  head(opts.mode);
  const rows = TARGETS.map(plan);

  const diffs = rows.filter((r) => r.status === 'diff' || r.status === 'missing');
  const broken = rows.filter((r) => r.status === 'src-missing');
  const refused = [];
  const copiedIds = new Set();
  const failures = [];

  if (opts.mode === 'check') {
    // 紧凑模式：一行一对，差异细节（含 live 独有行）仍然打印
    for (const [i, r] of rows.entries()) {
      const st =
        r.status === 'same'
          ? green('✓ 一致')
          : r.status === 'same-file'
            ? green('✓ 一致') + dim(`（同一个文件/${r.linkKind === 'junction' ? 'junction' : '硬链接'}，不是副本）`)
            : r.status === 'missing'
              ? red('✗ 缺失')
              : r.status === 'src-missing'
                ? red('✗ 源缺失')
                : red(`✗ 不同  ${short(r.dest.hash)} ≠ ${short(r.src.hash)}`);
      console.log(`${String(i + 1).padStart(2)}. ${r.def.name.padEnd(9)} ${st}  ${dim(dispDest(r))}`);
      if (r.lines && r.lines.unique.length > 0) {
        console.log(`    ${yellow(`⚠ live 独有 ${r.lines.unique.length} 行`)}：`);
        for (const u of r.lines.unique.slice(0, MAX_UNIQUE_SHOWN)) {
          const t = u.text.length > MAX_LINE_CHARS ? u.text.slice(0, MAX_LINE_CHARS) + '…' : u.text;
          console.log(dim(`       live:${u.n}  | ${t}`));
        }
      }
    }
  } else {
    for (const [i, r] of rows.entries()) printEntry(r, i, rows.length);
  }

  // ── 判定：live 有独有内容就拒绝覆盖 ──
  for (const r of diffs) {
    if (r.lines && r.lines.unique.length > 0) {
      refused.push(r);
    }
  }

  // ── 执行复制 ──
  const applied = [];
  if (opts.mode === 'apply') {
    console.log('');
    hr('━');
    console.log(bold(' 同步'));
    for (const r of diffs) {
      if (refused.includes(r) && !opts.force) {
        console.log(`  ${red('⛔')} ${r.def.src}  ${red('拒绝覆盖')}：live 有 ${r.lines.unique.length} 行仓库没有（加 --force 才行）`);
        continue;
      }
      const res = copyOne(r);
      if (res.ok) {
        applied.push(r);
        copiedIds.add(r.def.id);
        console.log(`  ${green('✓')} ${r.def.src}  →  ${dispDest(r)}   ${fmtSize(r.dest.size)} → ${fmtSize(res.size)}  ${dim('哈希校验通过')}`);
      } else if (BUSY_CODES.has(res.code)) {
        failures.push({ row: r, kind: 'busy', code: res.code });
      } else {
        failures.push({ row: r, kind: 'other', code: res.code, message: res.message });
      }
    }
    const untouched = rows.filter((r) => r.status === 'same');
    if (untouched.length) console.log(dim(`  · ${untouched.length} 对本来就一致，跳过`));
  }

  // ── 失败对象：被占用 / 其它错误 ──
  const busy = failures.filter((f) => f.kind === 'busy');
  const other = failures.filter((f) => f.kind === 'other');
  const busyPlugin = busy.some((f) => f.row.def.restart);

  if (busy.length || other.length) {
    console.log('');
    hr('━');
    for (const f of busy) {
      const r = f.row;
      console.log(`  ${yellow('⚠')} ${r.def.src} 复制失败（文件被占用，${f.code}）`);
      if (r.def.restart) {
        console.log('     DSH 正在运行，Host 插件在进程启动时加载。');
        console.log('     正确顺序：关闭 DSH → 跑 --apply → 启动 DSH');
      } else {
        console.log('     目标文件正被别的进程持有（可能是编辑器 / hook 正在跑），关掉再重跑 --apply。');
      }
      const done = applied.length;
      console.log(done > 0 ? '     本次其余文件已同步。' : '     本次没有文件被同步。');
    }
    for (const f of other) {
      console.log(`  ${red('✗')} ${f.row.def.src} 复制失败（${f.code}）${f.message ? `  ${f.message}` : ''}`);
    }
  }

  // ── 总结 ──
  const after = rows.map((r) => plan(r.def));
  const stillDiff = after.filter((r) => r.status === 'diff' || r.status === 'missing');

  console.log('');
  hr('━');
  const diffIds = diffs.map((r) => r.def.name).join(', ');
  console.log(
    ` 结果  ${rows.length} 对路径，` +
      (diffs.length === 0 ? green('0 处差异') : `${diffs.length} 处差异（${diffIds}）`) +
      `；本次同步 ${copiedIds.size} 个` +
      (refused.length && !opts.force ? `，拒 ${refused.filter((r) => !copiedIds.has(r.def.id)).length} 个` : '') +
      (failures.length ? `，失败 ${failures.length} 个` : ''),
  );
  if (diffs.length > 0) printRestartSection(rows, copiedIds);

  let code = 0;
  const sameFileHot = rows.filter((r) => r.def.restart && r.status === 'same-file');
  const refusedUnforced = refused.filter((r) => !copiedIds.has(r.def.id));
  if (busy.length || other.length) code = 2;
  else if (broken.length || refusedUnforced.length) code = 1;
  else if (stillDiff.length > 0 && opts.mode !== 'apply') code = 1;

  console.log('');
  hr('━');

  if (code === 2) {
    if (busyPlugin) {
      console.log(yellow('⚠️ 插件本次未同步：关闭 DSH → 跑 --apply → 启动 DSH（Host 插件在进程启动时加载）'));
    } else {
      console.log(yellow('⚠️ 部分成功：有文件被占用没复制上，重跑 --apply'));
    }
    if (busyPlugin) console.log(dim('   （插件没有被覆盖，所以现在不需要重启；重启是为了让它读到你关停时那份新文件）'));
  } else if (code === 1) {
    if (broken.length) {
      console.log(red(`✗ 源文件缺失：${broken.map((r) => r.def.src).join(', ')}`));
      console.log('   修好表或把文件放回去，别在这里假装没事。');
    }
    if (refusedUnforced.length) {
      // 被拒时不要再喊 --apply（它会照样拒绝），直接给 --force 的用法
      console.log(yellow(`⛔ ${refusedUnforced.map((r) => r.def.name).join(' / ')} 被拒：live 里有仓库没有的行。`));
      console.log('   先确认那些行是不是旧版残留（是就 --force 覆盖；不是就先把它们搬回仓库）。');
      console.log(`   → 确认后跑  ${bold('node tools/deploy.mjs --apply --force')}`);
    } else if (stillDiff.length > 0) {
      console.log(`→ 有差异：跑  ${bold('node tools/deploy.mjs --apply')}  同步`);
    }
  } else if (copiedIds.size > 0) {
    const hotCopied = rows.filter((r) => r.def.restart && copiedIds.has(r.def.id));
    if (hotCopied.length) {
      console.log(yellow('⚠️ 插件需要重启 DSH 才生效（Host 插件是进程启动时加载的）'));
    } else if (sameFileHot.length) {
      console.log(green(`✓ 已同步 ${copiedIds.size} 个文件`));
      console.log(dim('· 插件与仓库是同一个文件（junction），无需复制 —— 若刚改过插件，仍需重启 DSH 才生效'));
    } else {
      console.log(green(`✓ 已同步 ${copiedIds.size} 个文件；插件没变，不需要重启`));
    }
  } else {
    if (sameFileHot.length) {
      console.log(dim('· 插件与仓库是同一个文件（junction）：无需复制；刚改过它仍然要重启 DSH 才生效'));
    }
    console.log(green('✓ 全部一致，无需同步'));
  }

  if (opts.force && refused.length) console.log(dim(`   （--force：${refused.length} 个文件已按 force 覆盖）`));

  process.exitCode = code;
}

main();
