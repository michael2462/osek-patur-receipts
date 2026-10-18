import fs from "node:fs";
import path from "node:path";

/**
 * Where documents and assets live. Paths are relative ("archive/2026/10/x.pdf"), so a cloud
 * implementation (S3/R2) can replace the local one without touching the domain code.
 */
export interface FileStore {
  /** Writes a new file durably (fsync) and makes it read-only; fails if the path already exists (I9). */
  writeNew(relPath: string, data: Buffer): void;
  read(relPath: string): Buffer;
  exists(relPath: string): boolean;
  /** Every file under a directory, as relative paths with forward slashes. */
  list(relDir: string): string[];
  /**
   * Deletes a file that no committed record refers to: the issue flow's undo when its database
   * transaction fails after the file was written. Never used on a stored original.
   */
  removeUncommitted(relPath: string): void;
  /** Moves a file to a new path that must not exist yet. */
  moveExclusive(fromRel: string, toRel: string): void;
  /** Makes a stored file read-only on disk (idempotent). */
  ensureReadOnly(relPath: string): void;
}

export class LocalFileStore implements FileStore {
  constructor(private readonly root: string) {}

  private resolve(relPath: string, allowRoot = false): string {
    const abs = path.resolve(this.root, relPath);
    if (allowRoot && abs === path.resolve(this.root)) return abs;
    if (!abs.startsWith(path.resolve(this.root) + path.sep)) {
      throw new Error(`path escapes the data directory: ${relPath}`);
    }
    return abs;
  }

  writeNew(relPath: string, data: Buffer): void {
    const abs = this.resolve(relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const fd = fs.openSync(abs, "wx"); // throws EEXIST instead of overwriting
    // From here on the file is ours ("wx" created it): if any step fails, a partial file must not
    // stay behind and block the next attempt at the same path.
    try {
      try {
        fs.writeSync(fd, data);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(abs, 0o444); // read-only on disk as a second guard
    } catch (err) {
      try {
        fs.chmodSync(abs, 0o666);
        fs.unlinkSync(abs);
      } catch {
        // the original error matters more; the startup check deals with anything left
      }
      throw err;
    }
  }

  read(relPath: string): Buffer {
    return fs.readFileSync(this.resolve(relPath));
  }

  exists(relPath: string): boolean {
    return fs.existsSync(this.resolve(relPath));
  }

  list(relDir: string): string[] {
    const abs = this.resolve(relDir, true);
    if (!fs.existsSync(abs)) return [];
    return fs
      .readdirSync(abs, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.relative(this.root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
      .sort();
  }

  removeUncommitted(relPath: string): void {
    const abs = this.resolve(relPath);
    if (!fs.existsSync(abs)) return;
    fs.chmodSync(abs, 0o666); // Windows refuses to delete read-only files
    fs.unlinkSync(abs);
  }

  moveExclusive(fromRel: string, toRel: string): void {
    const from = this.resolve(fromRel);
    const to = this.resolve(toRel);
    if (fs.existsSync(to)) throw new Error(`destination exists: ${toRel}`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }

  ensureReadOnly(relPath: string): void {
    const abs = this.resolve(relPath);
    if ((fs.statSync(abs).mode & 0o222) !== 0) fs.chmodSync(abs, 0o444);
  }
}
