import { DatabaseSync } from "node:sqlite";

import type { BiomeRevStore, VfsQuery } from "../src/node/biome-changed.js";

export interface MemoryVfs {
  db: VfsQuery;
  store: BiomeRevStore;
  writeFile(path: string, rev?: number): void;
  deleteFile(path: string): void;
  rename(from: string, to: string): void;
  rev(): number;
}

export function memoryVfs(): MemoryVfs {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE vfs_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
    CREATE TABLE vfs_nodes (
      inode INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      mode INTEGER NOT NULL DEFAULT 493,
      mtime INTEGER NOT NULL,
      rev INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE vfs_dirents (
      parent_inode INTEGER NOT NULL,
      name TEXT NOT NULL,
      child_inode INTEGER NOT NULL,
      PRIMARY KEY (parent_inode, name)
    );
    CREATE TABLE vfs_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rev INTEGER NOT NULL,
      path TEXT NOT NULL,
      op TEXT NOT NULL,
      prior TEXT
    );
    INSERT INTO vfs_meta (k, v) VALUES ('rev', 0);
    INSERT INTO vfs_nodes (inode, type, mode, mtime, rev, size) VALUES (1, 'dir', 493, 0, 0, 0);
  `);

  const db: VfsQuery = {
    all<Row extends object>(query: string, ...bindings: unknown[]): Row[] {
      return sqlite.prepare(query).all(...bindings) as Row[];
    },
    one<Row extends object>(query: string, ...bindings: unknown[]): Row | undefined {
      return sqlite.prepare(query).get(...bindings) as Row | undefined;
    },
    scalar<T>(query: string, ...bindings: unknown[]): T | undefined {
      const row = sqlite.prepare(query).get(...bindings) as Record<string, T> | undefined;
      if (!row) return undefined;
      return Object.values(row)[0];
    },
  };

  const values = new Map<string, unknown>();
  const store: BiomeRevStore = {
    async get(key) {
      return values.get(key);
    },
    async put(key, value) {
      values.set(key, value);
    },
  };

  const bump = (): number => {
    sqlite.prepare("UPDATE vfs_meta SET v = v + 1 WHERE k = 'rev'").run();
    return Number((sqlite.prepare("SELECT v FROM vfs_meta WHERE k = 'rev'").get() as { v: number }).v);
  };

  const ensureDir = (path: string, rev: number): number => {
    if (path === "/") return 1;
    const parts = path.split("/").filter(Boolean);
    let parent = 1;
    let current = "";
    for (const part of parts) {
      current += `/${part}`;
      const existing = sqlite
        .prepare("SELECT child_inode FROM vfs_dirents WHERE parent_inode = ? AND name = ?")
        .get(parent, part) as { child_inode: number } | undefined;
      if (existing) {
        parent = existing.child_inode;
        continue;
      }
      sqlite.prepare("INSERT INTO vfs_nodes (type, mode, mtime, rev, size) VALUES ('dir', 493, 0, ?, 0)").run(rev);
      const inode = Number((sqlite.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
      sqlite.prepare("INSERT INTO vfs_dirents (parent_inode, name, child_inode) VALUES (?, ?, ?)").run(parent, part, inode);
      parent = inode;
    }
    return parent;
  };

  const lookup = (path: string): { parent: number; name: string; inode: number } | null => {
    const parts = path.split("/").filter(Boolean);
    if (!parts.length) return null;
    const name = parts[parts.length - 1]!;
    const parentPath = parts.length === 1 ? "/" : `/${parts.slice(0, -1).join("/")}`;
    const parent = parentPath === "/" ? 1 : lookup(parentPath)?.inode;
    if (parent == null) return null;
    const row = sqlite
      .prepare("SELECT child_inode FROM vfs_dirents WHERE parent_inode = ? AND name = ?")
      .get(parent, name) as { child_inode: number } | undefined;
    if (!row) return null;
    return { parent, name, inode: row.child_inode };
  };

  return {
    db,
    store,
    rev() {
      return Number((sqlite.prepare("SELECT v FROM vfs_meta WHERE k = 'rev'").get() as { v: number }).v);
    },
    writeFile(path: string, rev?: number) {
      const next = rev ?? bump();
      const parts = path.split("/").filter(Boolean);
      const name = parts[parts.length - 1]!;
      const parentPath = parts.length === 1 ? "/" : `/${parts.slice(0, -1).join("/")}`;
      const parent = ensureDir(parentPath, next);
      const existing = lookup(path);
      if (existing) {
        sqlite.prepare("UPDATE vfs_nodes SET rev = ? WHERE inode = ?").run(next, existing.inode);
        return;
      }
      sqlite.prepare("INSERT INTO vfs_nodes (type, mode, mtime, rev, size) VALUES ('file', 420, 0, ?, 0)").run(next);
      const inode = Number((sqlite.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
      sqlite.prepare("INSERT INTO vfs_dirents (parent_inode, name, child_inode) VALUES (?, ?, ?)").run(parent, name, inode);
    },
    deleteFile(path: string) {
      const found = lookup(path);
      if (!found) return;
      const next = bump();
      sqlite.prepare("DELETE FROM vfs_dirents WHERE parent_inode = ? AND name = ?").run(found.parent, found.name);
      sqlite.prepare("DELETE FROM vfs_nodes WHERE inode = ?").run(found.inode);
      sqlite.prepare("INSERT INTO vfs_changes (rev, path, op) VALUES (?, ?, 'delete')").run(next, path);
    },
    rename(from: string, to: string) {
      const found = lookup(from);
      if (!found) return;
      const next = bump();
      const parts = to.split("/").filter(Boolean);
      const name = parts[parts.length - 1]!;
      const parentPath = parts.length === 1 ? "/" : `/${parts.slice(0, -1).join("/")}`;
      const parent = ensureDir(parentPath, next);
      sqlite.prepare("DELETE FROM vfs_dirents WHERE parent_inode = ? AND name = ?").run(found.parent, found.name);
      sqlite.prepare("INSERT INTO vfs_dirents (parent_inode, name, child_inode) VALUES (?, ?, ?)").run(parent, name, found.inode);
      sqlite.prepare("UPDATE vfs_nodes SET rev = ? WHERE inode = ?").run(next, found.inode);
      sqlite.prepare("INSERT INTO vfs_changes (rev, path, op) VALUES (?, ?, 'delete')").run(next, from);
    },
  };
}
