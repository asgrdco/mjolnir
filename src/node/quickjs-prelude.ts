/**
 * Guest prelude. It runs inside QuickJS. `host(op, json)` is a synchronous
 * function whose implementation suspends the wasm stack until the workspace
 * answers. The guest therefore sees live filesystem state, not a snapshot.
 */
export function quickjsPrelude(options: { cwd: string; argv: string[]; env: Record<string, string> }): string {
  return `
var __cwd = ${JSON.stringify(options.cwd)};
var __stdout = [];
var __stderr = [];
function __norm(path) {
  var parts = String(path).split("/");
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    if (!parts[i] || parts[i] === ".") continue;
    if (parts[i] === "..") out.pop();
    else out.push(parts[i]);
  }
  return "/" + out.join("/");
}
function __resolve(path) {
  path = String(path);
  if (path.charAt(0) !== "/") path = __cwd.replace(/\\/$/, "") + "/" + path;
  return __norm(path);
}
function __utf8(bytes) {
  var out = "";
  for (var i = 0; i < bytes.length;) {
    var c = bytes[i++];
    if (c < 128) out += String.fromCharCode(c);
    else if (c < 224) out += String.fromCharCode(((c & 31) << 6) | (bytes[i++] & 63));
    else if (c < 240) out += String.fromCharCode(((c & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
    else {
      var cp = (((c & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63)) - 65536;
      out += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023));
    }
  }
  return out;
}
function __bytes(text) {
  var s = String(text);
  var out = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c >= 55296 && c <= 56319 && i + 1 < s.length) {
      c = 65536 + ((c - 55296) << 10) + (s.charCodeAt(++i) - 56320);
    }
    if (c < 128) out.push(c);
    else if (c < 2048) { out.push(192 | (c >> 6), 128 | (c & 63)); }
    else if (c < 65536) { out.push(224 | (c >> 12), 128 | ((c >> 6) & 63), 128 | (c & 63)); }
    else { out.push(240 | (c >> 18), 128 | ((c >> 12) & 63), 128 | ((c >> 6) & 63), 128 | (c & 63)); }
  }
  return new Uint8Array(out);
}
var __b64chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function __b64(bytes) {
  var out = "";
  for (var i = 0; i < bytes.length; i += 3) {
    var b0 = bytes[i];
    var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    var n = (b0 << 16) | (b1 << 8) | b2;
    out += __b64chars.charAt((n >> 18) & 63) + __b64chars.charAt((n >> 12) & 63);
    out += i + 1 < bytes.length ? __b64chars.charAt((n >> 6) & 63) : "=";
    out += i + 2 < bytes.length ? __b64chars.charAt(n & 63) : "=";
  }
  return out;
}
function __unb64(value) {
  var s = String(value || "").replace(/=+$/, "");
  var out = [];
  for (var i = 0; i < s.length; i += 4) {
    var c0 = __b64chars.indexOf(s.charAt(i));
    var c1 = __b64chars.indexOf(s.charAt(i + 1));
    var has2 = i + 2 < s.length;
    var has3 = i + 3 < s.length;
    var c2 = has2 ? __b64chars.indexOf(s.charAt(i + 2)) : 0;
    var c3 = has3 ? __b64chars.indexOf(s.charAt(i + 3)) : 0;
    var n = ((c0 < 0 ? 0 : c0) << 18) | ((c1 < 0 ? 0 : c1) << 12) | ((c2 < 0 ? 0 : c2) << 6) | (c3 < 0 ? 0 : c3);
    out.push((n >> 16) & 255);
    if (has2) out.push((n >> 8) & 255);
    if (has3) out.push(n & 255);
  }
  return new Uint8Array(out);
}
function __io(op, payload) {
  var raw = host(op, JSON.stringify(payload || {}));
  var msg = JSON.parse(raw);
  if (msg.error) {
    var error = new Error(msg.message || msg.error);
    error.code = msg.error;
    throw error;
  }
  return msg;
}
function Buffer(value) {
  var buf = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value || 0);
  buf.toString = function () { return __utf8(buf); };
  return buf;
}
Buffer.alloc = function (n) { return Buffer(n); };
Buffer.from = function (data) {
  if (typeof data === "string") return Buffer(__bytes(data));
  return Buffer(data);
};
Buffer.concat = function (list) {
  var n = 0;
  for (var i = 0; i < list.length; i++) n += list[i].length;
  var out = new Uint8Array(n);
  var at = 0;
  for (var j = 0; j < list.length; j++) { out.set(list[j], at); at += list[j].length; }
  return Buffer(out);
};
Buffer.isBuffer = function (value) { return value instanceof Uint8Array; };
var __fds = [];
var __watchers = [];
function __emit(path, event) {
  for (var i = 0; i < __watchers.length; i++) {
    var w = __watchers[i];
    if (!w || (w.path !== path && w.path !== __norm(path.split("/").slice(0, -1).join("/")))) continue;
    w.fn(event, path.split("/").pop());
  }
}
function __stat(path, follow) {
  var msg = __io(follow ? "stat" : "lstat", { path: path });
  var s = msg.stat;
  return {
    size: s.size, mode: s.mode, mtimeMs: s.mtimeMs,
    isFile: function () { return s.kind === "file"; },
    isDirectory: function () { return s.kind === "dir"; },
    isSymbolicLink: function () { return s.kind === "symlink"; },
    isBlockDevice: function () { return false; },
    isCharacterDevice: function () { return false; },
    isFIFO: function () { return false; },
    isSocket: function () { return false; }
  };
}
var fs = {
  constants: { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4 },
  readFileSync: function (path, options) {
    var encoding = typeof options === "string" ? options : options && options.encoding;
    var msg = __io("read", { path: __resolve(path) });
    var bytes = __unb64(msg.dataBase64);
    if (!encoding || encoding === "buffer") return Buffer(bytes);
    return __utf8(bytes);
  },
  writeFileSync: function (path, data) {
    var full = __resolve(path);
    var bytes = typeof data === "string" ? __bytes(data) : data;
    __io("write", { path: full, dataBase64: __b64(bytes) });
    __emit(full, "change");
  },
  appendFileSync: function (path, data) {
    var full = __resolve(path);
    var bytes = typeof data === "string" ? __bytes(data) : data;
    __io("append", { path: full, dataBase64: __b64(bytes) });
    __emit(full, "change");
  },
  existsSync: function (path) {
    try { __stat(__resolve(path), true); return true; } catch (e) { return false; }
  },
  statSync: function (path) { return __stat(__resolve(path), true); },
  lstatSync: function (path) { return __stat(__resolve(path), false); },
  mkdirSync: function (path, options) {
    __io("mkdir", { path: __resolve(path), recursive: !!(options && options.recursive) });
  },
  readdirSync: function (path, options) {
    var msg = __io("readdir", { path: __resolve(path) });
    if (options && options.withFileTypes) {
      return msg.entries.map(function (entry) {
        return {
          name: entry.name,
          isFile: function () { return entry.kind === "file"; },
          isDirectory: function () { return entry.kind === "dir"; },
          isSymbolicLink: function () { return entry.kind === "symlink"; }
        };
      });
    }
    return msg.entries.map(function (entry) { return entry.name; });
  },
  renameSync: function (from, to) { __io("rename", { path: __resolve(from), to: __resolve(to) }); },
  rmSync: function (path, options) {
    __io("rm", { path: __resolve(path), recursive: !!(options && options.recursive), force: !!(options && options.force) });
  },
  unlinkSync: function (path) { __io("unlink", { path: __resolve(path) }); },
  symlinkSync: function (target, path) { __io("symlink", { path: __resolve(path), target: String(target) }); },
  readlinkSync: function (path) { return __io("readlink", { path: __resolve(path) }).target; },
  realpathSync: function (path) { return __io("realpath", { path: __resolve(path) }).text; },
  accessSync: function (path, mode) { __io("access", { path: __resolve(path), mode: mode || 0 }); },
  chmodSync: function (path, mode) { __io("chmod", { path: __resolve(path), mode: mode }); },
  copyFileSync: function (from, to) { __io("copy", { path: __resolve(from), to: __resolve(to) }); },
  openSync: function (path) {
    var data = fs.readFileSync(path);
    __fds.push({ data: data, offset: 0 });
    return __fds.length - 1;
  },
  readSync: function (fd, buffer, offset, length, position) {
    var file = __fds[fd];
    var at = position == null || position < 0 ? file.offset : position;
    var n = Math.max(0, Math.min(length, file.data.length - at));
    for (var i = 0; i < n; i++) buffer[offset + i] = file.data[at + i];
    if (position == null || position < 0) file.offset = at + n;
    return n;
  },
  closeSync: function (fd) { __fds[fd] = undefined; },
  createReadStream: function (path, options) {
    var data = fs.readFileSync(path, options && options.encoding);
    return { [Symbol.asyncIterator]: function () { var done = false; return { next: function () { if (done) return Promise.resolve({ done: true }); done = true; return Promise.resolve({ value: data, done: false }); } }; } };
  },
  createWriteStream: function (path) {
    var chunks = [];
    var events = {};
    return {
      on: function (name, fn) { (events[name] || (events[name] = [])).push(fn); return this; },
      write: function (chunk) { chunks.push(String(chunk)); return true; },
      end: function (chunk) {
        if (chunk != null) chunks.push(String(chunk));
        try { fs.writeFileSync(path, chunks.join("")); (events.finish || []).forEach(function (fn) { fn(); }); }
        catch (error) { (events.error || []).forEach(function (fn) { fn(error); }); }
      }
    };
  },
  watch: function (path, options, listener) {
    var fn = typeof options === "function" ? options : listener;
    var full = __resolve(path);
    var watcher = { path: full, fn: fn || function () {} };
    __watchers.push(watcher);
    return { close: function () { watcher.fn = function () {}; } };
  },
  writeFile: function (path, data, a, b) {
    var cb = typeof a === "function" ? a : b;
    Promise.resolve().then(function () {
      try { fs.writeFileSync(path, data); cb && cb(null); }
      catch (error) { cb && cb(error); }
    });
  },
  readFile: function (path, a, b) {
    var options = typeof a === "function" ? undefined : a;
    var cb = typeof a === "function" ? a : b;
    Promise.resolve().then(function () {
      try { cb && cb(null, fs.readFileSync(path, options)); }
      catch (error) { cb && cb(error); }
    });
  }
};
fs.promises = {
  readFile: function (path, options) { return Promise.resolve().then(function () { return fs.readFileSync(path, options); }); },
  writeFile: function (path, data) { return Promise.resolve().then(function () { fs.writeFileSync(path, data); }); },
  access: function (path, mode) { return Promise.resolve().then(function () { fs.accessSync(path, mode); }); },
  stat: function (path) { return Promise.resolve().then(function () { return fs.statSync(path); }); },
  readdir: function (path, options) { return Promise.resolve().then(function () { return fs.readdirSync(path, options); }); },
  mkdir: function (path, options) { return Promise.resolve().then(function () { fs.mkdirSync(path, options); }); },
  rm: function (path, options) { return Promise.resolve().then(function () { fs.rmSync(path, options); }); }
};
var process = {
  argv: ${JSON.stringify(options.argv)},
  execArgv: [],
  env: ${JSON.stringify(options.env)},
  version: "v22.21.1",
  platform: "linux",
  arch: "x64",
  pid: 1,
  exitCode: undefined,
  stdout: { write: function (chunk) { __stdout.push(String(chunk)); return true; } },
  stderr: { write: function (chunk) { __stderr.push(String(chunk)); return true; } },
  cwd: function () { return __cwd; },
  chdir: function (next) { __cwd = __resolve(next); },
  exit: function (code) { var error = new Error("exit"); error.__exit = code == null ? (process.exitCode || 0) : code; throw error; }
};
var console = {
  log: function () { __stdout.push(Array.prototype.join.call(arguments, " ") + "\\n"); },
  error: function () { __stderr.push(Array.prototype.join.call(arguments, " ") + "\\n"); },
  warn: function () { __stderr.push(Array.prototype.join.call(arguments, " ") + "\\n"); },
  info: function () { __stdout.push(Array.prototype.join.call(arguments, " ") + "\\n"); }
};
var __modules = {};
function __builtin(name) {
  if (name === "fs" || name === "node:fs") return fs;
  if (name === "fs/promises" || name === "node:fs/promises") return fs.promises;
  if (name === "child_process" || name === "node:child_process") return {
    exec: function (command, a, b) {
      var cb = typeof a === "function" ? a : b;
      Promise.resolve().then(function () {
        try {
          var msg = __io("shell", { command: command });
          if (msg.exitCode) {
            var error = new Error("Command failed");
            error.code = msg.exitCode;
            cb && cb(error, msg.stdout || "", msg.stderr || "");
          } else cb && cb(null, msg.stdout || "", msg.stderr || "");
        } catch (error) { cb && cb(error, "", ""); }
      });
    },
    execSync: function () { var error = new Error("execSync cannot block on the shell"); error.code = "ENOSYS"; throw error; },
    spawnSync: function () { var error = new Error("spawnSync cannot block on the shell"); error.code = "ENOSYS"; throw error; }
  };
  return null;
}
function __missing(name) {
  var error = new Error("Cannot find module '" + name + "'");
  error.code = "MODULE_NOT_FOUND";
  throw error;
}
function __load(path) {
  var cached = __modules[path];
  if (cached) return cached.exports;
  var text;
  try {
    text = __utf8(__unb64(__io("read", { path: path }).dataBase64));
  } catch (error) {
    __missing(path);
  }
  var module = { exports: {} };
  __modules[path] = module;
  var dir = path.split("/").slice(0, -1).join("/") || "/";
  var body = "(function (module, exports, require, __filename, __dirname) {" + text + "\\n})";
  var fn = (0, eval)(body);
  fn(module, module.exports, __makeRequire(dir), path, dir);
  return module.exports;
}
function __makeRequire(dir) {
  return function (name) {
    var builtin = __builtin(name);
    if (builtin) return builtin;
    if (typeof name !== "string" || (name.charAt(0) !== "." && name.charAt(0) !== "/")) __missing(name);
    var path = name.charAt(0) === "/" ? __norm(name) : __norm(dir.replace(/\\/$/, "") + "/" + name);
    if (path.slice(-3) !== ".js" && path.slice(-5) !== ".json") path += ".js";
    return __load(path);
  };
}
var require = __makeRequire(__cwd);
function __finish(value) {
  return { exitCode: value && value.exitCode || 0, stdout: __stdout.join(""), stderr: __stderr.join("") + ((value && value.stderr) || "") };
}
`;
}

export function wrapGuest(prelude: string, source: string): string {
  return `${prelude}
(async function () {
  try {
    ${source}
    return __finish({ exitCode: process.exitCode || 0 });
  } catch (error) {
    if (error && typeof error.__exit === "number") return __finish({ exitCode: error.__exit });
    return __finish({ exitCode: 1, stderr: (error && (error.stack || error.message)) || String(error) });
  }
})()
`;
}
