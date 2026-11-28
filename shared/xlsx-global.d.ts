// SheetJS is loaded as a separate <script> in the browser (see client/main.ts),
// so it is a global rather than an import.
declare global {
  var XLSX: typeof import("xlsx");
}

export {};
