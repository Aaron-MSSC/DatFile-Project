// Pure, DOM-free helpers for the withholding-agent fields (TIN, branch code,
// RDO code, registered name): input formatting, validation, saved-entity
// lookup, and the auto-fill / manual-override state.
//
// Field rules mirror converter.js buildDat so the form never accepts a value
// the DAT generator would reject: TIN exactly 9 digits, branch code 3-4
// digits, RDO code exactly 3 digits, registered name 1-50 characters.
(function (root, factory) {
  const api = factory();

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.DatAgentAutofill = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const FIELD_KEYS = ["tin", "branch", "rdo", "name"];
  const NAME_MAX = 50;

  function digitsOnly(value) {
    return String(value ?? "").replace(/\D/g, "");
  }

  // "123456789" -> "123-456-789"; partial input is grouped as typed. More than
  // 9 digits is returned ungrouped (never cut) so validation can flag it.
  function formatTin(value) {
    const digits = digitsOnly(value);
    if (digits.length > 9) return digits;
    return digits.replace(/^(\d{3})(\d{1,3})?(\d{1,3})?$/, (_, a, b, c) =>
      [a, b, c].filter(Boolean).join("-")) || digits;
  }

  // Reads what was typed or pasted into the TIN box. A 12-13 digit value is
  // the combined XXX-XXX-XXX-BBB(B) form, so its tail is returned as the
  // branch code. Anything longer is kept whole so validation can reject it
  // rather than silently dropping digits.
  function parseTinInput(value) {
    const digits = digitsOnly(value);
    if (digits.length >= 12 && digits.length <= 13) {
      return { tin: digits.slice(0, 9), branch: digits.slice(9) };
    }
    return { tin: digits, branch: null };
  }

  // Position in the formatted TIN that follows the n-th digit.
  function caretAfterDigits(formatted, digitCount) {
    if (digitCount <= 0) return 0;
    let seen = 0;
    for (let index = 0; index < formatted.length; index += 1) {
      if (/\d/.test(formatted[index])) {
        seen += 1;
        if (seen === digitCount) return index + 1;
      }
    }
    return formatted.length;
  }

  // Returns the stored (unformatted) value the converter expects.
  function toSubmitValue(key, value) {
    const text = String(value ?? "").trim();
    return key === "tin" ? text.replace(/-/g, "") : text;
  }

  function validateField(key, value) {
    const text = toSubmitValue(key, value);
    if (!text) return "Required.";
    if (key === "tin") return /^\d{9}$/.test(text) ? "" : "TIN must be 9 digits (XXX-XXX-XXX).";
    if (key === "branch") return /^\d{3,4}$/.test(text) ? "" : "Branch code must be 3 or 4 digits (e.g. 000 or 0000).";
    if (key === "rdo") return /^\d{3}$/.test(text) ? "" : "RDO code must be exactly 3 digits.";
    if (key === "name") return text.length <= NAME_MAX ? "" : `Registered name must be ${NAME_MAX} characters or fewer.`;
    return "";
  }

  // Validates a saved-entity record. Returns { entity, errors }.
  function normalizeEntity(input) {
    const raw = input && typeof input === "object" ? input : {};
    const entity = {};
    const errors = [];
    for (const key of FIELD_KEYS) {
      const value = toSubmitValue(key, raw[key]);
      const message = validateField(key, value);
      if (message) errors.push(`${fieldLabel(key)}: ${message}`);
      entity[key] = key === "name" ? value.replace(/\s+/g, " ") : value;
    }
    return { entity, errors };
  }

  function fieldLabel(key) {
    return { tin: "TIN", branch: "Branch code", rdo: "RDO code", name: "Registered name" }[key] || key;
  }

  function entityKey(entity) {
    return `${entity.tin}-${entity.branch}`;
  }

  function entityLabel(entity) {
    return `${entity.name} (${formatTin(entity.tin)}-${entity.branch})`;
  }

  // Finds the saved entity for a TIN (and branch, when given). With no branch,
  // a TIN that has several registered branches is ambiguous: nothing is picked.
  function findByTin(entities, tin, branch) {
    const digits = digitsOnly(tin);
    if (digits.length !== 9) return { entity: null, matches: 0 };
    const matches = (entities || []).filter((item) => item.tin === digits);
    const branchDigits = digitsOnly(branch);
    if (/^\d{3,4}$/.test(branchDigits)) {
      const exact = matches.find((item) => item.branch === branchDigits);
      return { entity: exact || null, matches: matches.length };
    }
    return { entity: matches.length === 1 ? matches[0] : null, matches: matches.length };
  }

  // Exact, case-insensitive registered-name match; ambiguous names pick nothing.
  function findByName(entities, name) {
    const wanted = String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    if (!wanted) return { entity: null, matches: 0 };
    const matches = (entities || []).filter((item) => item.name.toLowerCase() === wanted);
    return { entity: matches.length === 1 ? matches[0] : null, matches: matches.length };
  }

  function findByLabel(entities, label) {
    const wanted = String(label ?? "").trim();
    return (entities || []).find((item) => entityLabel(item) === wanted) || null;
  }

  // ---------------------------------------------------------------------
  // Auto-fill state. Each field records where its value came from:
  //   "empty"  - nothing entered
  //   "auto"   - filled from a saved entity or the source file
  //   "manual" - typed or edited by the user
  // Explicitly choosing an entity (replaceManual) replaces every field.
  // Implicit matches (a typed TIN or name that matches a saved entity) never
  // overwrite a manual value; source-file details (onlyEmpty) fill blanks only.
  // ---------------------------------------------------------------------
  function createState() {
    const fields = {};
    for (const key of FIELD_KEYS) fields[key] = { value: "", origin: "empty" };
    return { fields, sourceLabel: "" };
  }

  function applyValues(state, values, { sourceLabel = "", replaceManual = false, onlyEmpty = false } = {}) {
    const next = { fields: { ...state.fields }, sourceLabel: state.sourceLabel };
    let filled = 0;
    for (const key of FIELD_KEYS) {
      const value = values && values[key] ? String(values[key]) : "";
      if (!value) continue;
      const current = next.fields[key];
      if (current.value.trim() && onlyEmpty) continue;
      if (current.origin === "manual" && current.value.trim() && !replaceManual) continue;
      next.fields[key] = { value: key === "tin" ? formatTin(value) : value, origin: "auto" };
      filled += 1;
    }
    if (filled) next.sourceLabel = sourceLabel;
    return { state: next, filled };
  }

  function editField(state, key, value) {
    const text = String(value ?? "");
    const fields = { ...state.fields, [key]: { value: text, origin: text.trim() ? "manual" : "empty" } };
    const anyAuto = FIELD_KEYS.some((item) => fields[item].origin === "auto");
    return { fields, sourceLabel: anyAuto ? state.sourceLabel : "" };
  }

  function hasAutoFilled(state) {
    return FIELD_KEYS.some((key) => state.fields[key].origin === "auto");
  }

  function toAgent(state) {
    const agent = {};
    for (const key of FIELD_KEYS) agent[key] = toSubmitValue(key, state.fields[key].value);
    return agent;
  }

  return {
    FIELD_KEYS,
    NAME_MAX,
    digitsOnly,
    formatTin,
    parseTinInput,
    caretAfterDigits,
    toSubmitValue,
    validateField,
    normalizeEntity,
    fieldLabel,
    entityKey,
    entityLabel,
    findByTin,
    findByName,
    findByLabel,
    createState,
    applyValues,
    editField,
    hasAutoFilled,
    toAgent
  };
});
