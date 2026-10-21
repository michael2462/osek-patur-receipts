/**
 * The desktop app's bridge (desktop/preload.cts). Absent when the UI runs in a browser against the
 * development server, so every caller checks `desktop` first.
 */
export interface DesktopBridge {
  isDesktop: true;
  /** A native folder picker; null when cancelled. */
  chooseBackupFolder: () => Promise<string | null>;
  openDataFolder: () => Promise<void>;
  /** Opens a folder inside the data root, or a backup folder, in Explorer. */
  showFolder: (folder: string) => Promise<void>;
  /**
   * Verifies the backup, asks for confirmation natively and restores it. On a restore the window is
   * reloaded, so only a refusal or a cancellation comes back here.
   */
  restoreBackup: (folder: string | null) => Promise<{ restored: boolean; message: string }>;
}

declare global {
  interface Window {
    receiptDesktop?: DesktopBridge;
  }
}

export const desktop: DesktopBridge | null = window.receiptDesktop ?? null;
