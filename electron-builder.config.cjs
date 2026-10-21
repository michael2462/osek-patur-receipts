/**
 * electron-builder configuration for the Windows installer (npm run desktop:build).
 * The app directory is the staged build/desktop/app (scripts/build-desktop.ts), never the project root.
 * @type {import("electron-builder").Configuration}
 */
const { devDependencies } = require("./package.json");

module.exports = {
  appId: "local.receiptapp.desktop",
  productName: "Receipt App",
  copyright: "Personal use",
  electronVersion: devDependencies.electron,
  directories: {
    app: "build/desktop/app",
    output: "release",
    buildResources: "desktop/resources",
  },
  files: ["**/*"],
  asar: true,
  // The native SQLite module can't be loaded from inside the asar archive.
  asarUnpack: ["node_modules/better-sqlite3/prebuilds/*.node"],
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  electronLanguages: ["he", "en-US"],
  electronFuses: {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
  },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: "desktop/resources/icon.ico",
    executableName: "ReceiptApp",
    legalTrademarks: "",
    // No code-signing certificate: Windows SmartScreen will ask for confirmation on first run.
    signAndEditExecutable: true,
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: true,
    createStartMenuShortcut: true,
    createDesktopShortcut: false, // offered as a checkbox by desktop/resources/installer.nsh
    shortcutName: "Receipt App",
    uninstallDisplayName: "Receipt App",
    deleteAppDataOnUninstall: false, // business data (%APPDATA%\Receipt App) is never removed
    runAfterFinish: true,
    installerIcon: "desktop/resources/icon.ico",
    uninstallerIcon: "desktop/resources/icon.ico",
    installerLanguages: ["he_IL"],
    language: "1037",
    unicode: true,
    include: "desktop/resources/installer.nsh",
    artifactName: "Receipt-App-Setup-${version}.exe",
  },
};
