// SheetJS is loaded as a separate <script> in the browser (see client/main.js),
// so it is a global rather than an import.
declare global {
  var XLSX: typeof import("xlsx");
}

export {};
