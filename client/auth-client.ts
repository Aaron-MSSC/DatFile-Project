import { DatHistory } from "./history-client.ts";
import { laterElement, presentElement, requireElement } from "./dom.ts";
import type { AuditEntry } from "../server/audit.ts";
import type { PublicUser } from "../server/auth.ts";

  // Elements dereferenced while this module sets up use requireElement;
  // elements first dereferenced later, inside functions, use laterElement;
  // elements the code null-checks stay nullable lookups.
  const authView = laterElement("#auth-view");
  const authForm = requireElement<HTMLFormElement>("#auth-form");
  const nameField = laterElement("#account-name-field");
  const confirmPasswordField = laterElement("#confirm-password-field");
  const recoveryTokenField = laterElement("#recovery-token-field");
  const passwordHint = laterElement("#password-hint");
  const nameInput = laterElement<HTMLInputElement>("#account-name");
  const emailInput = laterElement<HTMLInputElement>("#account-email");
  const passwordInput = laterElement<HTMLInputElement>("#account-password");
  const confirmPasswordInput = laterElement<HTMLInputElement>("#confirm-password");
  const recoveryTokenInput = laterElement<HTMLInputElement>("#recovery-token");
  const showPasswordInput = requireElement<HTMLInputElement>("#show-password");
  const authError = laterElement("#auth-error");
  const authInfo = document.getElementById("auth-info");
  const authButton = laterElement<HTMLButtonElement>("#auth-submit");
  const recoverRequestBtn = requireElement<HTMLButtonElement>("#recover-request-button");
  const authTabs = [...document.querySelectorAll<HTMLElement>("[data-auth-mode]")];

  const topbarNav = laterElement("#topbar-nav");
  const navButtons = [...document.querySelectorAll<HTMLElement>("[data-nav-target]")];
  const userRoleBadge = laterElement("#user-role-badge");
  const accountStatus = laterElement("#account-status");
  const logoutButton = requireElement<HTMLButtonElement>("#logout-button");
  const breadcrumbCurrent = document.getElementById("breadcrumb-current");
  const menuToggle = document.getElementById("menu-toggle");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");
  const troubleLink = document.getElementById("trouble-signing-in");
  const navGroups = [...document.querySelectorAll("[data-nav-group]")];

  // Dashboard views
  // Cast: filter(Boolean) drops the null lookups, which TypeScript cannot infer.
  const allViews = [
    document.getElementById("converter-view"),
    document.getElementById("batch-view"),
    document.getElementById("history-view"),
    document.getElementById("admin-view"),
    document.getElementById("audit-view"),
    document.getElementById("status-view")
  ].filter(Boolean) as HTMLElement[];

  let mode = "login";
  let currentUser: PublicUser | null = null;

  authTabs.forEach((tab) => {
    // Invariant: the [data-auth-mode] selector only matches tabs that have the attribute.
    tab.addEventListener("click", () => setMode(tab.dataset.authMode!));
  });

  showPasswordInput.addEventListener("change", () => {
    const type = showPasswordInput.checked ? "text" : "password";
    passwordInput().type = type;
    confirmPasswordInput().type = type;
  });

  // Sidebar drawer (tablet and phone widths)
  function setDrawer(open: boolean) {
    document.body.classList.toggle("sidebar-open", open);
    if (menuToggle) menuToggle.setAttribute("aria-expanded", String(open));
  }
  if (menuToggle) {
    menuToggle.addEventListener("click", () => {
      setDrawer(!document.body.classList.contains("sidebar-open"));
    });
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener("click", () => setDrawer(false));
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.classList.contains("sidebar-open")) {
      setDrawer(false);
      if (menuToggle) menuToggle.focus();
    }
  });
  if (troubleLink) {
    troubleLink.addEventListener("click", () => setMode("recover"));
  }

  function initials(name: string) {
    const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return "";
    // Invariant: parts is non-empty (checked above), so parts[0] and parts[parts.length - 1] exist.
    const first = parts[0]![0] || "";
    const last = parts.length > 1 ? parts[parts.length - 1]![0] : "";
    return (first + last).toUpperCase();
  }

  function updateNavGroups() {
    navGroups.forEach((group) => {
      const visible = [...group.querySelectorAll("[data-nav-target]")]
        .some((button) => !button.classList.contains("hidden"));
      group.classList.toggle("hidden", !visible);
    });
  }

  // Navigation tab clicks
  navButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      // Invariant: the [data-nav-target] selector only matches buttons that have the attribute.
      switchView(btn.dataset.navTarget!);
    });
  });

  // Request recovery token handler
  recoverRequestBtn.addEventListener("click", async () => {
    clearError();
    clearInfo();
    const email = emailInput().value.trim();
    if (!email) {
      showError("Please enter your account email first.");
      return;
    }

    recoverRequestBtn.disabled = true;
    recoverRequestBtn.textContent = "Requesting...";
    try {
      const response = await fetch("/api/auth/recover-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Unable to request recovery token.");
      }
      showInfo(`Token generated: ${result.token}\nEnter this token and your new password below.`);
      if (result.token) {
        recoveryTokenInput().value = result.token;
      }
    } catch (err) {
      showError((err as Error).message);
    } finally {
      recoverRequestBtn.disabled = false;
      recoverRequestBtn.textContent = "Request recovery token";
    }
  });

  authForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearError();
    clearInfo();

    if ((mode === "register" || mode === "recover") && passwordInput().value !== confirmPasswordInput().value) {
      showError("Passwords do not match.");
      return;
    }

    if (mode === "register" || mode === "recover") {
      const complexityErr = validateComplexityClient(passwordInput().value);
      if (complexityErr) {
        showError(complexityErr);
        return;
      }
    }

    authButton().disabled = true;
    authButton().textContent = mode === "register"
      ? "Creating account..."
      : mode === "recover"
        ? "Updating password..."
        : "Signing in...";

    try {
      if (mode === "recover") {
        const response = await fetch("/api/auth/recover-reset", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: emailInput().value.trim(),
            recoveryToken: recoveryTokenInput().value.trim(),
            newPassword: passwordInput().value
          })
        });
        const result = await response.json();
        if (!response.ok) {
          throw new Error(result.error || "Recovery failed.");
        }
        showInfo("Password reset successfully! You can now sign in with your new password.");
        setMode("login");
        passwordInput().value = "";
        confirmPasswordInput().value = "";
        return;
      }

      const endpoint = mode === "register" ? "/api/register" : "/api/login";
      const payload: { email: string; password: string; name?: string } = {
        email: emailInput().value.trim(),
        password: passwordInput().value
      };
      if (mode === "register") {
        payload.name = nameInput().value.trim();
      }

      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Unable to authenticate. Please try again.");
      }
      setupUserSession(result.user);
    } catch (error) {
      showError((error as Error).message);
    } finally {
      authButton().disabled = false;
      updateButton();
    }
  });

  logoutButton.addEventListener("click", async () => {
    logoutButton.disabled = true;
    try {
      const response = await fetch("/api/logout", { method: "POST" });
      if (!response.ok) {
        throw new Error("Unable to sign out. Please try again.");
      }
      window.location.reload();
    } catch (error) {
      logoutButton.disabled = false;
      accountStatus().textContent = (error as Error).message;
    }
  });

  function validateComplexityClient(pwd: string) {
    if (pwd.length < 12) return "Password must be at least 12 characters.";
    if (!/[A-Z]/.test(pwd)) return "Password must include at least one uppercase letter.";
    if (!/[a-z]/.test(pwd)) return "Password must include at least one lowercase letter.";
    if (!/[0-9]/.test(pwd)) return "Password must include at least one number.";
    if (!/[^A-Za-z0-9]/.test(pwd)) return "Password must include at least one symbol.";
    return null;
  }

  function setMode(nextMode: string) {
    mode = nextMode;
    const registering = mode === "register";
    const recovering = mode === "recover";

    nameField().classList.toggle("hidden", !registering);
    confirmPasswordField().classList.toggle("hidden", !registering && !recovering);
    recoveryTokenField().classList.toggle("hidden", !recovering);
    recoverRequestBtn.classList.toggle("hidden", !recovering);
    passwordHint().classList.toggle("hidden", !registering && !recovering);

    nameInput().required = registering;
    confirmPasswordInput().required = registering || recovering;
    recoveryTokenInput().required = recovering;
    passwordInput().autocomplete = registering || recovering ? "new-password" : "current-password";

    authTabs.forEach((tab) => {
      const selected = tab.dataset.authMode === mode;
      tab.classList.toggle("is-active", selected);
      tab.setAttribute("aria-selected", String(selected));
    });

    clearError();
    updateButton();
  }

  function updateButton() {
    authButton().textContent = mode === "register"
      ? "Create account"
      : mode === "recover"
        ? "Reset password"
        : "Sign in";
  }

  function clearError() {
    authError().textContent = "";
    authError().classList.add("hidden");
  }

  function showError(message: string) {
    authError().textContent = message;
    authError().classList.remove("hidden");
  }

  function clearInfo() {
    if (authInfo) {
      authInfo.textContent = "";
      authInfo.classList.add("hidden");
    }
  }

  function showInfo(message: string) {
    if (authInfo) {
      authInfo.textContent = message;
      authInfo.classList.remove("hidden");
    }
  }

  function switchView(targetId: string) {
    allViews.forEach((view) => {
      view.classList.toggle("hidden", view.id !== targetId);
    });
    navButtons.forEach((btn) => {
      const active = btn.dataset.navTarget === targetId;
      btn.classList.toggle("is-active", active);
      if (active) {
        btn.setAttribute("aria-current", "page");
        const label = btn.querySelector(".nav-label");
        const text = (label ? label.textContent : btn.textContent).trim();
        if (breadcrumbCurrent) breadcrumbCurrent.textContent = text;
        document.title = `${text} · DAT File Converter`;
      } else {
        btn.removeAttribute("aria-current");
      }
    });
    setDrawer(false);
    document.dispatchEvent(new CustomEvent("dat:view-change", { detail: { targetId } }));

    if (targetId === "admin-view") {
      loadAdminUsers();
    } else if (targetId === "audit-view") {
      loadAuditLogs();
    } else if (targetId === "status-view") {
      loadSystemStatus();
    }
  }

  function setupUserSession(user: PublicUser) {
    currentUser = user;
    authView().classList.add("hidden");
    document.body.classList.add("is-authenticated");
    accountStatus().textContent = user.name;
    for (const id of ["sidebar-avatar", "user-avatar"]) {
      const avatar = document.getElementById(id);
      if (avatar) avatar.textContent = initials(user.name || user.email);
    }
    logoutButton.classList.remove("hidden");

    // Display role badge
    userRoleBadge().className = `role-badge ${user.role || "standard"}`;
    userRoleBadge().textContent = user.role === "admin"
      ? "Administrator"
      : user.role === "auditor"
        ? "Auditor"
        : "Standard User";
    userRoleBadge().classList.remove("hidden");

    // Configure Navigation based on RBAC Role
    topbarNav().classList.remove("hidden");
    const isAdmin = user.role === "admin";
    const isAuditor = user.role === "auditor";
    const isStandard = user.role === "standard" || (!isAdmin && !isAuditor);

    requireElement("#nav-btn-converter").classList.toggle("hidden", isAuditor);
    requireElement("#nav-btn-batch").classList.toggle("hidden", isAuditor);
    requireElement("#nav-btn-history").classList.remove("hidden");
    requireElement("#nav-btn-admin").classList.toggle("hidden", !isAdmin);
    requireElement("#nav-btn-audit").classList.toggle("hidden", !isAdmin && !isAuditor);
    requireElement("#nav-btn-status").classList.toggle("hidden", !isAdmin && !isAuditor);
    updateNavGroups();

    // Initial default view
    if (isAuditor) {
      switchView("audit-view");
    } else {
      switchView("converter-view");
    }
  }

  // --- 1. Conversion History: see history-client.ts (Phase 8) ---

  // --- 2. Admin Panel ---
  async function loadAdminUsers() {
    const tbody = document.getElementById("admin-users-table-body");
    if (!tbody) return;
    try {
      const res = await fetch("/api/admin/users");
      if (!res.ok) throw new Error("Could not load users.");
      const data = await res.json();
      const users = data.users || [];
      if (users.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No users found.</td></tr>';
        return;
      }
      tbody.innerHTML = users.map((u: PublicUser) => {
        const lastLogin = u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : "Never";
        const isActive = u.status === "active";
        return `
          <tr data-user-id="${escapeHtml(u.id)}">
            <td><strong>${escapeHtml(u.name)}</strong></td>
            <td>${escapeHtml(u.email)}</td>
            <td>
              <select class="action-select user-role-select" data-user-id="${escapeHtml(u.id)}">
                <option value="standard" ${u.role === 'standard' ? 'selected' : ''}>Standard</option>
                <option value="auditor" ${u.role === 'auditor' ? 'selected' : ''}>Auditor</option>
                <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Administrator</option>
              </select>
            </td>
            <td>
              <span class="badge-status ${isActive ? 'active' : 'disabled'}">${isActive ? 'Active' : 'Disabled'}</span>
            </td>
            <td>${escapeHtml(lastLogin)}</td>
            <td>
              <button class="btn-action toggle-status-btn" data-user-id="${escapeHtml(u.id)}" data-next-status="${isActive ? 'disabled' : 'active'}">
                ${isActive ? 'Disable' : 'Enable'}
              </button>
              <button class="btn-action trigger-reset-btn" data-user-id="${escapeHtml(u.id)}" data-user-email="${escapeHtml(u.email)}">
                Reset Pass
              </button>
            </td>
          </tr>
        `;
      }).join("");

      // Bind dynamic row actions
      tbody.querySelectorAll<HTMLSelectElement>(".user-role-select").forEach((sel) => {
        sel.addEventListener("change", async () => {
          const userId = sel.dataset.userId;
          const newRole = sel.value;
          try {
            const resp = await fetch(`/api/admin/users/${userId}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: newRole })
            });
            if (!resp.ok) {
              const err = await resp.json();
              throw new Error(err.error || "Failed to update role");
            }
            loadAdminUsers();
          } catch (e) {
            alert((e as Error).message);
            loadAdminUsers();
          }
        });
      });

      tbody.querySelectorAll<HTMLButtonElement>(".toggle-status-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const userId = btn.dataset.userId;
          const nextStatus = btn.dataset.nextStatus;
          try {
            const resp = await fetch(`/api/admin/users/${userId}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: nextStatus })
            });
            if (!resp.ok) {
              const err = await resp.json();
              throw new Error(err.error || "Failed to update status");
            }
            loadAdminUsers();
          } catch (e) {
            alert((e as Error).message);
          }
        });
      });

      tbody.querySelectorAll<HTMLButtonElement>(".trigger-reset-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const resetCard = requireElement("#admin-reset-card");
          // Invariant: every .trigger-reset-btn is rendered above with a data-user-id attribute.
          requireElement<HTMLInputElement>("#admin-reset-user-id").value = btn.dataset.userId!;
          requireElement("#admin-reset-target-user").textContent = `Setting new password for: ${btn.dataset.userEmail}`;
          requireElement("#admin-reset-error").classList.add("hidden");
          requireElement<HTMLInputElement>("#admin-reset-password-input").value = "";
          resetCard.classList.remove("hidden");
        });
      });
    } catch {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Unable to load users.</td></tr>';
    }
  }

  // Admin user creation handlers
  const toggleCreateUserBtn = document.getElementById("toggle-create-user-btn");
  const adminCreateUserCard = document.getElementById("admin-create-user-card");
  const cancelCreateUserBtn = document.getElementById("cancel-create-user-btn");
  const adminCreateUserForm = document.querySelector<HTMLFormElement>("#admin-create-user-form");
  const adminCreateError = laterElement("#admin-create-error");

  if (toggleCreateUserBtn && adminCreateUserCard) {
    toggleCreateUserBtn.addEventListener("click", () => {
      adminCreateUserCard.classList.toggle("hidden");
    });
  }

  if (cancelCreateUserBtn && adminCreateUserCard) {
    cancelCreateUserBtn.addEventListener("click", () => {
      adminCreateUserCard.classList.add("hidden");
    });
  }

  if (adminCreateUserForm) {
    adminCreateUserForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      adminCreateError().classList.add("hidden");
      const name = requireElement<HTMLInputElement>("#new-user-name").value.trim();
      const email = requireElement<HTMLInputElement>("#new-user-email").value.trim();
      const role = requireElement<HTMLSelectElement>("#new-user-role").value;
      const password = requireElement<HTMLInputElement>("#new-user-password").value;

      const compErr = validateComplexityClient(password);
      if (compErr) {
        adminCreateError().textContent = compErr;
        adminCreateError().classList.remove("hidden");
        return;
      }

      try {
        const resp = await fetch("/api/admin/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, email, role, password })
        });
        const result = await resp.json();
        if (!resp.ok) throw new Error(result.error || "Failed to create user.");

        adminCreateUserForm.reset();
        presentElement(adminCreateUserCard, "#admin-create-user-card").classList.add("hidden");
        loadAdminUsers();
      } catch (err) {
        adminCreateError().textContent = (err as Error).message;
        adminCreateError().classList.remove("hidden");
      }
    });
  }

  // Admin Password Reset Modal handlers
  const adminResetForm = document.getElementById("admin-reset-form");
  const cancelResetPasswordBtn = document.getElementById("cancel-reset-password-btn");
  const adminResetCard = document.getElementById("admin-reset-card");
  const adminResetError = laterElement("#admin-reset-error");

  if (cancelResetPasswordBtn && adminResetCard) {
    cancelResetPasswordBtn.addEventListener("click", () => {
      adminResetCard.classList.add("hidden");
    });
  }

  if (adminResetForm) {
    adminResetForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      adminResetError().classList.add("hidden");
      const userId = requireElement<HTMLInputElement>("#admin-reset-user-id").value;
      const newPassword = requireElement<HTMLInputElement>("#admin-reset-password-input").value;

      const compErr = validateComplexityClient(newPassword);
      if (compErr) {
        adminResetError().textContent = compErr;
        adminResetError().classList.remove("hidden");
        return;
      }

      try {
        const resp = await fetch(`/api/admin/users/${userId}/reset-password`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ newPassword })
        });
        const result = await resp.json();
        if (!resp.ok) throw new Error(result.error || "Failed to reset password.");

        presentElement(adminResetCard, "#admin-reset-card").classList.add("hidden");
        alert("Password updated successfully.");
      } catch (err) {
        adminResetError().textContent = (err as Error).message;
        adminResetError().classList.remove("hidden");
      }
    });
  }

  const refreshUsersBtn = document.getElementById("refresh-users-btn");
  if (refreshUsersBtn) {
    refreshUsersBtn.addEventListener("click", loadAdminUsers);
  }

  // --- 3. Audit Trail ---
  async function loadAuditLogs() {
    const tbody = document.getElementById("audit-table-body");
    if (!tbody) return;
    try {
      const res = await fetch("/api/audit-logs?limit=100");
      if (!res.ok) throw new Error("Could not load audit logs.");
      const data = await res.json();
      const logs = data.logs || [];
      if (logs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No audit logs recorded yet.</td></tr>';
        return;
      }
      tbody.innerHTML = logs.map((l: AuditEntry) => {
        const counts = l.recordCounts ? `${l.recordCounts.validRecords || 0} valid / ${l.recordCounts.totalRows || 0} rows` : "-";
        const totals = l.controlTotals ? Object.entries(l.controlTotals).map(([k, v]) => `${k}: ${v}`).join(", ") : "-";
        const dateStr = new Date(l.timestamp).toLocaleString();
        return `
          <tr>
            <td>${escapeHtml(dateStr)}</td>
            <td>${escapeHtml(l.userEmail || "System")}</td>
            <td><strong>${escapeHtml(l.action)}</strong></td>
            <td>${escapeHtml(l.reportType || "-")}</td>
            <td>${escapeHtml(counts)}</td>
            <td>${escapeHtml(totals)}</td>
            <td><span class="badge-status ${l.status === 'SUCCESS' ? 'active' : 'disabled'}">${escapeHtml(l.status)}</span></td>
          </tr>
        `;
      }).join("");
    } catch {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Unable to load audit logs.</td></tr>';
    }
  }

  const refreshAuditBtn = document.getElementById("refresh-audit-btn");
  if (refreshAuditBtn) {
    refreshAuditBtn.addEventListener("click", loadAuditLogs);
  }

  // --- 4. System Status ---
  async function loadSystemStatus() {
    try {
      const res = await fetch("/api/admin/system-status");
      if (!res.ok) return;
      const data = await res.json();

      const uptimeHours = Math.floor(data.uptimeSeconds / 3600);
      const uptimeMins = Math.floor((data.uptimeSeconds % 3600) / 60);
      const uptimeSecs = data.uptimeSeconds % 60;
      requireElement("#metric-uptime").textContent = `${uptimeHours}h ${uptimeMins}m ${uptimeSecs}s`;
      requireElement("#metric-node").textContent = data.nodeVersion || "-";

      const memoryMb = Math.round(data.memoryUsage.rss / 1024 / 1024);
      requireElement("#metric-memory").textContent = `${memoryMb} MB RSS`;

      requireElement("#metric-users").textContent = data.totalUsers ?? "-";
      requireElement("#metric-conversions").textContent = data.totalConversions ?? "-";
    } catch {
      // Ignored
    }
  }

  const refreshStatusBtn = document.getElementById("refresh-status-btn");
  if (refreshStatusBtn) {
    refreshStatusBtn.addEventListener("click", loadSystemStatus);
  }

  function escapeHtml(str: unknown) {
    if (typeof str !== "string") return str;
    // Cast and invariant: the pattern matches only the five characters mapped here.
    return str.replace(/[&<>"']/g, (m) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    } as Record<string, string>)[m]!);
  }

  // Replaces the former global DatAuth object.
  export const DatAuth = {
    getCurrentUser: () => currentUser,
    switchView,
    refreshRecentExports: () => {
      if (DatHistory) DatHistory.refresh();
    }
  };

  // Initial session check
  fetch("/api/session")
    .then(async (response) => {
      if (!response.ok) {
        throw new Error("Could not check your sign-in status.");
      }
      return response.json();
    })
    .then((result) => {
      if (result.user) {
        setupUserSession(result.user);
      }
    })
    .catch((error) => showError(error.message));
