// Path helpers for the Go js/wasm syscall layer.
// Go calls path.resolve with one or more segments and process.cwd/chdir.

export function resolvePath(cwd, ...segments) {
  let path = cwd && cwd.startsWith("/") ? cwd : `/${cwd || ""}`;
  for (const segment of segments) {
    if (segment == null || segment === "") continue;
    path = segment.startsWith("/") ? segment : `${path.replace(/\/$/, "")}/${segment}`;
  }
  const parts = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function parentPath(path) {
  const resolved = resolvePath("/", path);
  if (resolved === "/") return "/";
  return resolved.slice(0, resolved.lastIndexOf("/")) || "/";
}

export function baseName(path) {
  const resolved = resolvePath("/", path);
  if (resolved === "/") return "";
  return resolved.slice(resolved.lastIndexOf("/") + 1);
}
