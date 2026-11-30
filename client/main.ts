// Browser entry point, bundled by esbuild into public/build/app.js.
// Imported in the order of the former <script> tags: history -> auth -> app (auth-client imports history-client, so history evaluates first).
// SheetJS stays a separate <script> (globalThis.XLSX) and is not bundled.
import "./auth-client.ts";
import "./history-client.ts";
import "./app.ts";
import "./batch-client.ts";
