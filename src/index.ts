import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { buildApp } from "./server.ts";

// A placeholder address would never match the one in your browser.
if (new URL(config.publicUrl).hostname.endsWith("example.com")) {
  console.error("Set BATON_PUBLIC_URL to the address you will really use.");
  process.exit(1);
}

if (new URL(config.authUrl).hostname.endsWith(".invalid")) {
  console.error("Set BATON_AUTH_URL to the address of your sign-in app.");
  process.exit(1);
}

const db = openDb();
const { app } = buildApp(db, config.publicUrl, config.authUrl);

const server = app.listen(config.port, config.host, (err?: Error) => {
  if (err) {
    console.error(`cannot listen on ${config.host}:${config.port}: ${err.message}`);
    process.exit(1);
  }
  console.log(`baton is at ${config.publicUrl} (listening on ${config.host}:${config.port})`);
});

function shutdown(): void {
  server.close(() => void db.terminate().finally(() => process.exit(0)));
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
