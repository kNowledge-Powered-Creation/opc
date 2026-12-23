'use strict';
/**
 * 原子落盘：临时文件 → fsync 数据 → rename → fsync 目录。
 *
 * 四步缺一不可：
 *   - 只写不 fsync：掉电后文件内容可能是空的或半截；
 *   - rename 不 fsync 目录：重启后可能看不到新文件名（rename 本身未持久）；
 *   - 直写目标文件：写到一半崩溃就同时丢掉新旧版本。
 * 任一步抛错时目标文件保持旧版本，调用方可安全重试。
 */
const fs = require('fs');
const path = require('path');

function writeFileAtomic(file, payload, opts = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) { /* 已关闭 */ }
    }
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* 清理失败不覆盖原始错误 */ }
    throw e;
  }
  if (opts.fsyncDir !== false) fsyncDir(dir);
  return file;
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (e) {
    // 部分文件系统（如某些网络盘）不允许对目录 fsync：这不是致命错误
    if (e.code !== 'EISDIR' && e.code !== 'EINVAL' && e.code !== 'EPERM') throw e;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) { /* 已关闭 */ }
    }
  }
}

module.exports = { writeFileAtomic, fsyncDir };