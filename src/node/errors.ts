/** Node-style errno errors. `code` is what `catch` blocks and the shell surface check. */
const ERRNO: Record<string, number> = {
  EPERM: -1,
  ENOENT: -2,
  EIO: -5,
  EBADF: -9,
  EACCES: -13,
  EEXIST: -17,
  ENOTDIR: -20,
  EISDIR: -21,
  EINVAL: -22,
  EROFS: -30,
  ENOTEMPTY: -39,
  ELOOP: -62,
  ENOSYS: -78,
  ENOTSUP: -95,
  ENOBUFS: -105,
};

const DESC: Record<string, string> = {
  EPERM: "operation not permitted",
  ENOENT: "no such file or directory",
  EIO: "input/output error",
  EBADF: "bad file descriptor",
  EACCES: "permission denied",
  EEXIST: "file already exists",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  EINVAL: "invalid argument",
  EROFS: "read-only file system",
  ENOTEMPTY: "directory not empty",
  ELOOP: "too many symbolic links encountered",
  ENOSYS: "function not implemented",
  ENOTSUP: "operation not supported",
  ENOBUFS: "no buffer space available",
  MODULE_NOT_FOUND: "cannot find module",
};

export interface ErrnoError extends Error {
  code: string;
  errno: number;
  syscall?: string;
  path?: string;
}

export function fsError(code: string, syscall: string, path?: string, detail?: string): ErrnoError {
  const desc = detail ?? DESC[code] ?? code;
  const where = path === undefined ? "" : ` '${path}'`;
  const error = new Error(`${code}: ${desc}, ${syscall}${where}`) as ErrnoError;
  error.code = code;
  error.errno = ERRNO[code] ?? -1;
  error.syscall = syscall;
  if (path !== undefined) error.path = path;
  return error;
}

export function moduleNotFound(spec: string): ErrnoError {
  const error = new Error(`Cannot find module '${spec}'`) as ErrnoError;
  error.code = "MODULE_NOT_FOUND";
  error.errno = -1;
  return error;
}
