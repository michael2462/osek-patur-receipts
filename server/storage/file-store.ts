import fs from "node:fs";
import path from "node:path";

/**
 * Where documents and assets live. Paths are relative ("archive/2026/10/x.pdf"), so a cloud
 * implementation (S3/R2) can replace the local one without touching the domain code.
 */
export interface FileStore {
  /** Writes a new file; fails if the path already exists (never overwrites, I9). */
  writeNew(relPath: string, data: Buffer): void;
  read(relPath: string): Buffer;
  exists(relPath: string): boolean;
}

export class LocalFileStore implements FileStore {
  constructor(private readonly root: string) {}

  private resolve(relPath: string): string {
    const abs = path.resolve(this.root, relPath);
    if (!abs.startsWith(path.resolve(this.root) + path.sep)) {
      throw new Error(`path escapes the data directory: ${relPath}`);
    }
    return abs;
  }

  writeNew(relPath: string, data: Buffer): void {
    const abs = this.resolve(relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const fd = fs.openSync(abs, "wx"); // throws EEXIST instead of overwriting
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(abs, 0o444); // read-only on disk as a second guard
  }

  read(relPath: string): Buffer {
    return fs.readFileSync(this.resolve(relPath));
  }

  exists(relPath: string): boolean {
    return fs.existsSync(this.resolve(relPath));
  }
}
