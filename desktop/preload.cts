/**
 * The only bridge between the UI and the desktop shell: four actions for the Data & backup page.
 * No Node, no ipcRenderer, no file paths of the page's choosing beyond what main.ts validates.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("receiptDesktop", {
  isDesktop: true,
  chooseBackupFolder: (): Promise<string | null> => ipcRenderer.invoke("desktop:choose-backup-folder"),
  openDataFolder: (): Promise<void> => ipcRenderer.invoke("desktop:open-data-folder"),
  showFolder: (folder: string): Promise<void> => ipcRenderer.invoke("desktop:show-folder", String(folder)),
  restoreBackup: (folder: string | null): Promise<{ restored: boolean; message: string }> =>
    ipcRenderer.invoke("desktop:restore-backup", folder === null ? null : String(folder)),
});
