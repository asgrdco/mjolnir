/** The slice of the workspace filesystem `npm` and `node` use. just-bash's `IFileSystem` satisfies it. */
export interface HostStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  mode: number;
  size: number;
  mtime: Date;
}

export interface HostFs {
  readFile(path: string): Promise<string>;
  readFileBuffer(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<HostStat>;
  lstat(path: string): Promise<HostStat>;
  readdir(path: string): Promise<string[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  chmod?(path: string, mode: number): Promise<void>;
  symlink?(target: string, linkPath: string): Promise<void>;
  readlink?(path: string): Promise<string>;
  mv(src: string, dest: string): Promise<void>;
  resolvePath(base: string, path: string): string;
  utimes?(path: string, atime: Date, mtime: Date): Promise<void>;
}
