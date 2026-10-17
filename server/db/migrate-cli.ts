import { loadConfig } from "../config.js";
import { initDatabase } from "./init.js";
import { currentVersion } from "./migrate.js";

const config = loadConfig();
const { db, applied } = initDatabase(config);
console.log(`Database: ${config.dbPath}`);
console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "No pending migrations.");
console.log(`Schema version: ${currentVersion(db)}`);
db.close();
