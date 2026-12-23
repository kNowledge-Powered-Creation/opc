/**
 * 二维码生成（字节模式 · 版本 1–4 · 纠错等级 M）——与后端同为纯 Node，零外部依赖。
 *
 * 为什么自己写：推广物料的扫码码必须能在服务端现算现出（纸张/海报可随时重印），
 * 不能让经营者为了印一次二维码去跑 Python 或调第三方接口。生成结果在
 * `tools/smoke-outreach.js` 里按规范矩阵逐项核验（格式信息 BCH、码字容量、块交织、定位图形）。
 *
 * 只编码 ASCII（URL 与编号都是 QR 里 URL 字符集能表示的字符）；超出容量直接抛错，不做多图拼接。
 */
const { randomFillSync } = require('crypto');

/** 版本 1–4、纠错等级 M 的数据码字与纠错码字数（ISO/IEC 18004 表 9） */
const CAPACITY = {
  1: { data: 16, ec: 10, blocks: 1 },
  2: { data: 28, ec: 16, blocks: 1 },
  3: { data: 44, ec: 26, blocks: 1 },
  4: { data: 64, ec: 18, blocks: 2 },
};

/** 版本 → 模块边长（17 + 4·版本） */
function sizeOf(version) {
  return 17 + version * 4;
}

const EXP = new Array(512);
const LOG = new Array(256);
(function initTables() {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

/** 生成多项式 ∏(x − α^i)，系数从高次到低次 */
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** Reed-Solomon 纠错码字 */
function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const out = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ out[0];
    out.shift();
    out.push(0);
    for (let i = 0; i < degree; i += 1) out[i] ^= gfMul(gen[i + 1], factor);
  }
  return out;
}

function pickVersion(byteLength) {
  for (let v = 1; v <= 4; v += 1) {
    if (!CAPACITY[v]) continue;
    const dataBits = CAPACITY[v].data * 8;
    const need = 4 + 8 + byteLength * 8;
    if (need <= dataBits) return v;
  }
  throw new Error(`二维码内容过长：${byteLength} 字节，当前实现支持最多 ${Math.floor((CAPACITY[3].data * 8 - 4 - 16) / 8)} 字节`);
}

function byteStream(text, version) {
  const bits = [];
  // 容量守卫：位流长度绝不能超过该版本的数据位（超了说明计数位或填充写错，宁可报错也不出坏码）
  const capacityGuard = CAPACITY[version].data * 8 + 16;
  const push = (value, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      if (bits.length > capacityGuard) throw new Error('位流异常膨胀');
      bits.push((value >>> i) & 1);
    }
  };
  push(0b0100, 4); // 字节模式
  push(text.length, 8); // 版本 1–9 的字符计数 8 位
  for (const ch of Buffer.from(text, 'utf8')) push(ch, 8);
  const capacityBits = CAPACITY[version].data * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i + k];
    bytes.push(b);
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (bytes.length < CAPACITY[version].data) {
    bytes.push(pads[pi % 2]);
    pi += 1;
  }
  return bytes;
}

/** 分块 + 纠错 + 交织，得到最终码字序列 */
function codewords(text, version) {
  const spec = CAPACITY[version];
  const data = byteStream(text, version);
  const blocks = spec.blocks;
  const dataPerBlock = spec.data / blocks;
  const dataBlocks = [];
  for (let i = 0; i < blocks; i += 1) dataBlocks.push(data.slice(i * dataPerBlock, (i + 1) * dataPerBlock));
  const ecBlocks = dataBlocks.map((b) => rsRemainder(b, spec.ec));
  const out = [];
  for (let i = 0; i < dataPerBlock; i += 1) for (const b of dataBlocks) out.push(b[i]);
  for (let i = 0; i < spec.ec; i += 1) for (const b of ecBlocks) out.push(b[i]);
  return out;
}

function alignmentPositions(version) {
  if (version === 1) return [];
  const size = 17 + version * 4;
  if (version === 2) return [6, 18];
  if (version === 3) return [6, 22];
  return [6, 26];
}

function bchFormat(data) {
  let d = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((d >>> i) & 1) d ^= 0x537 << (i - 10);
  }
  return ((data << 10) | d) ^ 0x5412;
}

/**
 * 生成模块矩阵。返回 { size, modules[y][x] (true=深色), version }。
 * 掩码按规范逐条打分后取最优（连续同色、2×2 色块、类定位图形、深浅比例四项罚分）。
 */
function buildMatrix(text) {
  const version = pickVersion(Buffer.byteLength(text, 'utf8'));
  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const setF = (x, y, dark) => { modules[y][x] = dark; reserved[y][x] = true; };
  let seeding = 'none';
  const SEP = (x, y) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return; // 贴边侧的分隔符落在矩阵外，与规范一致直接省略
    if (modules[y][x]) throw new Error(`分隔符与图形种子重叠：${seeding} (${x},${y})`);
    modules[y][x] = false;
    reserved[y][x] = true;
  };

  /**
   * 定位图形与分隔符：图形 7×7（中心 3×3 深、中圈浅、外圈深），紧贴图形的内侧一圈是分隔符。
   * 左上：第 7 行第 0–7 列 + 第 7 列第 0–7 行；右上：第 7 行第 size−8 起 8 格 + 第 size−8 列第 0–7 行；
   * 左下对称；贴边侧的分隔符落在矩阵外，按规范省略。
   */
  const placeFinder = (cx, cy) => {
    seeding = `finder(${cx},${cy})`;
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        // 深度 = 到中心的最大距离：3 = 外圈深、2 = 分隔圈浅、1/0 = 中心 3×3 深
        setF(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 2);
      }
    }
    seeding = 'separator';
  };
  placeFinder(3, 3);
  placeFinder(size - 4, 3);
  placeFinder(3, size - 4);
  for (let i = 0; i <= 7; i += 1) {
    SEP(7, i);
    SEP(i, 7);
    SEP(size - 8, i);
    SEP(size - 8 + i, 7);
    SEP(7, size - 8 + i);
    SEP(i, size - 8);
  }

  // 定时图形：第 6 行与第 6 列（深浅交替），从分隔符外侧一路连到对面的定位图形（定时图形穿过数据区，
  // 不判保留位，只按奇偶着色；先画再画校正图形，重叠处由校正图形覆盖）
  for (let i = 8; i <= size - 9; i += 1) {
    setF(i, 6, i % 2 === 0);
    setF(6, i, i % 2 === 0);
  }

  // 校正图形
  const pos = alignmentPositions(version);
  const last = sizeOf(version) - 7;
  for (let a = 0; a < pos.length; a += 1) {
    for (let b = 0; b < pos.length; b += 1) {
      const cx = pos[a];
      const cy = pos[b];
      // 与三个定位图形重叠的校正图形省略（规范：只保留右下方向的独立图形）。
      // 校正系列的中心是 6 与 size−7，上排右角中心的 x 正是 size−7；定位图形占 0–7 行/列
      if ((cx === 6 && cy === 6) || (cx === last && cy === 6) || (cx === 6 && cy === last)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setF(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // 格式信息占位（先固定为掩码 0，选定掩码后再写实）
  const drawFormat = (mask) => {
    const bits = bchFormat((0b00 << 3) | mask); // 纠错等级 M
    for (let i = 0; i <= 5; i += 1) setF(8, i, ((bits >>> i) & 1) === 1);
    setF(8, 7, ((bits >>> 6) & 1) === 1);
    setF(8, 8, ((bits >>> 7) & 1) === 1);
    setF(7, 8, ((bits >>> 8) & 1) === 1);
    for (let i = 9; i < 15; i += 1) setF(14 - i, 8, ((bits >>> i) & 1) === 1);
    for (let i = 0; i < 8; i += 1) setF(size - 1 - i, 8, ((bits >>> i) & 1) === 1);
    for (let i = 8; i < 15; i += 1) setF(8, size - 15 + i, ((bits >>> i) & 1) === 1);
    setF(8, size - 8, true); // 恒深色模块
  };
  // 版本信息（版本 ≥ 7 才需要；本实现最大版本 4，无需）
  if (version >= 7) throw new Error('版本 4 以内不需要版本信息图块');

  // 数据区
  const cw = codewords(text, version);
  const dataBits = [];
  for (const byte of cw) for (let i = 7; i >= 0; i -= 1) dataBits.push((byte >>> i) & 1);
  const free = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    let upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size - 1; vert += 1) { // 右下角第 size-1 行恒深色模块，不承载数据
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        if (!reserved[y][x]) free.push([x, y]);
      }
    }
  }
  if (dataBits.length > free.length) throw new Error(`二维码数据超出矩阵容量：版本 ${version} 需 ${dataBits.length} 位数据，可用 ${free.length} 位`);
  const maskFn = (m) => [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ][m];

  const base = modules.map((row) => row.slice());
  /** 在一个掩码下铺满数据位并写入对应格式信息（格式信息随掩码变化，必须在评分前写入） */
  const fill = (mask) => {
    const grid = base.map((row) => row.slice());
    for (let i = 0; i < free.length; i += 1) {
      const [x, y] = free[i];
      const bit = i < dataBits.length ? dataBits[i] : 0;
      grid[y][x] = (bit === 1) !== maskFn(mask)(x, y);
    }
    const bits = bchFormat((0b00 << 3) | mask);
    const put = (x, y, v) => { grid[y][x] = v; };
    for (let i = 0; i <= 5; i += 1) put(8, i, ((bits >>> i) & 1) === 1);
    put(8, 7, ((bits >>> 6) & 1) === 1);
    put(8, 8, ((bits >>> 7) & 1) === 1);
    put(7, 8, ((bits >>> 8) & 1) === 1);
    for (let i = 9; i < 15; i += 1) put(14 - i, 8, ((bits >>> i) & 1) === 1);
    for (let i = 0; i < 8; i += 1) put(size - 1 - i, 8, ((bits >>> i) & 1) === 1);
    for (let i = 8; i < 15; i += 1) put(8, size - 15 + i, ((bits >>> i) & 1) === 1);
    put(8, size - 8, true);
    return grid;
  };

  const penalty = (grid) => {
    let score = 0;
    // N1 行/列连续同色 ≥5：每段 3 +（长度 − 5）
    const runScore = (line) => {
      let s = 0;
      let run = 1;
      for (let i = 1; i < line.length; i += 1) {
        if (line[i] === line[i - 1]) run += 1;
        else { if (run >= 5) s += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) s += 3 + (run - 5);
      return s;
    };
    for (let y = 0; y < size; y += 1) score += runScore(grid[y]);
    for (let x = 0; x < size; x += 1) {
      const col = [];
      for (let y = 0; y < size; y += 1) col.push(grid[y][x]);
      score += runScore(col);
    }
    // N2 2×2 同色块
    for (let y = 0; y < size - 1; y += 1) {
      for (let x = 0; x < size - 1; x += 1) {
        const c = grid[y][x];
        if (grid[y][x + 1] === c && grid[y + 1][x] === c && grid[y + 1][x + 1] === c) score += 3;
      }
    }
    // N3 类定位图形：1:1:3:1:1 深浅序列（含边界外 4 个浅色）每处 +40
    const pattern = [true, false, true, true, true, false, true];
    const matches = (line, start) => {
      for (let k = 0; k < 7; k += 1) if (line[start + k] !== pattern[k]) return false;
      const before = [];
      for (let k = start - 4; k < start; k += 1) before.push(k < 0 ? false : line[k]);
      const after = [];
      for (let k = start + 7; k < start + 11; k += 1) after.push(k >= line.length ? false : line[k]);
      return before.every((v) => v === false) || after.every((v) => v === false);
    };
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x <= size - 7; x += 1) if (matches(grid[y], x)) score += 40;
    }
    for (let x = 0; x < size; x += 1) {
      const col = [];
      for (let y = 0; y < size; y += 1) col.push(grid[y][x]);
      for (let y = 0; y <= size - 7; y += 1) if (matches(col, y)) score += 40;
    }
    // N4 深浅比例：每偏离 5% 加 10
    let dark = 0;
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (grid[y][x]) dark += 1;
    const total = size * size;
    const deviation = Math.abs(dark * 100 - total * 50) / (total * 5);
    score += Math.floor(deviation) * 10;
    return score;
  };

  let best = null;
  for (let m = 0; m < 8; m += 1) {
    const grid = fill(m);
    const score = penalty(grid);
    if (!best || score < best.score) best = { score, mask: m, grid };
  }

  return { size, version, mask: best.mask, modules: best.grid, text };
}

function toSvg(text, opts) {
  const o = opts || {};
  const qr = buildMatrix(text);
  const quiet = o.quiet === undefined ? 4 : o.quiet;
  const total = qr.size + quiet * 2;
  const px = o.px || 6;
  const w = total * px;
  let path = '';
  for (let y = 0; y < qr.size; y += 1) {
    for (let x = 0; x < qr.size; x += 1) {
      if (qr.modules[y][x]) path += `M${(x + quiet) * px} ${(y + quiet) * px}h${px}v${px}h-${px}z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${w}" width="${w}" height="${w}" shape-rendering="crispEdges">`
    + `<rect width="${w}" height="${w}" fill="#ffffff"/>`
    + `<path d="${path}" fill="${o.color || '#1b1b1b'}"/></svg>`;
}

function randomId(n = 6) {
  return randomFillSync(Buffer.alloc(n)).toString('hex').slice(0, n).toUpperCase();
}

module.exports = { buildMatrix, toSvg, randomId };