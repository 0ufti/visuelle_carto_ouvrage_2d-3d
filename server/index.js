/**
 * Entry point: load config, back up and open the database, start the server.
 */

import { loadConfig } from "./config.js";
import { backupDatabaseFile, openDatabase } from "./db/database.js";
import { buildApp } from "./app.js";

const BACKUPS_TO_KEEP = 10;

let config;
try {
    config = loadConfig();
} catch (error) {
    console.error(`Configuration error: ${error.message}`);
    process.exit(1);
}

let database;
try {
    backupDatabaseFile(config.databasePath, config.backupsDirectory, new Date(), BACKUPS_TO_KEEP);
    database = openDatabase(config.databasePath);
} catch (error) {
    console.error(`Cannot open the database at ${config.databasePath}: ${error.message}`);
    console.error("Check that the folder is writable and that no other copy of the app is running.");
    process.exit(1);
}

const app = await buildApp(config, database);
try {
    await app.listen({ port: config.port, host: config.host });
    console.log(`Open http://localhost:${config.port} in your browser.`);
} catch (error) {
    if (error.code === "EADDRINUSE") {
        console.error(`Port ${config.port} is already used. Close the other program or start with PORT=<another port>.`);
    } else {
        console.error(`Cannot start the server: ${error.message}`);
    }
    database.close();
    process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
        await app.close();
        database.close();
        process.exit(0);
    });
}
