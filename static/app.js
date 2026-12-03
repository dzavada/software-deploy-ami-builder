/* Software Deploy & AMI Builder: front end (no build step). */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
const fmtTime = (iso) => iso ? new Date(iso).toLocaleString() : "";

const state = {
  settings: null,
  catalog: null,
  byPath: {},
  selected: [],            // ordered list of package paths
  options: {},             // path -> {key: value}
  collapsed: new Set(),
  repoPath: null,          // selected version path in Repository tab
  editor: { key: null, original: "", folderFiles: [] },
  jobId: null,
  jobTimer: null,
};

async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error(typeof data?.detail === "string" ? data.detail : (data?.detail?.[0]?.msg || `HTTP ${res.status}`));
    err.data = data; err.status = res.status;
    throw err;
  }
  return data;
}

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "err" ? 8000 : 4000);
}

function modal(title, html) {
  $("#modal-title").textContent = title;
  $(".modal-box").style.width = "";
  $("#modal-body").innerHTML = html;
  $("#modal").classList.remove("hidden");
  return $("#modal-body");
}
const closeModal = () => $("#modal").classList.add("hidden");
$("#modal-close").onclick = closeModal;
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });

/* ------------------------------------------------------------------ tabs */
function showTab(name) {
  $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".tab").forEach((t) => t.classList.toggle("active", t.id === `tab-${name}`));
  if (name === "jobs") loadJobs();
  if (name === "repo" && state.catalog) renderRepoTree();
  if (name === "deploy" || name === "repo") refreshIfChanged();
  if (name === "aws") {
    // AWS lists are re-scanned when the tab is opened and they are over 2 minutes old.
    if (Date.now() - (awsCache.at || 0) > 120000) { awsCache.buckets = null; awsCache.amis = {}; awsCache.instances = null; }
    awsCache.at = Date.now();
    renderAwsView();
  }
  try { localStorage.setItem("swdeploy.tab", name); } catch { /* ignore */ }
}
$$("#tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

/* -------------------------------------------------------------- settings */
async function loadSettings() {
  state.settings = await api("GET", "/api/settings");
  const s = state.settings;
  $$("input[name=mode]").forEach((r) => (r.checked = r.value === s.mode));
  $("#s-region").value = s.aws_region; $("#s-profile").value = s.aws_profile;
  $("#s-bucket").value = s.s3_bucket; $("#s-prefix").value = s.s3_prefix;
  $("#s-local").value = s.local_repo; $("#s-presign").value = s.presign_hours;
  $("#s-itype").value = s.default_instance_type; $("#s-profile-def").value = s.default_instance_profile;
  $("#s-subnet").value = s.default_subnet_id; $("#s-sgs").value = s.default_security_group_ids;
  for (const p of ["claude", "openai", "gemini"]) {
    $(`#s-${p}-model`).value = s[`${p}_model`];
    const st = $(`#s-${p}-st`);
    st.textContent = s.ai_configured[p] ? "✓ key configured" : "not configured";
    st.className = s.ai_configured[p] ? "val-ok" : "muted";
  }
  $("#s-bedrock-region").value = s.bedrock_region;
  if (!$("#s-bedrock-model").value || bedrockModels === null) {
    $("#s-bedrock-model").innerHTML = bedrockModels ? bedrockOptions(s.bedrock_model)
      : `<option value="${esc(s.bedrock_model)}">${esc(s.bedrock_model || (s.ai_configured.bedrock ? "Loading models…" : "(click Load to list models)"))}</option>`;
    // With AWS credentials, list every model straight away instead of waiting for Load.
    if (!bedrockModels && s.ai_configured.bedrock) {
      loadBedrockModels().then(() => { $("#s-bedrock-model").innerHTML = bedrockOptions(state.settings.bedrock_model); })
        .catch(() => { /* Load shows the error */ });
    }
  }
  renderAIDefault();
  $("#s-bedrock-st").textContent = s.ai_configured.bedrock ? "· AWS credentials found" : "· no AWS credentials found";
  $("#s-bedrock-st").className = s.ai_configured.bedrock ? "val-ok" : "muted";
  const rs = $("#region-select");
  if (rs && ![...rs.options].some((o) => o.value === s.aws_region)) rs.insertAdjacentHTML("afterbegin", `<option>${esc(s.aws_region)}</option>`);
  if (rs) rs.value = s.aws_region;
  // deploy form defaults (only fill blanks)
  const fill = (id, v) => { if (!$(id).value && v) $(id).value = v; };
  fill("#f-itype", s.default_instance_type); fill("#f-profile", s.default_instance_profile);
  fill("#f-subnet", s.default_subnet_id); fill("#f-sgs", s.default_security_group_ids);
}

async function saveSettings(extra = {}) {
  const body = {
    mode: $("input[name=mode]:checked")?.value,
    aws_region: $("#s-region").value.trim(), aws_profile: $("#s-profile").value.trim(),
    s3_bucket: $("#s-bucket").value.trim(), s3_prefix: $("#s-prefix").value.trim(),
    local_repo: $("#s-local").value.trim(), presign_hours: Number($("#s-presign").value || 6),
    default_instance_type: $("#s-itype").value.trim(), default_instance_profile: $("#s-profile-def").value.trim(),
    default_subnet_id: $("#s-subnet").value.trim(), default_security_group_ids: $("#s-sgs").value.trim(),
    ...extra,
  };
  await api("PUT", "/api/settings", body);
  await loadSettings();
}

/* Settings sub-tabs */
function showSettingsTab(name) {
  $$(".subtabs button").forEach((b) => b.classList.toggle("active", b.dataset.stab === name));
  $$(".stab").forEach((el) => el.classList.toggle("hidden", el.id !== `stab-${name}`));
  try { localStorage.setItem("swdeploy.settingsTab", name); } catch { /* ignore */ }
}
$$(".subtabs button").forEach((b) => (b.onclick = () => showSettingsTab(b.dataset.stab)));
try { const t = localStorage.getItem("swdeploy.settingsTab"); if (t && $(`#stab-${t}`)) showSettingsTab(t); } catch { /* ignore */ }

/* Default AI provider/model: one place, used by the Repository AI assistant. */
const AI_PROVIDERS = ["claude", "openai", "gemini", "bedrock"];
function aiModelFor(p, s = state.settings) { return p === "bedrock" ? s.bedrock_model : s[`${p}_model`]; }
function defaultAIProvider() {
  const s = state.settings;
  if (AI_PROVIDERS.includes(s.ai_provider) && s.ai_configured[s.ai_provider]) return s.ai_provider;
  return AI_PROVIDERS.find((p) => s.ai_configured[p]) || s.ai_provider || "claude";
}
function renderAIDefault() {
  const s = state.settings, sel = $("#s-ai-provider");
  sel.value = AI_PROVIDERS.includes(s.ai_provider) ? s.ai_provider : defaultAIProvider();
  const p = sel.value;
  $("#s-ai-model-view").value = aiModelFor(p) || (p === "bedrock" ? "(choose a Bedrock model below)" : "");
  const st = $("#s-ai-provider-st");
  st.textContent = s.ai_configured[p] ? "✓ ready" : (p === "bedrock" ? "no AWS credentials found" : "add an API key below");
  st.className = s.ai_configured[p] ? "val-ok" : "val-warn";
}
$("#s-ai-provider").onchange = async () => {
  try { await saveAIDefault({ ai_provider: $("#s-ai-provider").value }); toast("Default AI provider saved", "ok"); }
  catch (e) { toast(e.message, "err"); }
};
async function saveAIDefault(changes) {
  await api("PUT", "/api/settings", changes);
  Object.assign(state.settings, changes);
  for (const p of ["claude", "openai", "gemini"]) if (`${p}_model` in changes) $(`#s-${p}-model`).value = changes[`${p}_model`];
  if ("bedrock_model" in changes && bedrockModels) $("#s-bedrock-model").innerHTML = bedrockOptions(changes.bedrock_model);
  renderAIDefault();
}

$("#s-save").onclick = async () => {
  try { await saveSettings(); loadProfiles(); toast("Settings saved", "ok"); await checkConnection(); await loadCatalog(); loadResources(); }
  catch (e) { toast(e.message, "err"); }
};
$("#s-save-ai").onclick = async () => {
  const extra = { bedrock_region: $("#s-bedrock-region").value.trim(), bedrock_model: $("#s-bedrock-model").value,
    ai_provider: $("#s-ai-provider").value };
  if ((extra.bedrock_region || state.settings.aws_region) !== (state.settings.bedrock_region || state.settings.aws_region)) bedrockModels = null;
  for (const p of ["claude", "openai", "gemini"]) {
    extra[`${p}_model`] = $(`#s-${p}-model`).value.trim();
    const k = $(`#s-${p}-key`).value.trim();
    if (k) extra[`${p}_api_key`] = k;
  }
  try {
    await saveSettings(extra);
    $$("#s-claude-key, #s-openai-key, #s-gemini-key").forEach((i) => (i.value = ""));
    toast("AI settings saved", "ok");
  } catch (e) { toast(e.message, "err"); }
};
$("#s-test").onclick = async () => {
  $("#s-test-out").innerHTML = '<span class="spinner"></span>';
  const ok = await checkConnection();
  $("#s-test-out").textContent = ok ? "Connected ✓" : "Failed (see top-right status)";
};

async function checkConnection() {
  const el = $("#conn");
  try {
    const r = await api("GET", "/api/aws/check");
    el.className = `conn ${r.mode === "local" ? "demo" : "ok"}`;
    $("#conn-text").textContent = r.mode === "local" ? `Demo mode · ${r.location}` : `${r.arn.split("/").pop()} · ${r.location} · ${r.region}`;
    el.title = r.mode === "local" ? "Local demo: deployments are simulated." : r.arn;
    return true;
  } catch (e) {
    el.className = "conn err";
    $("#conn-text").textContent = e.message;
    el.title = e.message;
    return false;
  }
}

/* --------------------------------------------------------------- catalog */
const loadSet = (k) => { try { return new Set(JSON.parse(localStorage.getItem(k) || "[]")); } catch { return new Set(); } };
const saveSet = (k, set) => { try { localStorage.setItem(k, JSON.stringify([...set])); } catch { /* ignore */ } };
state.collapsed = loadSet("swdeploy.collapsed");        // Deploy catalog: collapsed categories
state.repoCollapsed = loadSet("swdeploy.repoCollapsed"); // Repository tree: "cat" or "cat/pkg" keys
state.deployTab = "software";                            // "software" | "completion" | package path
state.repoBundle = null;                                 // bundle id open in the Repository tab
const PLAT_LABEL = { linux: "Linux", windows: "Windows" };
const platOf = (v) => (v && v.manifest ? String(v.manifest.platform || "linux").toLowerCase() : null);
const lsGet = (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
state.platform = lsGet("swdeploy.platform", "linux") === "windows" ? "windows" : "linux";  // Deploy target OS
state.repoPlat = ["linux", "windows"].includes(lsGet("swdeploy.repoPlat", "all")) ? lsGet("swdeploy.repoPlat", "all") : "all";

/* Same order as the server: folder name > installer types > YAML 'platform:' > Deploy Target OS. */
function platformFor(path, yamlText = "", files = []) {
  const tokens = new Set((path || "").toLowerCase().split(/[\/_.\-\s]+/));
  if (["windows", "win", "win64", "win32", "win10", "win11", "msvc"].some((t) => tokens.has(t))) return { platform: "windows", why: "the folder name" };
  if (["linux", "el7", "el8", "el9", "el10", "rocky", "rhel", "centos", "alma", "ubuntu", "debian"].some((t) => tokens.has(t))) return { platform: "linux", why: "the folder name" };
  const inst = files.filter((f) => !/\.(ya?ml|md|txt)$/i.test(f));
  const win = inst.filter((f) => /\.(exe|msi|msix|msp|ps1|bat|cmd)$/i.test(f));
  const lin = inst.filter((f) => /\.(run|sh|rpm|deb|tar|tgz|txz|tbz2|bin|appimage)$|\.tar\.(gz|xz|bz2)$/i.test(f));
  if (win.length && !lin.length) return { platform: "windows", why: "the installer files" };
  if (lin.length && !win.length) return { platform: "linux", why: "the installer files" };
  const m = /^platform:\s*["']?(linux|windows)/mi.exec(yamlText || "");
  if (m) return { platform: m[1].toLowerCase(), why: "the YAML" };
  return { platform: state.platform, why: "the Deploy page's Target OS" };
}

function markSeg(root, value) {
  $$("button", root).forEach((b) => {
    const on = b.dataset.plat === value;
    b.classList.toggle("active", on); b.setAttribute("aria-checked", String(on));
  });
}

/* Target OS: filters the catalog and bundles; set automatically from the chosen AMI/instance. */
function setPlatform(p, source = "") {
  if (!PLAT_LABEL[p]) return;
  const changed = p !== state.platform;
  state.platform = p; lsSet("swdeploy.platform", p);
  markSeg($("#platform-seg"), p);
  $("#platform-hint").textContent = source ? `Detected from ${source}` : "";
  if (!changed || !state.catalog) return;
  const drop = state.selected.filter((x) => platOf(state.byPath[x]) && platOf(state.byPath[x]) !== p);
  if (drop.length) {
    state.selected = state.selected.filter((x) => !drop.includes(x));
    toast(`Removed ${drop.length} ${PLAT_LABEL[p === "linux" ? "windows" : "linux"]} package(s): the target is ${PLAT_LABEL[p]}`, "err");
  }
  renderCatalog(); renderBundleCards(); renderSelected();
}
$$("#platform-seg button").forEach((b) => (b.onclick = () => setPlatform(b.dataset.plat)));
markSeg($("#platform-seg"), state.platform);

async function loadCatalog({ quiet = false } = {}) {
  if (!quiet) $("#catalog-tree").innerHTML = '<p class="empty"><span class="spinner"></span> Loading…</p>';
  const prev = state.catalog;
  try {
    state.catalog = await api("GET", "/api/catalog");
  } catch (e) {
    if (quiet) return;   // background refresh: keep showing what we have
    state.catalog = { categories: [], bundles: [], location: "" };
    $("#catalog-tree").innerHTML = `<p class="val-err">${esc(e.message)}</p>`;
    $("#repo-tree").innerHTML = `<p class="val-err">${esc(e.message)}</p>`;
    return;
  }
  state.catalog.bundles ||= [];
  const prevFiles = state.repoPath && state.byPath[state.repoPath] ? JSON.stringify(state.byPath[state.repoPath].files) : null;
  state.byPath = {};
  for (const c of state.catalog.categories) for (const p of c.packages) for (const v of p.versions) state.byPath[v.path] = v;
  state.selected = state.selected.filter((p) => state.byPath[p] && state.byPath[p].valid);
  $("#catalog-location").textContent = state.catalog.location;
  $("#repo-location").textContent = state.catalog.location;
  renderCatalog();
  renderBundleCards();
  renderSelected();
  renderRepoTree();
  if (state.repoPath && state.byPath[state.repoPath]) {
    // A background refresh only redraws the open folder when its files changed,
    // so typing in the editor or the AI panel is not interrupted.
    const changed = JSON.stringify(state.byPath[state.repoPath].files) !== prevFiles;
    if (!quiet || changed) renderRepoFolder(state.repoPath, { keepEditor: true });
  }
  return prev && prev.signature !== state.catalog.signature;
}

/* Auto-refresh: cheap signature check on tab switch, window focus and every 30 s. */
let refreshing = false;
async function refreshIfChanged() {
  if (refreshing || document.hidden || !state.catalog) return;
  refreshing = true;
  try {
    const { signature } = await api("GET", "/api/catalog/signature");
    if (signature !== state.catalog.signature) {
      await loadCatalog({ quiet: true });
      toast("Repository changed: catalog refreshed");
    }
  } catch { /* offline or credentials: the next manual action shows the error */ }
  finally { refreshing = false; }
}
window.addEventListener("focus", refreshIfChanged);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshIfChanged(); });
setInterval(refreshIfChanged, 30000);

function pills(v, { showPlatform = false } = {}) {
  const out = [];
  const plat = platOf(v);
  if (showPlatform && plat === "windows") out.push('<span class="pill win">win</span>');
  if (showPlatform && plat === "linux") out.push('<span class="pill linux">linux</span>');
  if (!v.valid) out.push(`<span class="pill err" title="${esc(v.errors.join("\n"))}">error</span>`);
  else if (v.warnings.length) out.push(`<span class="pill warn" title="${esc(v.warnings.join("\n"))}">warn</span>`);
  else out.push('<span class="pill ok">ready</span>');
  return out.join("");
}

function matches(filter, cat, pkg, v) {
  if (!filter) return true;
  const hay = `${cat.name} ${pkg.name} ${v.version} ${v.manifest?.name || ""} ${v.manifest?.vendor || ""} ${v.manifest?.description || ""}`.toLowerCase();
  return filter.split(/\s+/).every((t) => hay.includes(t));
}

function renderCatalog() {
  const filter = $("#catalog-search").value.trim().toLowerCase();
  const root = $("#catalog-tree");
  const n = state.selected.length;
  $("#sel-count").textContent = n ? `· ${n} selected` : "";
  if (!state.catalog.categories.length) {
    root.innerHTML = '<p class="empty">No software found. Add packages in the Repository tab.</p>';
    return;
  }
  let html = "", hidden = 0;
  const forTarget = (v) => { const pl = platOf(v); return !pl || pl === state.platform; };
  for (const cat of state.catalog.categories) {
    const pkgs = cat.packages.map((p) => ({ ...p, versions: p.versions.filter((v) => {
      if (!matches(filter, cat, p, v)) return false;
      if (!forTarget(v)) { hidden++; return false; }
      return true;
    }) })).filter((p) => p.versions.length);
    if (!pkgs.length) continue;
    const collapsed = state.collapsed.has(cat.name) && !filter;
    const total = pkgs.reduce((a, p) => a + p.versions.length, 0);
    const picked = pkgs.reduce((a, p) => a + p.versions.filter((v) => state.selected.includes(v.path)).length, 0);
    html += `<div class="cat-block ${collapsed ? "collapsed" : ""}">
      <div class="cat-head" data-cat="${esc(cat.name)}" role="button" tabindex="0" aria-expanded="${!collapsed}">
        <span class="caret">${collapsed ? "▸" : "▾"}</span> ${esc(cat.name)}
        ${picked ? `<span class="pill ok-plain">${picked} selected</span>` : ""}<span class="count">${total}</span></div>`;
    if (!collapsed) {
      for (const p of pkgs) {
        html += `<div class="pkg-name">${esc(p.name)}</div>`;
        for (const v of p.versions) {
          const checked = state.selected.includes(v.path) ? "checked" : "";
          const dis = v.valid ? "" : "disabled";
          html += `<label class="ver-row check" style="margin:0" title="${esc(v.manifest?.description || v.path)}">
            <input type="checkbox" data-path="${esc(v.path)}" ${checked} ${dis}>
            <span class="ver">${esc(v.version || "(no version folder)")}</span>
            <span class="pills">${pills(v)}</span></label>`;
        }
      }
    }
    html += "</div>";
  }
  const other = PLAT_LABEL[state.platform === "linux" ? "windows" : "linux"];
  // Packages that only exist for the other OS: offer to start a build for this OS.
  const missingFor = [];
  for (const cat of state.catalog.categories) for (const p of cat.packages) {
    const vs = p.versions.filter((v) => v.manifest);
    if (vs.length && !vs.some(forTarget) && matches(filter, cat, p, vs[0])) missingFor.push({ cat: cat.name, pkg: p.name, from: vs[0] });
  }
  const offer = missingFor.length ? `<div class="plat-offer" style="grid-column:1/-1"><b>No ${PLAT_LABEL[state.platform]} build yet:</b>
    ${missingFor.map((x, i) => `<span class="chip">${esc(x.pkg)} <button type="button" class="link-btn" data-mk-build="${i}">Create ${PLAT_LABEL[state.platform]} version</button></span>`).join(" ")}</div>` : "";
  const note = (hidden ? `<p class="plat-note" style="grid-column:1/-1">${hidden} ${other} package version(s) hidden. Switch <b>Target OS</b> to ${other} to see them.</p>` : "") + offer;
  root.innerHTML = (html || `<p class="empty">No ${PLAT_LABEL[state.platform]} software${filter ? " matches the filter" : ""}.</p>`) + note;
  $$(".cat-head", root).forEach((h) => {
    const toggle = () => {
      const c = h.dataset.cat;
      state.collapsed.has(c) ? state.collapsed.delete(c) : state.collapsed.add(c);
      saveSet("swdeploy.collapsed", state.collapsed); renderCatalog();
    };
    h.onclick = toggle;
    h.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } };
  });
  $$("[data-mk-build]", root).forEach((b) => (b.onclick = () => createBuildFor(missingFor[Number(b.dataset.mkBuild)], state.platform)));
  $$("input[type=checkbox]", root).forEach((cb) => (cb.onchange = () => {
    const p = cb.dataset.path;
    if (cb.checked) { if (!state.selected.includes(p)) state.selected.push(p); }
    else state.selected = state.selected.filter((x) => x !== p);
    renderCatalog(); renderBundleCards(); renderSelected();
  }));
}
$("#catalog-search").addEventListener("input", renderCatalog);
$("#catalog-refresh").onclick = () => loadCatalog();
$("#cat-expand").onclick = () => { state.collapsed.clear(); saveSet("swdeploy.collapsed", state.collapsed); renderCatalog(); };
$("#cat-collapse").onclick = () => {
  state.collapsed = new Set(state.catalog.categories.map((c) => c.name));
  saveSet("swdeploy.collapsed", state.collapsed); renderCatalog();
};

/* Start a build of an existing package for another OS: new <version>-windows (or -linux)
   folder with that OS's template, opened in the Repository with the AI assistant set to it. */
async function createBuildFor(x, platform) {
  const base = String(x.from.version || "1.0").replace(/[-_.]?(windows|win64|win|linux)$/i, "");
  const version = platform === "windows" ? `${base}-windows` : `${base}-linux`;
  if (!confirm(`Create ${x.cat}/${x.pkg}/${version}/ with a ${PLAT_LABEL[platform]} install.yaml template?\n\nThen upload the ${PLAT_LABEL[platform]} installer and finish the YAML (the AI assistant is set to ${PLAT_LABEL[platform]}).`)) return;
  try {
    const r = await api("POST", "/api/package", { category: x.cat, name: x.pkg, version, template: true, platform });
    toast(`Created ${r.path}`, "ok");
    await loadCatalog();
    showTab("repo");
    if (state.byPath[r.path]) await renderRepoFolder(r.path);
    if ($("#ai-prompt")) $("#ai-prompt").value = `Write a ${PLAT_LABEL[platform]} install for ${x.pkg} ${base}. ` +
      `The ${platform === "windows" ? "Linux" : "Windows"} version is in ${x.from.path} for reference. Use the installer file(s) in this folder.`;
  } catch (e) { toast(e.message, "err"); }
}

/* ---------------------------------------------------------------- bundles */
function bundleStatus(b, platform = null) {
  const missing = b.packages.filter((p) => !state.byPath[p.path]).map((p) => p.path);
  const invalid = b.packages.filter((p) => state.byPath[p.path] && !state.byPath[p.path].valid).map((p) => p.path);
  const valid = b.packages.filter((p) => state.byPath[p.path]?.valid).map((p) => p.path);
  const platforms = [...new Set(valid.map((p) => platOf(state.byPath[p])))];
  const usable = platform ? valid.filter((p) => platOf(state.byPath[p]) === platform) : valid;
  const otherOs = platform ? valid.filter((p) => platOf(state.byPath[p]) !== platform) : [];
  const added = usable.length > 0 && usable.every((p) => state.selected.includes(p));
  return { missing, invalid, usable, otherOs, platforms, added };
}

function renderBundleCards() {
  const root = $("#bundle-cards");
  const bundles = state.catalog?.bundles || [];
  if (!bundles.length) {
    root.innerHTML = '<p class="muted small">No bundles yet. Create one in the Repository tab with <b>+ Bundle</b> (for example "2D/3D Artist Workstation").</p>';
    return;
  }
  const shown = bundles.filter((b) => b.error || bundleStatus(b).platforms.includes(state.platform) || !bundleStatus(b).platforms.length);
  const hiddenB = bundles.length - shown.length;
  if (!shown.length) {
    root.innerHTML = `<p class="muted small">No ${PLAT_LABEL[state.platform]} bundles. ${hiddenB} bundle(s) for the other OS are hidden.</p>`;
    return;
  }
  root.innerHTML = shown.map((b) => {
    const st = bundleStatus(b, state.platform);
    const names = b.packages.map((p) => {
      const v = state.byPath[p.path];
      const label = v?.manifest ? `${v.manifest.name} ${v.manifest.version}` : p.path;
      const cls = !v ? "err" : v.valid ? "" : "err";
      return `<span class="chip ${cls}" title="${esc(p.path)}${!v ? " (not in repository)" : v.valid ? "" : " (manifest errors)"}">${esc(label)}</span>`;
    }).join("");
    const problems = [...st.missing.map((p) => `${p} is not in the repository`), ...st.invalid.map((p) => `${p} has manifest errors`),
      ...st.otherOs.map((p) => `${p} is a ${PLAT_LABEL[platOf(state.byPath[p])]} package and is skipped`)];
    return `<div class="bundle-card ${st.added ? "added" : ""}">
      <div class="row"><b>${esc(b.name)}</b><span class="muted small">${b.packages.length} package(s)</span>
        ${st.platforms.map((pl) => `<span class="pill ${pl === "windows" ? "win" : "linux"}">${esc(PLAT_LABEL[pl] || pl)}</span>`).join("")}
        <span style="margin-left:auto"></span>
        ${b.error ? "" : st.added
          ? `<button class="btn ghost small" data-bundle-remove="${esc(b.id)}">Remove</button>`
          : `<button class="btn primary small" data-bundle-add="${esc(b.id)}" ${st.usable.length ? "" : "disabled"}>Add to build</button>`}</div>
      ${b.description ? `<p class="desc">${esc(b.description)}</p>` : ""}
      ${b.error ? `<p class="val-err small">${esc(b.error)}</p>` : `<div class="chips">${names}</div>`}
      ${problems.length ? `<p class="val-warn small">⚠ ${esc(problems.join("; "))}</p>` : ""}</div>`;
  }).join("") + (hiddenB ? `<p class="plat-note">${hiddenB} bundle(s) for the other OS hidden.</p>` : "");
  $$("[data-bundle-add]", root).forEach((btn) => (btn.onclick = () => addBundle(btn.dataset.bundleAdd)));
  $$("[data-bundle-remove]", root).forEach((btn) => (btn.onclick = () => {
    const b = state.catalog.bundles.find((x) => x.id === btn.dataset.bundleRemove);
    const paths = new Set(b.packages.map((p) => p.path));
    state.selected = state.selected.filter((p) => !paths.has(p));
    renderCatalog(); renderBundleCards(); renderSelected();
  }));
}

function addBundle(id) {
  const b = state.catalog.bundles.find((x) => x.id === id);
  if (!b) return;
  const st = bundleStatus(b, state.platform);
  for (const p of b.packages) {
    if (!st.usable.includes(p.path)) continue;
    if (!state.selected.includes(p.path)) state.selected.push(p.path);
    if (Object.keys(p.options || {}).length) state.options[p.path] = { ...(state.options[p.path] || {}), ...p.options };
  }
  renderCatalog(); renderBundleCards(); renderSelected();
  const skipped = st.missing.length + st.invalid.length + st.otherOs.length;
  toast(`Added ${b.name}: ${st.usable.length} package(s)${skipped ? `, ${skipped} skipped` : ""}`, skipped ? "err" : "ok");
}

/* ---------------------------------------------------- deploy software tabs */
function pkgLabel(path) {
  const m = state.byPath[path]?.manifest || {};
  return `${m.name || path.split("/").slice(-2, -1)[0] || path} ${m.version || ""}`.trim();
}

function renderSelected() {
  const order = dependencyOrder(state.selected);
  if (!["software", "completion"].includes(state.deployTab) && !order.includes(state.deployTab)) state.deployTab = "software";
  const amiOn = $("#f-create-ami").checked;
  $("#deploy-tabs").innerHTML =
    `<button type="button" role="tab" data-dtab="software">Software · ${PLAT_LABEL[state.platform]}${order.length ? ` <span class="tab-count">${order.length}</span>` : ""}</button>` +
    order.map((p, i) => `<button type="button" role="tab" data-dtab="${esc(p)}" title="${esc(p)}">
      <span class="tab-order">${i + 1}</span>${esc(pkgLabel(p))}<span class="tab-x" data-tab-remove="${esc(p)}" title="Remove from build" role="button" aria-label="Remove ${esc(pkgLabel(p))}">✕</span></button>`).join("") +
    `<button type="button" role="tab" data-dtab="completion">On completion${amiOn ? ' <span class="tab-count">AMI</span>' : ""}</button>`;
  $$("#deploy-tabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.dtab === state.deployTab);
    b.onclick = (e) => {
      const rm = e.target.closest("[data-tab-remove]");
      if (rm) {
        state.selected = state.selected.filter((x) => x !== rm.dataset.tabRemove);
        renderCatalog(); renderBundleCards(); renderSelected(); return;
      }
      state.deployTab = b.dataset.dtab; renderSelected();
    };
  });
  const isPkg = !["software", "completion"].includes(state.deployTab);
  $("#dtab-software").classList.toggle("hidden", state.deployTab !== "software");
  $("#dtab-completion").classList.toggle("hidden", state.deployTab !== "completion");
  $("#dtab-pkg").classList.toggle("hidden", !isPkg);
  if (isPkg) renderPkgTab(state.deployTab, order);
}

function renderPkgTab(path, order) {
  const v = state.byPath[path];
  const m = v.manifest || {};
  const i = order.indexOf(path);
  const opts = (Array.isArray(m.options) ? m.options : Object.entries(m.options || {}).map(([key, d]) => ({ key, default: d })))
    .filter((o) => o && o.key);
  const vals = state.options[path] || {};
  const optHtml = opts.length ? `<h3>Install options</h3><div class="grid opts">${opts.map((o) => `
      <label>${esc(o.label || o.key)}
        <input data-opt="${esc(o.key)}" value="${esc(vals[o.key] ?? o.default ?? "")}">
        ${o.description ? `<small class="muted">${esc(o.description)}</small>` : ""}</label>`).join("")}</div>`
    : '<p class="muted small">This package has no install options.</p>';
  const deps = (m.depends_on || []).length ? `<div><b>Depends on</b>${esc(m.depends_on.join(", "))}</div>` : "";
  const warns = v.warnings.length ? `<ul class="val-warn small">${v.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : "";
  $("#dtab-pkg").innerHTML = `
    <div class="pkg-tab-head">
      <span class="order" title="Install order">${i + 1}</span>
      <div><div class="title">${esc(m.name)} ${esc(m.version)}</div><div class="muted small">${esc(path)}</div></div>
      <span style="margin-left:auto"></span>
      <button class="btn ghost small" id="pt-edit">Edit YAML</button>
      <button class="btn ghost small danger" id="pt-remove">Remove from build</button>
    </div>
    ${m.description ? `<p class="desc">${esc(m.description)}</p>` : ""}
    <div class="job-meta">
      <div><b>Platform</b>${esc(m.platform || "linux")}</div>
      <div><b>Vendor</b>${esc(m.vendor || "-")}</div>
      <div><b>Install order</b>${i + 1} of ${order.length}</div>${deps}
    </div>
    ${warns}${optHtml}
    <div class="actions">
      ${i > 0 ? `<button class="btn ghost small" id="pt-prev">← ${esc(pkgLabel(order[i - 1]))}</button>` : ""}
      ${i < order.length - 1 ? `<button class="btn ghost small" id="pt-next">${esc(pkgLabel(order[i + 1]))} →</button>`
        : '<button class="btn ghost small" id="pt-next">On completion →</button>'}
    </div>`;
  $$("input[data-opt]", $("#dtab-pkg")).forEach((inp) => (inp.oninput = () => {
    (state.options[path] ||= {})[inp.dataset.opt] = inp.value;
  }));
  $("#pt-edit").onclick = () => { showTab("repo"); renderRepoFolder(path); };
  $("#pt-remove").onclick = () => {
    state.selected = state.selected.filter((x) => x !== path);
    renderCatalog(); renderBundleCards(); renderSelected();
  };
  const go = (t) => { state.deployTab = t; renderSelected(); };
  if ($("#pt-prev")) $("#pt-prev").onclick = () => go(order[i - 1]);
  $("#pt-next").onclick = () => go(i < order.length - 1 ? order[i + 1] : "completion");
}
$("#sel-clear").onclick = () => { state.selected = []; renderCatalog(); renderBundleCards(); renderSelected(); };

function dependencyOrder(paths) {
  const byName = {};
  for (const p of paths) byName[(state.byPath[p].manifest?.name || "").toLowerCase()] ||= p;
  const out = [], seen = new Set();
  const visit = (p, stack) => {
    if (seen.has(p) || stack.includes(p)) return;
    for (const d of state.byPath[p].manifest?.depends_on || []) {
      const t = paths.includes(d) ? d : byName[String(d).toLowerCase()];
      if (t) visit(t, [...stack, p]);
    }
    seen.add(p); out.push(p);
  };
  paths.forEach((p) => visit(p, []));
  return out;
}

/* ------------------------------------------------------------ deploy form */
$$("input[name=source]").forEach((r) => (r.onchange = () => {
  const ami = $("input[name=source]:checked").value === "ami";
  $("#src-ami").classList.toggle("hidden", !ami);
  $("#src-instance").classList.toggle("hidden", ami);
  $("#f-terminate").closest("label").classList.toggle("hidden", !ami);
}));
$("#f-create-ami").onchange = () => {
  renderSelected();
  $("#ami-opts").classList.toggle("hidden", !$("#f-create-ami").checked);
  if (!$("#f-ami-name").value) $("#f-ami-name").value = `vfx-build-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}`;
  if (!$("#f-ami-desc").value) $("#f-ami-desc").value = dependencyOrder(state.selected).map((p) => `${state.byPath[p].manifest.name} ${state.byPath[p].manifest.version}`).join(", ").slice(0, 255);
  if (!$("#tag-rows").children.length) { addTag("Project", ""); addTag("Owner", ""); }
};
function addTag(k = "", v = "") {
  const row = document.createElement("div");
  row.className = "tag-row";
  row.innerHTML = `<input placeholder="Key" value="${esc(k)}"><input placeholder="Value" value="${esc(v)}"><button class="icon-btn" title="Remove">✕</button>`;
  row.querySelector("button").onclick = () => row.remove();
  $("#tag-rows").appendChild(row);
}
$("#tag-add").onclick = () => addTag();

let amiLookup;
$("#f-ami").addEventListener("input", () => {
  clearTimeout(amiLookup);
  const id = $("#f-ami").value.trim();
  $("#ami-info").textContent = "";
  if (!/^ami-[0-9a-f]{8,}$/.test(id)) return;
  amiLookup = setTimeout(async () => {
    try {
      const a = await api("GET", `/api/aws/ami/${id}`);
      if (a.platform && a.name !== "(no AWS credentials)") setPlatform(a.platform, `AMI ${id}`);
      $("#ami-info").textContent = `${a.name || ""} · ${a.platform}${a.architecture ? " · " + a.architecture : ""}${a.size_gb ? " · " + a.size_gb + " GiB" : ""}`;
    } catch (e) { $("#ami-info").textContent = e.message; }
  }, 500);
});

async function loadResources() {
  try {
    const r = await api("GET", "/api/aws/resources");
    const fill = (id, items) => ($(id).innerHTML = (items || []).map((i) => `<option value="${esc(i.id)}">${esc(i.label)}</option>`).join(""));
    fill("#dl-subnets", r.subnets); fill("#dl-sgs", r.security_groups); fill("#dl-profiles", r.instance_profiles);
    fill("#dl-keys", r.key_pairs); fill("#dl-instances", r.instances);
  } catch { /* dropdown hints are optional */ }
}

function deployBody() {
  const source = $("input[name=source]:checked").value;
  const tags = $$("#tag-rows .tag-row").map((r) => {
    const [k, v] = $$("input", r);
    return { Key: k.value.trim(), Value: v.value.trim() };
  }).filter((t) => t.Key);
  const order = dependencyOrder(state.selected);
  const options = {};
  for (const p of order) options[p] = state.options[p] || {};
  return {
    source,
    ami_id: $("#f-ami").value.trim(), instance_id: $("#f-instance").value.trim(),
    instance_type: $("#f-itype").value.trim(), instance_name: $("#f-iname").value.trim(),
    subnet_id: $("#f-subnet").value.trim(), security_group_ids: $("#f-sgs").value.trim(),
    key_name: $("#f-key").value.trim(), instance_profile: $("#f-profile").value.trim(),
    volume_size: $("#f-vol").value ? Number($("#f-vol").value) : null,
    packages: order, options,
    create_ami: $("#f-create-ami").checked,
    ami_name: $("#f-ami-name").value.trim(), ami_description: $("#f-ami-desc").value.trim(),
    reboot: $("#f-reboot").checked, terminate_after: source === "ami" && $("#f-terminate").checked,
    tags,
  };
}

$("#btn-preview").onclick = async () => {
  try {
    const r = await api("POST", "/api/deploy/preview", deployBody());
    modal("Install scripts (in run order)", r.scripts.map((s, i) => `
      <div><h3>${i + 1}. ${esc(s.path)} <span class="muted">(${esc(s.platform)})</span></h3>
      <pre class="out">${esc(s.script)}</pre></div>`).join("") +
      '<p class="muted small">Download URLs are generated as short-lived presigned S3 links when the job runs.</p>');
  } catch (e) { toast(e.message, "err"); }
};

$("#btn-deploy").onclick = async () => {
  const body = deployBody();
  if (!body.packages.length) return toast("Select at least one package.", "err");
  const target = body.source === "ami" ? `a new ${body.instance_type || "instance"} from ${body.ami_id || "?"}` : `instance ${body.instance_id || "?"}`;
  const done = body.create_ami ? `then create AMI "${body.ami_name}"${body.terminate_after ? " and terminate the instance" : ""}` : "and leave the instance running";
  const demo = state.settings.mode === "local" ? "<p class='val-warn'>Demo mode: nothing will be created in AWS.</p>" : "";
  const m = modal("Start deployment?", `
    <p>Install <b>${body.packages.length}</b> package(s) on ${esc(target)}, ${esc(done)}.</p>
    <ol>${body.packages.map((p) => `<li>${esc(p)}</li>`).join("")}</ol>${demo}
    ${body.source === "ami" && state.settings.mode !== "local" ? "<p class='muted small'>EC2 charges apply while the build instance runs.</p>" : ""}
    <div class="actions"><button class="btn ghost" id="dc-cancel">Cancel</button><button class="btn primary" id="dc-go">Start</button></div>`);
  $("#dc-cancel", m).onclick = closeModal;
  $("#dc-go", m).onclick = async () => {
    $("#dc-go", m).disabled = true;
    try {
      const job = await api("POST", "/api/deploy", body);
      closeModal();
      toast("Deployment started", "ok");
      state.jobId = job.id;
      showTab("jobs");
    } catch (e) { closeModal(); toast(e.message, "err"); }
  };
};

/* ------------------------------------------------------------ repository */
function renderRepoTree() {
  const root = $("#repo-tree");
  if (!state.catalog) return;
  const col = state.repoCollapsed;
  // Keep the open package visible even if its group was collapsed.
  if (state.repoPath) {
    const [c, p] = state.repoPath.split("/");
    col.delete(c); col.delete(`${c}/${p}`);
  }
  if (state.repoBundle) col.delete("_bundles");
  const head = (key, label, count, extra = "") => `<div class="cat-head" data-key="${esc(key)}" role="button" tabindex="0" aria-expanded="${!col.has(key)}">
    <span class="caret">${col.has(key) ? "▸" : "▾"}</span> ${label}${extra}<span class="count">${count}</span></div>`;

  const rp = state.repoPlat;
  const okPlat = (v) => rp === "all" || !platOf(v) || platOf(v) === rp;
  markSeg($("#repo-plat"), rp);
  const bundles = (state.catalog.bundles || []).filter((b) => rp === "all" || b.error || !bundleStatus(b).platforms.length || bundleStatus(b).platforms.includes(rp));
  let html = `<div class="cat-block">${head("_bundles", "Bundles", bundles.length)}`;
  if (!col.has("_bundles")) {
    html += bundles.length ? bundles.map((b) => {
      const st = bundleStatus(b);
      const pill = b.error ? '<span class="pill err">error</span>'
        : (st.missing.length || st.invalid.length) ? `<span class="pill warn" title="Some packages are missing or have errors">${st.usable.length}/${b.packages.length}</span>`
        : `<span class="pill ok">${b.packages.length}</span>`;
      return `<div class="ver-row ${state.repoBundle === b.id ? "active" : ""}" data-bundle="${esc(b.id)}">
        <span>${esc(b.name)}</span><span class="pills">${pill}</span></div>`;
    }).join("") : '<p class="muted small" style="padding:2px 0 6px 22px">No bundles yet. Use + Bundle.</p>';
  }
  html += "</div>";

  if (!state.catalog.categories.length) html += '<p class="empty">Empty repository. Click “+ Package”.</p>';
  for (const cat0 of state.catalog.categories) {
    const cat = { ...cat0, packages: cat0.packages.map((p) => ({ ...p, versions: p.versions.filter(okPlat) })).filter((p) => p.versions.length) };
    if (!cat.packages.length) continue;
    const nver = cat.packages.reduce((a, p) => a + p.versions.length, 0);
    const errs = cat.packages.reduce((a, p) => a + p.versions.filter((v) => !v.valid).length, 0);
    html += `<div class="cat-block">${head(cat.name, esc(cat.name), `${cat.packages.length} pkg · ${nver} ver`,
      errs ? ` <span class="pill err" title="Versions with manifest errors">${errs}</span>` : "")}`;
    if (!col.has(cat.name)) {
      for (const p of cat.packages) {
        const key = `${cat.name}/${p.name}`;
        const closed = col.has(key);
        html += `<div class="pkg-name toggle" data-key="${esc(key)}" role="button" tabindex="0" aria-expanded="${!closed}">
          <span class="caret">${closed ? "▸" : "▾"}</span> ${esc(p.name)} <span class="muted small">${p.versions.length}</span></div>`;
        if (closed) continue;
        for (const v of p.versions) {
          html += `<div class="ver-row ${state.repoPath === v.path ? "active" : ""}" data-path="${esc(v.path)}">
            <span class="ver">${esc(v.version || "(root)")}</span><span class="muted small">${v.files.length} file(s)</span>
            <span class="pills">${pills(v, { showPlatform: true })}</span></div>`;
        }
      }
    }
    html += "</div>";
  }
  root.innerHTML = html;
  $$("[data-key]", root).forEach((h) => {
    const toggle = () => {
      const k = h.dataset.key;
      col.has(k) ? col.delete(k) : col.add(k);
      saveSet("swdeploy.repoCollapsed", col); renderRepoTree();
    };
    h.onclick = toggle;
    h.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } };
  });
  $$(".ver-row[data-path]", root).forEach((r) => (r.onclick = () => renderRepoFolder(r.dataset.path)));
  $$(".ver-row[data-bundle]", root).forEach((r) => (r.onclick = () => renderBundleEditor(r.dataset.bundle)));
}
$("#repo-refresh").onclick = () => loadCatalog();
$("#repo-expand").onclick = () => { state.repoCollapsed.clear(); saveSet("swdeploy.repoCollapsed", state.repoCollapsed); renderRepoTree(); };
$("#repo-collapse").onclick = () => {
  const all = ["_bundles"];
  for (const c of state.catalog?.categories || []) { all.push(c.name); for (const p of c.packages) all.push(`${c.name}/${p.name}`); }
  state.repoCollapsed = new Set(all); saveSet("swdeploy.repoCollapsed", state.repoCollapsed);
  state.repoPath = state.repoBundle = null;   // so nothing forces a group open
  renderRepoTree();
};
$("#repo-new-bundle").onclick = () => renderBundleEditor(null);
$$("#repo-plat button").forEach((b) => (b.onclick = () => {
  state.repoPlat = b.dataset.plat; lsSet("swdeploy.repoPlat", state.repoPlat);
  if (state.repoPlat !== "all") {
    setPlatform(state.repoPlat);          // Deploy Target OS follows the Repository filter
    state.aiPlatformPicked = false;       // and so does the AI assistant's Target OS
  }
  renderRepoTree(); syncAIPlatform();
}));

/* Bundle editor: a named set of package versions (+ option presets) stored as _bundles/<id>.yaml. */
function renderBundleEditor(id) {
  if (editorDirty() && !confirm("Discard unsaved YAML changes?")) return;
  const b = id ? state.catalog.bundles.find((x) => x.id === id) : { id: "", name: "", description: "", packages: [] };
  if (!b) return toast("Bundle not found (it may have been deleted).", "err");
  state.editor = { key: null, original: "", folderFiles: [] };
  state.repoPath = null; state.repoBundle = b.id || "__new__";
  renderRepoTree();
  const sel = new Map(b.packages.map((p) => [p.path, { ...(p.options || {}) }]));
  const root = $("#repo-content");
  root.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>${b.id ? `Bundle: ${esc(b.name)}` : "New bundle"}</h2>
        ${b.id ? '<button class="btn ghost small danger" id="bd-delete">Delete bundle</button>' : ""}</div>
      <p class="muted small">A bundle is a named set of software. On the Deploy page, one click adds every package in it,
        with the option values set here. Saved as <code>_bundles/${esc(b.id || "<name>")}.yaml</code> in the repository.</p>
      ${b.error ? `<p class="val-err">${esc(b.error)}</p>` : ""}
      <div class="grid">
        <label>Name <input id="bd-name" value="${esc(b.name)}" placeholder="2D/3D Artist Workstation"></label>
        <label>Description <input id="bd-desc" value="${esc(b.description)}" placeholder="Nuke, Maya, Blender and studio plugins"></label>
      </div>
    </div>
    <div class="bundle-editor">
      <div class="panel">
        <div class="panel-head"><h2>Available software</h2>
          <input type="search" id="bd-filter" placeholder="Filter…" style="max-width:180px"></div>
        <div id="bd-pick" class="tree"></div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2>In this bundle <span class="muted" id="bd-count"></span></h2></div>
        <div id="bd-list"></div>
        <div class="actions"><button class="btn ghost" id="bd-cancel">Cancel</button><button class="btn primary" id="bd-save">Save bundle</button></div>
      </div>
    </div>`;

  const renderPick = () => {
    const f = $("#bd-filter").value.trim().toLowerCase();
    let html = "";
    for (const cat of state.catalog.categories) {
      const pkgs = cat.packages.map((p) => ({ ...p, versions: p.versions.filter((v) => matches(f, cat, p, v)) })).filter((p) => p.versions.length);
      if (!pkgs.length) continue;
      html += `<div class="cat-head static">${esc(cat.name)}</div>`;
      for (const p of pkgs) {
        html += `<div class="pkg-name">${esc(p.name)}</div>`;
        for (const v of p.versions) {
          html += `<label class="ver-row check" style="margin:0"><input type="checkbox" data-pick="${esc(v.path)}" ${sel.has(v.path) ? "checked" : ""}>
            <span class="ver">${esc(v.version || "(root)")}</span><span class="pills">${pills(v, { showPlatform: true })}</span></label>`;
        }
      }
    }
    $("#bd-pick").innerHTML = html || '<p class="empty">Nothing matches.</p>';
    $$("[data-pick]", $("#bd-pick")).forEach((cb) => (cb.onchange = () => {
      if (cb.checked) sel.set(cb.dataset.pick, sel.get(cb.dataset.pick) || {}); else sel.delete(cb.dataset.pick);
      renderList();
    }));
  };
  const ordered = () => {
    const known = [...sel.keys()].filter((p) => state.byPath[p]);
    return [...dependencyOrder(known), ...[...sel.keys()].filter((p) => !state.byPath[p])];
  };
  const renderList = () => {
    const order = ordered();
    $("#bd-count").textContent = order.length ? `(${order.length})` : "";
    const oses = [...new Set(order.map((x) => platOf(state.byPath[x])).filter(Boolean))];
    const mixed = oses.length > 1 ? `<p class="val-warn small">⚠ This bundle mixes Linux and Windows packages. A deployment targets one OS, so only the packages for the target's OS are added. Consider separate Linux and Windows bundles.</p>` : "";
    $("#bd-list").innerHTML = mixed + (order.length ? order.map((path, i) => {
      const v = state.byPath[path];
      const m = v?.manifest || {};
      const opts = (Array.isArray(m.options) ? m.options : Object.entries(m.options || {}).map(([key, d]) => ({ key, default: d }))).filter((o) => o && o.key);
      const vals = sel.get(path) || {};
      return `<div class="sel-card">
        <div class="row"><span class="order">${i + 1}</span><span class="title">${v ? esc(`${m.name || path} ${m.version || ""}`) : esc(path)}</span>
          <span class="muted small">${esc(path)}</span>${v ? pills(v, { showPlatform: true }).split("</span>")[0] + "</span>" : ""}<span style="margin-left:auto"></span>
          ${v && !v.valid ? '<span class="pill err">manifest errors</span>' : ""}${!v ? '<span class="pill err">not in repository</span>' : ""}
          <button class="icon-btn" data-unpick="${esc(path)}" title="Remove">✕</button></div>
        ${opts.length ? `<div class="grid opts">${opts.map((o) => `<label>${esc(o.label || o.key)}
          <input data-bopt="${esc(o.key)}" data-path="${esc(path)}" value="${esc(vals[o.key] ?? "")}" placeholder="${esc(o.default ?? "")}">
          </label>`).join("")}</div><p class="muted small">Leave a field empty to use the package default (shown greyed).</p>` : ""}</div>`;
    }).join("") : '<p class="empty">Tick software on the left to add it.</p>');
    $$("[data-unpick]", $("#bd-list")).forEach((x) => (x.onclick = () => { sel.delete(x.dataset.unpick); renderPick(); renderList(); }));
    $$("[data-bopt]", $("#bd-list")).forEach((inp) => (inp.oninput = () => { sel.get(inp.dataset.path)[inp.dataset.bopt] = inp.value; }));
  };
  $("#bd-filter").addEventListener("input", renderPick);
  renderPick(); renderList();

  $("#bd-cancel").onclick = () => {
    state.repoBundle = null; renderRepoTree();
    root.innerHTML = '<div class="panel"><p class="empty">Select a package version or bundle on the left.</p></div>';
  };
  $("#bd-save").onclick = async () => {
    const body = {
      id: b.id, name: $("#bd-name").value.trim(), description: $("#bd-desc").value.trim(),
      packages: ordered().map((path) => ({ path, options: sel.get(path) || {} })),
    };
    try {
      const r = await api("PUT", "/api/bundles", body);
      toast(`Saved bundle ${body.name}`, "ok");
      await loadCatalog();
      renderBundleEditor(r.id);
    } catch (e) { toast(e.message, "err"); }
  };
  if ($("#bd-delete")) $("#bd-delete").onclick = async () => {
    if (!confirm(`Delete the bundle "${b.name}"? The packages themselves are not deleted.`)) return;
    try {
      await api("DELETE", `/api/bundles/${encodeURIComponent(b.id)}`);
      toast("Bundle deleted", "ok");
      state.repoBundle = null; await loadCatalog();
      root.innerHTML = '<div class="panel"><p class="empty">Bundle deleted.</p></div>';
    } catch (e) { toast(e.message, "err"); }
  };
}

function editorDirty() {
  return state.editor.key && $("#yaml-editor") && $("#yaml-editor").value !== state.editor.original;
}

async function renderRepoFolder(path, { keepEditor = false } = {}) {
  if (!keepEditor && editorDirty() && !confirm("Discard unsaved YAML changes?")) return;
  state.repoBundle = null;
  const v = state.byPath[path];
  if (!v) return;
  state.repoPath = path;
  renderRepoTree();
  const prevText = keepEditor && $("#yaml-editor") ? $("#yaml-editor").value : null;
  const root = $("#repo-content");
  const mfKey = v.manifest_file ? `${path}/${v.manifest_file}` : `${path}/install.yaml`;
  const rows = v.files.map((f) => {
    const isText = /\.(ya?ml|txt|sh|ps1|py|json|md|cfg|ini)$/i.test(f.name);
    return `<tr><td>${esc(f.name)}${f.name === v.manifest_file ? ' <span class="pill ok">manifest</span>' : ""}</td>
      <td class="num">${fmtSize(f.size)}</td><td class="num">${esc(fmtTime(f.modified))}</td>
      <td class="act">${isText ? `<button class="btn ghost small" data-open="${esc(f.key)}">Edit</button>` : ""}
      <button class="btn ghost small danger" data-del="${esc(f.key)}">Delete</button></td></tr>`;
  }).join("");
  const AI_LABELS = { claude: "Claude (Anthropic API)", openai: "OpenAI", gemini: "Gemini (Google)", bedrock: "Amazon Bedrock" };
  const aiProviders = Object.keys(AI_LABELS).map((p) => `<option value="${p}" ${state.settings.ai_configured[p] ? "" : "disabled"}>${AI_LABELS[p]}${state.settings.ai_configured[p] ? "" : (p === "bedrock" ? " (no AWS credentials)" : " (no key)")}</option>`).join("");
  const firstAI = defaultAIProvider();

  root.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>${esc(path)}</h2>
        <button class="btn ghost small danger" id="del-folder">Delete version folder</button></div>
      <table class="files-table"><thead><tr><th>File</th><th>Size</th><th>Modified</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="muted">No files yet.</td></tr>'}</tbody></table>
      <div class="dropzone" id="dropzone">Drop installers or YAML files here, or <u>browse</u>
        <input type="file" id="file-input" multiple hidden>
        <div class="progress hidden" id="up-progress"><div></div></div>
        <div class="small muted" id="up-status"></div></div>
    </div>

    <div class="editor-wrap">
      <div class="panel">
        <div class="toolbar">
          <h2 id="editor-title">${esc(mfKey.split("/").pop())}</h2><span class="dirty hidden" id="dirty">● unsaved</span>
          <span class="spacer"></span>
          <button class="btn ghost small" id="ed-validate">Validate</button>
          <button class="btn ghost small" id="ed-preview">Preview script</button>
          <button class="btn ghost small" id="ed-revert">Revert</button>
          <button class="btn primary small" id="ed-save">Save</button>
        </div>
        <div class="editor-box"><div class="gutter" id="gutter">1</div>
          <textarea id="yaml-editor" class="code" spellcheck="false" placeholder="Loading…"></textarea></div>
        <div class="val-box" id="val-box"></div>
      </div>

      <div class="panel ai-panel">
        <div class="panel-head"><h2>AI assistant</h2></div>
        <label>Provider <select id="ai-provider">${aiProviders}</select></label>
        <label>Target OS <select id="ai-platform"><option value="linux">Linux (bash)</option><option value="windows">Windows (PowerShell)</option></select>
          <small class="muted" id="ai-platform-why"></small></label>
        <label id="ai-model-wrap">Model <input id="ai-model"></label>
        <label id="ai-bedrock-wrap" class="hidden">Bedrock model <span class="muted small" id="ai-bedrock-region"></span>
          <span class="with-btn"><select id="ai-bedrock-model"><option value="">Loading…</option></select>
          <button class="btn ghost small" id="ai-bedrock-refresh" type="button" title="Reload model list">⟳</button></span></label>
        <label>What do you need?
          <textarea id="ai-prompt" placeholder="e.g. Write an install for Houdini 20.5 on Rocky 9 with a SideFX licence server option, using the .tar.gz in this folder."></textarea></label>
        <label class="check"><input type="checkbox" id="ai-include" checked> Include the current YAML for editing</label>
        <button class="btn primary" id="ai-go">Generate YAML</button>
        <div id="ai-out" class="ai-result"></div>
        <p class="muted small">The folder's file names (not contents) and the YAML are sent to the selected provider.</p>
      </div>
    </div>`;

  // file actions
  $$("[data-del]", root).forEach((b) => (b.onclick = async () => {
    if (!confirm(`Delete ${b.dataset.del}?`)) return;
    try { await api("DELETE", `/api/file?key=${encodeURIComponent(b.dataset.del)}`); toast("Deleted", "ok"); await loadCatalog(); }
    catch (e) { toast(e.message, "err"); }
  }));
  $$("[data-open]", root).forEach((b) => (b.onclick = () => {
    if (editorDirty() && !confirm("Discard unsaved changes?")) return;
    openInEditor(b.dataset.open);
  }));
  $("#del-folder").onclick = async () => {
    if (!confirm(`Delete the whole folder ${path}/ and every file in it? This cannot be undone.`)) return;
    try {
      await api("DELETE", `/api/file?key=${encodeURIComponent(path + "/")}`);
      state.repoPath = null; state.editor.key = null;
      root.innerHTML = '<div class="panel"><p class="empty">Folder deleted.</p></div>';
      toast("Folder deleted", "ok"); await loadCatalog();
    } catch (e) { toast(e.message, "err"); }
  };

  // upload
  const dz = $("#dropzone"), fi = $("#file-input");
  dz.onclick = (e) => { if (e.target.tagName !== "INPUT") fi.click(); };
  fi.onchange = () => uploadFiles(path, fi.files);
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("over"); };
  dz.ondragleave = () => dz.classList.remove("over");
  dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove("over"); uploadFiles(path, e.dataTransfer.files); };

  // editor
  const ed = $("#yaml-editor");
  ed.addEventListener("input", () => { updateGutter(); $("#dirty").classList.toggle("hidden", !editorDirty()); });
  ed.addEventListener("change", syncAIPlatform);
  ed.addEventListener("scroll", () => ($("#gutter").scrollTop = ed.scrollTop));
  ed.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); document.execCommand("insertText", false, "  "); }
    if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); saveEditor(); }
  });
  $("#ed-save").onclick = () => saveEditor();
  $("#ed-validate").onclick = () => validateEditor();
  $("#ed-preview").onclick = () => validateEditor(true);
  $("#ed-revert").onclick = () => { ed.value = state.editor.original; updateGutter(); $("#dirty").classList.add("hidden"); };

  // AI
  $("#ai-provider").value = firstAI;
  const fillBedrock = async (force = false) => {
    const sel = $("#ai-bedrock-model");
    const keep = sel.value || state.settings.bedrock_model;
    sel.innerHTML = "<option value=''>Loading models…</option>";
    $("#ai-bedrock-region").textContent = `(${state.settings.bedrock_region || state.settings.aws_region})`;
    try { await loadBedrockModels(force); sel.innerHTML = bedrockOptions(keep); }
    catch (e) { sel.innerHTML = "<option value=''>Could not list models</option>"; toast(e.message, "err"); }
  };
  const setModel = () => {
    const p = $("#ai-provider").value;
    $("#ai-model-wrap").classList.toggle("hidden", p === "bedrock");
    $("#ai-bedrock-wrap").classList.toggle("hidden", p !== "bedrock");
    if (p === "bedrock") fillBedrock();
    else $("#ai-model").value = state.settings[`${p}_model`] || "";
  };
  // Choosing a provider or model here makes it the default everywhere.
  const persist = (changes, msg) => saveAIDefault(changes).then(() => toast(msg, "ok")).catch((e) => toast(e.message, "err"));
  $("#ai-provider").onchange = () => {
    setModel();
    const p = $("#ai-provider").value;
    if (p !== state.settings.ai_provider) persist({ ai_provider: p }, `${AI_LABELS[p]} is now the default AI assistant`);
  };
  setModel();
  $("#ai-model").onchange = () => {
    const p = $("#ai-provider").value, m = $("#ai-model").value.trim();
    if (p !== "bedrock" && m && m !== state.settings[`${p}_model`]) persist({ [`${p}_model`]: m }, `Default ${AI_LABELS[p]} model: ${m}`);
  };
  $("#ai-bedrock-model").onchange = () => {
    const m = $("#ai-bedrock-model").value;
    if (m && m !== state.settings.bedrock_model) persist({ bedrock_model: m }, `Default Bedrock model: ${m}`);
  };
  $("#ai-bedrock-refresh").onclick = () => fillBedrock(true);
  $("#ai-go").onclick = runAI;
  // Target OS for generated YAML: follows the YAML/folder/installers until the user picks one.
  state.aiPlatformPicked = false;
  $("#ai-platform").onchange = () => { state.aiPlatformPicked = true; $("#ai-platform-why").textContent = ""; };
  state.aiPlatformPath = path;

  state.editor.folderFiles = v.files.map((f) => f.name);
  const prevDirty = prevText !== null && prevText !== state.editor.original;
  const openName = state.editor.key ? state.editor.key.split("/").pop() : "";
  const openFile = v.files.find((f) => f.name === openName);
  const changedOnDisk = Boolean(openFile && state.editor.modified && openFile.modified !== state.editor.modified);
  if (prevText !== null && state.editor.key && changedOnDisk && !prevDirty) {
    // Changed in the repository and not edited here: show the latest version.
    await openInEditor(state.editor.key);
    toast(`${openName} was updated in the repository: reloaded the latest version`);
  } else if (prevText !== null && state.editor.key) {
    ed.value = prevText; updateGutter();
    $("#editor-title").textContent = state.editor.key.split("/").pop();
    $("#dirty").classList.toggle("hidden", !editorDirty());
    if (changedOnDisk) {
      $("#val-box").insertAdjacentHTML("afterbegin", `<div class="val-warn" id="changed-banner">⚠ ${esc(openName)} was changed in the repository
        while you were editing. <button class="link-btn" id="load-latest">Load the latest version</button> (discards your edits), or keep editing:
        saving will ask before overwriting.</div>`);
      $("#load-latest").onclick = () => openInEditor(state.editor.key);
    }
  } else if (v.manifest_file) {
    await openInEditor(mfKey);
  } else {
    state.editor = { key: mfKey, original: "", folderFiles: state.editor.folderFiles };
    ed.value = ""; ed.placeholder = "No install.yaml yet. Write one here or ask the AI assistant to generate it."; updateGutter();
  }
  syncAIPlatform();
}

async function openInEditor(key) {
  try {
    const r = await api("GET", `/api/file?key=${encodeURIComponent(key)}`);
    state.editor.key = key; state.editor.original = r.content; state.editor.version = r.version || "";
    state.editor.modified = state.byPath[state.repoPath]?.files.find((f) => f.name === key.split("/").pop())?.modified || "";
    $("#yaml-editor").value = r.content;
    $("#editor-title").textContent = key.split("/").pop();
    $("#dirty").classList.add("hidden");
    $("#val-box").innerHTML = "";
    updateGutter();
    if (/\.ya?ml$/i.test(key)) validateEditor();
    syncAIPlatform();
  } catch (e) { toast(e.message, "err"); }
}

function updateGutter() {
  const n = $("#yaml-editor").value.split("\n").length;
  $("#gutter").textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n");
  $("#gutter").scrollTop = $("#yaml-editor").scrollTop;
}

const WIN_PATH_HINT = '<div class="val-info">ⓘ Windows YAML: write paths in "double quotes" with <b>two backslashes</b>, ' +
  'e.g. <code>default: "C:\\\\Program Files\\\\Vendor"</code>. A single backslash is an escape ("C:\\temp" becomes a TAB). ' +
  'Inside <code>- |</code> PowerShell blocks backslashes are literal: use one.</div>';

function renderValidation(r, box = $("#val-box")) {
  let html = r.ok ? '<div class="val-ok">✓ Manifest is valid</div>' : '<div class="val-err">✕ Manifest has errors</div>';
  const plat = String(r.manifest?.platform || "").toLowerCase() || platformFor(state.repoPath, "", state.editor.folderFiles || []).platform;
  if (plat === "windows") html += WIN_PATH_HINT;
  if (r.errors?.length) html += `<ul class="val-err">${r.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`;
  if (r.warnings?.length) html += `<ul class="val-warn">${r.warnings.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`;
  box.innerHTML = html;
}

async function validateEditor(showScript = false) {
  if (!/\.ya?ml$/i.test(state.editor.key || "")) return;
  try {
    const r = await api("POST", "/api/validate", { content: $("#yaml-editor").value, path: state.repoPath });
    renderValidation(r);
    if (showScript) {
      if (r.script) modal("Rendered install script (default options)", `<pre class="out">${esc(r.script)}</pre>`);
      else toast("Fix the errors first to preview the script.", "err");
    }
  } catch (e) { toast(e.message, "err"); }
}

async function saveEditor(force = false, overwrite = false) {
  const key = state.editor.key;
  if (!key) return;
  const content = $("#yaml-editor").value;
  try {
    const r = await api("PUT", "/api/file", { key, content, force, overwrite, base_version: state.editor.version || "" });
    state.editor.version = r.version || "";
    state.editor.modified = "";   // refreshed from the catalog below
    const saved = typeof r.content === "string" ? r.content : content;
    if (saved !== content) { $("#yaml-editor").value = saved; updateGutter(); toast("Removed a Markdown ``` fence from the YAML", "ok"); }
    state.editor.original = saved;
    $("#dirty").classList.add("hidden");
    if (r.validation) renderValidation(r.validation);
    toast(`Saved ${key}`, "ok");
    await loadCatalog({ quiet: true });
    state.editor.modified = state.byPath[state.repoPath]?.files.find((f) => f.name === key.split("/").pop())?.modified || "";
  } catch (e) {
    if (e.status === 409 && e.data?.conflict) return saveConflict(key, content, e.data, force);
    if (e.status === 422 && e.data?.validation) {
      renderValidation(e.data.validation);
      if (confirm("The manifest has errors and won't be deployable. Save anyway?")) return saveEditor(true, overwrite);
    } else toast(e.message, "err");
  }
}

/* The file changed in the repository after it was opened here: let the user choose. */
function saveConflict(key, mine, data, force) {
  const m = modal("File changed in the repository", `
    <p><b>${esc(key)}</b> was changed in the repository after you opened it (in another tab, by someone else, or by a tool).
      Saving now would replace that version with yours.</p>
    <details open><summary>Version in the repository now</summary><pre class="out" style="max-height:260px">${esc(data.current)}</pre></details>
    <div class="actions">
      <button class="btn ghost" id="cf-cancel">Cancel</button>
      <button class="btn ghost" id="cf-load">Load repository version (discard mine)</button>
      <button class="btn primary" id="cf-overwrite">Overwrite with my version</button></div>`);
  $("#cf-cancel", m).onclick = closeModal;
  $("#cf-load", m).onclick = () => {
    closeModal();
    state.editor.original = data.current; state.editor.version = data.version;
    $("#yaml-editor").value = data.current; updateGutter(); $("#dirty").classList.add("hidden");
    $("#changed-banner")?.remove();
    validateEditor(); toast("Loaded the repository version", "ok");
  };
  $("#cf-overwrite", m).onclick = () => { closeModal(); state.editor.version = data.version; saveEditor(force, true); };
}

function uploadFiles(path, fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const existing = new Set(state.byPath[path]?.files.map((f) => f.name));
  const clash = files.filter((f) => existing.has(f.name)).map((f) => f.name);
  if (clash.length && !confirm(`Overwrite existing file(s): ${clash.join(", ")}?`)) return;
  const fd = new FormData();
  fd.append("path", path);
  files.forEach((f) => fd.append("files", f, f.name));
  const total = files.reduce((a, f) => a + f.size, 0);
  const bar = $("#up-progress"), status = $("#up-status");
  bar.classList.remove("hidden");
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/upload");
  xhr.upload.onprogress = (e) => {
    const pct = e.lengthComputable ? (e.loaded / e.total) * 100 : 0;
    bar.firstElementChild.style.width = `${pct}%`;
    status.textContent = pct >= 100 ? `Transferring to ${state.settings.mode === "local" ? "repository" : "S3"}…` : `Uploading ${files.length} file(s), ${fmtSize(total)} · ${pct.toFixed(0)}%`;
  };
  xhr.onload = () => {
    bar.classList.add("hidden");
    if (xhr.status >= 200 && xhr.status < 300) { status.textContent = ""; toast(`Uploaded ${files.length} file(s)`, "ok"); loadCatalog(); }
    else { let m = xhr.statusText; try { m = JSON.parse(xhr.responseText).detail; } catch { /* */ } status.textContent = ""; toast(`Upload failed: ${m}`, "err"); }
  };
  xhr.onerror = () => { bar.classList.add("hidden"); toast("Upload failed (network error)", "err"); };
  xhr.send(fd);
}

function syncAIPlatform() {
  const sel = $("#ai-platform");
  if (!sel || state.aiPlatformPicked) return;
  const g = state.repoPlat !== "all"
    ? { platform: state.repoPlat, why: "the Repository's Linux/Windows filter" }
    : platformFor(state.repoPath, $("#yaml-editor")?.value || "", state.editor.folderFiles || []);
  sel.value = g.platform;
  $("#ai-platform-why").textContent = `From ${g.why}.`;
}

async function runAI() {
  const btn = $("#ai-go"), out = $("#ai-out");
  syncAIPlatform();
  const body = {
    platform: $("#ai-platform").value,
    provider: $("#ai-provider").value,
    model: $("#ai-provider").value === "bedrock" ? $("#ai-bedrock-model").value : $("#ai-model").value.trim(),
    prompt: $("#ai-prompt").value,
    current_yaml: $("#ai-include").checked ? $("#yaml-editor").value : "", path: state.repoPath,
  };
  if (!state.settings.ai_configured[body.provider]) return toast(body.provider === "bedrock" ? "No AWS credentials found for Bedrock." : "Add an API key for this provider on the Settings page.", "err");
  if (!body.model) return toast("Choose a model.", "err");
  btn.disabled = true;
  out.innerHTML = '<p class="muted"><span class="spinner"></span> Generating…</p>';
  try {
    const r = await api("POST", "/api/ai/generate", body);
    out.innerHTML = `<label>Suggested YAML <span class="muted">(${esc(PLAT_LABEL[r.platform] || "")} · ${esc(r.provider)} · ${esc(r.model)})</span>
        <textarea class="code" id="ai-yaml" spellcheck="false"></textarea></label>
      ${r.note ? `<p class="val-warn small">${esc(r.note)}</p>` : ""}<div id="ai-val" class="val-box"></div>
      <div class="actions"><button class="btn ghost small" id="ai-discard">Discard</button>
        <button class="btn primary small" id="ai-apply">Apply to editor</button></div>`;
    $("#ai-yaml").value = r.yaml;
    renderValidation(r.validation, $("#ai-val"));
    $("#ai-discard").onclick = () => (out.innerHTML = "");
    $("#ai-apply").onclick = () => {
      if (!/\.ya?ml$/i.test(state.editor.key || "")) state.editor.key = `${state.repoPath}/install.yaml`;
      $("#yaml-editor").value = $("#ai-yaml").value;
      $("#editor-title").textContent = state.editor.key.split("/").pop();
      updateGutter(); $("#dirty").classList.toggle("hidden", !editorDirty());
      validateEditor();
      toast("Applied. Review it, then Save.", "ok");
    };
  } catch (e) {
    out.innerHTML = `<p class="val-err">${esc(e.message)}</p>`;
  } finally { btn.disabled = false; }
}

$("#repo-new").onclick = () => {
  const cats = state.catalog?.categories.map((c) => c.name) || [];
  const defaults = ["2D", "3D", "plugins"];
  const all = [...new Set([...cats, ...defaults])];
  const m = modal("New package", `
    <div class="grid">
      <label>Category <input id="np-cat" list="np-cats" placeholder="2D, 3D, plugins…"><datalist id="np-cats">${all.map((c) => `<option value="${esc(c)}">`).join("")}</datalist></label>
      <label>Package name <input id="np-name" placeholder="Houdini"></label>
      <label>Version <input id="np-ver" placeholder="20.5.370"></label>
      <label>Platform <select id="np-plat"><option value="linux">Linux (bash)</option><option value="windows">Windows (PowerShell)</option></select></label>
    </div>
    <p class="muted small">Tip: keep Linux and Windows builds of the same version in separate folders, e.g. <code>20.5.370</code> and <code>20.5.370-windows</code>.</p>
    <label class="check"><input type="checkbox" id="np-tpl" checked> Start with a template install.yaml</label>
    <p class="muted small">Creates <code id="np-path">category/package/version/</code> in the repository. Then upload the installer files and finish the YAML (or ask the AI assistant).</p>
    <div class="actions"><button class="btn ghost" id="np-cancel">Cancel</button><button class="btn primary" id="np-go">Create</button></div>`);
  $("#np-plat", m).value = state.repoPlat !== "all" ? state.repoPlat : state.platform;
  const upd = () => ($("#np-path", m).textContent = [$("#np-cat", m).value, $("#np-name", m).value, $("#np-ver", m).value].filter(Boolean).join("/") + "/");
  $$("input", m).forEach((i) => i.addEventListener("input", upd));
  $("#np-cancel", m).onclick = closeModal;
  $("#np-go", m).onclick = async () => {
    try {
      const r = await api("POST", "/api/package", {
        category: $("#np-cat", m).value.trim(), name: $("#np-name", m).value.trim(),
        version: $("#np-ver", m).value.trim(), template: $("#np-tpl", m).checked,
        platform: $("#np-plat", m).value,
      });
      closeModal();
      const want = $("#np-plat", m).value;
      await loadCatalog();
      const got = platOf(state.byPath[r.path]);
      if ($("#np-tpl", m).checked && got && got !== want) {
        toast(`Created ${r.path}, but the server made a ${PLAT_LABEL[got]} template: it is running old code. Restart it (Ctrl+C, then ./run.sh).`, "err");
        checkServerVersion();
      } else toast(`Created ${r.path} (${PLAT_LABEL[want]} template)`, "ok");
      if (state.byPath[r.path]) await renderRepoFolder(r.path);
    } catch (e) { toast(e.message, "err"); }
  };
};

/* ------------------------------------------------------------------ jobs */
async function loadJobs() {
  try {
    const jobs = await api("GET", "/api/jobs");
    const running = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
    const badge = $("#jobs-badge");
    badge.textContent = running; badge.classList.toggle("hidden", !running);
    $("#jobs-list").innerHTML = jobs.length ? jobs.map((j) => `
      <div class="job-item ${j.id === state.jobId ? "active" : ""}" data-id="${esc(j.id)}">
        <div class="row"><b>${esc(j.id)}</b><span class="status ${esc(j.status)}">${esc(j.status)}</span>
          ${["running", "queued"].includes(j.status) ? "" : `<button class="icon-btn job-del" data-del-job="${esc(j.id)}" title="Delete from history">✕</button>`}</div>
        <div class="pk">${esc(j.packages.join(", "))}</div>
        <div class="row small muted"><span>${esc(fmtTime(j.created))}</span><span>${j.mode === "local" ? "demo" : ""} ${j.create_ami ? "→ AMI" : ""}</span></div>
      </div>`).join("") : '<p class="empty">No deployments yet.</p>';
    $$(".job-item").forEach((el) => (el.onclick = () => { state.jobId = el.dataset.id; loadJobs(); }));
    $$("[data-del-job]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); deleteJob(b.dataset.delJob); }));
    if (!state.jobId && jobs.length) state.jobId = jobs[0].id;
    if (state.jobId) loadJob(state.jobId);
  } catch (e) { toast(e.message, "err"); }
}
$("#jobs-refresh").onclick = loadJobs;

const consoleUrl = (region, frag) => `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#${frag}`;

async function loadJob(id) {
  clearTimeout(state.jobTimer);
  let j;
  try { j = await api("GET", `/api/jobs/${id}`); } catch (e) { $("#job-detail").innerHTML = `<div class="panel val-err">${esc(e.message)}</div>`; return; }
  if (state.jobId !== id) return;
  const live = j.mode !== "local";
  const inst = j.instance_id ? (live ? `<a href="${consoleUrl(j.region, "InstanceDetails:instanceId=" + j.instance_id)}" target="_blank" rel="noopener">${esc(j.instance_id)}</a>` : esc(j.instance_id)) : "-";
  const ami = j.ami_id ? (live ? `<a href="${consoleUrl(j.region, "ImageDetails:imageId=" + j.ami_id)}" target="_blank" rel="noopener">${esc(j.ami_id)}</a>` : esc(j.ami_id)) : (j.create_ami ? "pending" : "not requested");
  const icons = { done: "✓", failed: "✕", running: "◌", pending: "", skipped: "–", cancelled: "–" };
  const openSteps = new Set($$("#job-detail details[open]").map((d) => d.dataset.key));
  const steps = (j.steps || []).map((s, i) => `
    <div class="step ${esc(s.status)}"><div class="ic">${s.status === "running" ? '<span class="spinner"></span>' : (icons[s.status] ?? i + 1)}</div>
      <div><div class="t"><span>${esc(s.title)}</span><span class="muted small">${esc(s.status)}${s.started ? " · " + duration(s.started, s.ended) : ""}</span></div>
        ${s.detail ? `<div class="d">${esc(s.detail)}</div>` : ""}
        ${s.output ? `<details data-key="${esc(s.key)}" ${openSteps.has(s.key) || s.status === "running" || s.status === "failed" ? "open" : ""}><summary>Output</summary><pre class="out">${esc(s.output)}</pre></details>` : ""}
      </div></div>`).join("");
  const tags = (j.request?.tags || []).map((t) => `<code>${esc(t.Key)}=${esc(t.Value)}</code>`).join(" ");
  const failedPkg = ((j.steps || []).find((s) => s.status === "failed" && s.key.startsWith("pkg:"))?.key || "").slice(4);
  $("#job-detail").innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Deployment ${esc(j.id)} <span class="status ${esc(j.status)}">${esc(j.status)}</span></h2>
        ${["running", "queued"].includes(j.status) ? '<button class="btn danger small" id="job-cancel">Cancel</button>' : ""}
        ${["failed", "cancelled"].includes(j.status) && j.request ? `<span class="btn-row">
          ${failedPkg ? `<button class="btn ghost small" id="job-edit">Edit YAML</button>` : ""}
          <button class="btn primary small" id="job-retry">Retry…</button></span>` : ""}
        ${["running", "queued"].includes(j.status) ? "" : '<button class="btn ghost small danger" id="job-delete">Delete</button>'}</div>
      ${j.error ? `<p class="val-err">${esc(j.error)}</p>` : ""}
      ${failedPkg ? `<p class="muted small">Fix <b>${esc(failedPkg)}</b> with <b>Edit YAML</b> and save it, then use <b>Retry</b>: each run reads the latest YAML from the repository.</p>` : ""}
      ${j.mode === "local" ? '<p class="val-warn small">Demo mode: simulated, nothing was created in AWS.</p>' : ""}
      <div class="job-meta">
        <div><b>Source</b>${j.request?.source === "ami" ? "AMI " + esc(j.request.ami_id) : "Existing instance"}</div>
        <div><b>Instance</b>${inst}</div>
        <div><b>Result AMI</b>${ami}</div>
        <div><b>Started</b>${esc(fmtTime(j.created))}</div>
        <div><b>Finished</b>${esc(fmtTime(j.finished)) || "-"}</div>
        <div><b>Region</b>${esc(j.region)}</div>
      </div>
      ${j.create_ami ? `<p class="small" style="margin-top:10px"><span class="muted">AMI name:</span> ${esc(j.request.ami_name)} ${tags ? `<br><span class="muted">Tags:</span> ${tags}` : ""}</p>` : ""}
    </div>
    <div class="panel"><div class="panel-head"><h2>Steps</h2></div><div class="steps">${steps}</div></div>
    <div class="panel"><div class="panel-head"><h2>Log</h2></div><pre class="out">${esc((j.log || []).join("\n"))}</pre></div>`;
  const cb = $("#job-cancel");
  if (cb) cb.onclick = async () => {
    if (!confirm("Cancel this deployment? The current SSM command is cancelled and the instance is left running.")) return;
    try { await api("POST", `/api/jobs/${id}/cancel`); toast("Cancelling…"); } catch (e) { toast(e.message, "err"); }
  };
  const eb = $("#job-edit");
  if (eb) eb.onclick = async () => {
    if (!state.byPath[failedPkg]) await loadCatalog();
    if (!state.byPath[failedPkg]) return toast(`${failedPkg} is no longer in the repository.`, "err");
    showTab("repo"); renderRepoFolder(failedPkg);
  };
  const rb = $("#job-retry");
  if (rb) rb.onclick = () => retryJob(j);
  const db = $("#job-delete");
  if (db) db.onclick = () => deleteJob(j.id);
  if (["running", "queued"].includes(j.status) && $("#tab-jobs").classList.contains("active")) {
    state.jobTimer = setTimeout(() => loadJobs(), 3000);
  }
}

/* Job history clean-up. Only removes the record here; AWS resources are untouched. */
function forgetSelected(ids) {
  if (ids.includes(state.jobId)) { state.jobId = null; $("#job-detail").innerHTML = ""; }
}
async function deleteJob(id) {
  if (!confirm(`Delete deployment ${id} from the history?\n\nThis only removes the record. Instances and AMIs in AWS are not touched.`)) return;
  try {
    await api("DELETE", `/api/jobs/${encodeURIComponent(id)}`);
    forgetSelected([id]); toast("Deployment deleted", "ok"); loadJobs();
  } catch (e) { toast(e.message, "err"); }
}
$("#jobs-clear").onclick = () => {
  const m = modal("Clear deployment history", `
    <p>Remove old deployments from this list. Running jobs are kept. Instances and AMIs in AWS are <b>not</b> touched.</p>
    <div class="actions"><button class="btn ghost" id="cj-cancel">Cancel</button>
      <button class="btn ghost" id="cj-failed">Failed &amp; cancelled only</button>
      <button class="btn primary" id="cj-all">All finished</button></div>`);
  const go = async (which) => {
    try {
      const r = await api("POST", "/api/jobs/clear", { which });
      closeModal(); forgetSelected(r.deleted);
      toast(`Deleted ${r.deleted.length} deployment(s)`, "ok"); loadJobs();
    } catch (e) { toast(e.message, "err"); }
  };
  $("#cj-cancel", m).onclick = closeModal;
  $("#cj-failed", m).onclick = () => go("failed");
  $("#cj-all", m).onclick = () => go("finished");
};

/* Re-run a failed job with the current YAML from the repository. */
function retryJob(j) {
  const req = j.request;
  const done = new Set((j.steps || []).filter((s) => s.status === "done" && s.key.startsWith("pkg:")).map((s) => s.key.slice(4)));
  const remaining = req.packages.filter((p) => !done.has(p));
  const canResume = j.mode === "local" || Boolean(j.instance_id);
  const fromAmi = req.source === "ami";
  const m = modal("Retry deployment", `
    <p>The retry reads the <b>current</b> install.yaml for each package, so any fixes you saved are used.</p>
    ${canResume ? `<div class="panel" style="margin:0 0 10px"><b>Resume on ${esc(j.instance_id || "the same instance")}</b>
      <p class="small muted">Installs ${remaining.length ? esc(remaining.join(", ")) : "the packages again"}${done.size ? ` (skips ${esc([...done].join(", "))}, already installed)` : ""}, then continues with the same completion settings.</p>
      <button class="btn primary small" id="rt-resume">Resume</button></div>` : ""}
    <div class="panel" style="margin:0"><b>${fromAmi ? `Start over from ${esc(req.ami_id)}` : `Run everything again on ${esc(req.instance_id)}`}</b>
      <p class="small muted">${fromAmi ? "Launches a new build instance and installs all packages. The old instance is left as it is." : "Installs all packages again."}</p>
      <button class="btn ghost small" id="rt-full">${fromAmi ? "Start over" : "Run all"}</button></div>
    <div class="actions"><button class="btn ghost small" id="rt-form">Open in deploy form instead</button><button class="btn ghost" id="rt-cancel">Cancel</button></div>`);
  const go = async (body) => {
    try {
      await loadCatalog();
      const job = await api("POST", "/api/deploy", body);
      closeModal(); toast("Retry started", "ok");
      state.jobId = job.id; loadJobs();
    } catch (e) { toast(e.message, "err"); }
  };
  $("#rt-cancel", m).onclick = closeModal;
  const rs = $("#rt-resume", m);
  if (rs) rs.onclick = () => go({
    ...req, source: j.instance_id ? "instance" : req.source, instance_id: j.instance_id || req.instance_id,
    packages: remaining.length ? remaining : req.packages,
  });
  $("#rt-full", m).onclick = () => go({ ...req });
  $("#rt-form", m).onclick = () => { closeModal(); loadIntoForm(req); };
}

function loadIntoForm(req) {
  $$("input[name=source]").forEach((r) => (r.checked = r.value === req.source));
  $("input[name=source]:checked").dispatchEvent(new Event("change"));
  const set = (id, v) => { if (v !== undefined && v !== null) $(id).value = v; };
  set("#f-ami", req.ami_id); set("#f-instance", req.instance_id); set("#f-itype", req.instance_type);
  set("#f-iname", req.instance_name); set("#f-subnet", req.subnet_id); set("#f-sgs", req.security_group_ids);
  set("#f-key", req.key_name); set("#f-profile", req.instance_profile); set("#f-vol", req.volume_size ?? "");
  $("#f-create-ami").checked = !!req.create_ami;
  $("#ami-opts").classList.toggle("hidden", !req.create_ami);
  set("#f-ami-name", req.ami_name); set("#f-ami-desc", req.ami_description);
  $("#f-reboot").checked = !!req.reboot; $("#f-terminate").checked = !!req.terminate_after;
  $("#tag-rows").innerHTML = ""; (req.tags || []).forEach((t) => addTag(t.Key, t.Value));
  const jobOs = platOf(state.byPath[req.packages.find((p) => state.byPath[p])]);
  if (jobOs) setPlatform(jobOs);
  state.selected = req.packages.filter((p) => state.byPath[p]);
  state.options = { ...state.options, ...(req.options || {}) };
  state.deployTab = "software";
  renderCatalog(); renderBundleCards(); renderSelected();
  showTab("deploy");
  toast("Loaded into the deploy form", "ok");
}

function duration(a, b) {
  const s = Math.max(0, Math.round(((b ? new Date(b) : new Date()) - new Date(a)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/* ======================================================= AWS explorer === */
const awsCache = { buckets: null, amis: {}, instances: null };
const amiState = { scope: "self", q: "" };

async function loadRegions() {
  try {
    const r = await api("GET", "/api/aws/regions");
    const sel = $("#region-select");
    sel.innerHTML = r.regions.map((x) => `<option ${x === r.current ? "selected" : ""}>${esc(x)}</option>`).join("");
    if (!r.regions.includes(r.current)) sel.insertAdjacentHTML("afterbegin", `<option selected>${esc(r.current)}</option>`);
    $("#dl-regions").innerHTML = r.regions.map((x) => `<option value="${esc(x)}">`).join("");
  } catch { /* region list is optional */ }
}

async function loadProfiles() {
  try {
    const r = await api("GET", "/api/aws/profiles");
    const sel = $("#profile-select");
    const list = r.profiles.filter((p) => p !== "default");
    sel.innerHTML = `<option value="">default credentials</option>` +
      list.map((p) => `<option value="${esc(p)}">${esc(p.trim())}</option>`).join("");
    if (r.current && !list.includes(r.current)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(r.current)}">${esc(r.current)}</option>`);
    sel.value = r.current || "";
    $("#dl-profiles-aws").innerHTML = list.map((p) => `<option value="${esc(p)}">`).join("");
  } catch { /* optional */ }
}

$("#profile-select").onchange = async () => {
  const profile = $("#profile-select").value;
  try {
    await api("PUT", "/api/settings", { aws_profile: profile });
    await loadSettings();
    awsCache.buckets = null; awsCache.amis = {}; awsCache.instances = null; bedrockModels = null;
    toast(`Using ${profile ? "profile " + profile : "default credentials"}`, "ok");
    loadRegions();
    const ok = await checkConnection();
    loadResources();
    if (ok) loadCatalog();
    if ($("#tab-aws").classList.contains("active")) renderAwsView();
  } catch (e) { toast(e.message, "err"); }
};

$("#region-select").onchange = async () => {
  const region = $("#region-select").value;
  try {
    await api("PUT", "/api/settings", { aws_region: region });
    await loadSettings();
    awsCache.buckets = null; awsCache.amis = {}; awsCache.instances = null;
    toast(`Region set to ${region}`, "ok");
    checkConnection(); loadResources();
    if ($("#tab-aws").classList.contains("active")) renderAwsView();
  } catch (e) { toast(e.message, "err"); }
};

function awsView() { return $("input[name=awsview]:checked").value; }
$$("input[name=awsview]").forEach((r) => (r.onchange = renderAwsView));

function renderAwsView() {
  $("#aws-region-label").textContent = state.settings.aws_region;
  const box = $("#aws-view");
  const v = awsView();
  if (v === "buckets") renderBuckets(box, { onPick: useBucket, pickLabel: "Use as repository" });
  if (v === "amis") renderAmis(box, { onPick: useAmi, pickLabel: "Use as base AMI" });
  if (v === "instances") renderInstances(box, { onPick: useInstance, pickLabel: "Deploy to this" });
}

const loading = (box, what) => (box.innerHTML = `<p class="muted"><span class="spinner"></span> Scanning ${what}…</p>`);
const failed = (box, e) => (box.innerHTML = `<p class="val-err">${esc(e.message)}</p>
  <p class="muted small">Scanning needs AWS credentials on the machine running this server (aws configure / AWS_PROFILE in Settings).</p>`);

/* ---- S3 buckets */
async function renderBuckets(box, { onPick, pickLabel, force = false }) {
  box.innerHTML = `<div class="res-toolbar">
      <input type="search" placeholder="Filter buckets…" class="flt">
      <label class="check"><input type="checkbox" class="ro"> Only buckets in ${esc(state.settings.aws_region)}</label>
      <button class="btn ghost small rf">⟳ Rescan</button></div><div class="res-body"></div>`;
  const body = $(".res-body", box);
  const draw = () => {
    const f = $(".flt", box).value.toLowerCase(), ro = $(".ro", box).checked;
    const rows = awsCache.buckets.filter((b) => b.name.toLowerCase().includes(f) && (!ro || b.region === state.settings.aws_region));
    body.innerHTML = rows.length ? `<div class="res-scroll"><table class="res-table"><thead><tr><th>Bucket</th><th>Region</th><th>Created</th><th></th></tr></thead><tbody>
      ${rows.map((b) => `<tr><td>${esc(b.name)}${b.name === state.settings.s3_bucket ? ' <span class="pill ok">current repo</span>' : ""}</td>
        <td class="mono">${esc(b.region)}</td><td class="mono">${esc(fmtTime(b.created))}</td>
        <td class="act"><button class="btn small" data-b="${esc(b.name)}">${esc(pickLabel)}</button></td></tr>`).join("")}
      </tbody></table></div><p class="muted small">${rows.length} of ${awsCache.buckets.length} bucket(s)</p>` : '<p class="empty">No buckets match.</p>';
    $$("[data-b]", body).forEach((btn) => (btn.onclick = () => onPick(awsCache.buckets.find((b) => b.name === btn.dataset.b))));
  };
  $(".flt", box).oninput = draw; $(".ro", box).onchange = draw;
  $(".rf", box).onclick = () => renderBuckets(box, { onPick, pickLabel, force: true });
  if (!awsCache.buckets || force) {
    loading(body, "S3 buckets");
    try { awsCache.buckets = (await api("GET", "/api/aws/buckets")).buckets; } catch (e) { return failed(body, e); }
  }
  draw();
}

async function useBucket(b) {
  const switchMode = state.settings.mode !== "aws";
  const msg = `Use s3://${b.name} as the software repository?` + (switchMode ? "\n\nThis also switches from Local demo to AWS mode." : "");
  if (!confirm(msg)) return;
  try {
    await api("PUT", "/api/settings", { s3_bucket: b.name, mode: "aws" });
    await loadSettings(); closeModal();
    toast(`Repository set to s3://${b.name}`, "ok");
    if (b.region && b.region !== state.settings.aws_region) toast(`Note: bucket is in ${b.region}; deployments use ${state.settings.aws_region}. That works (presigned URLs), but cross-region transfer costs apply.`);
    checkConnection(); loadCatalog();
    if ($("#tab-aws").classList.contains("active")) renderAwsView();
  } catch (e) { toast(e.message, "err"); }
}

/* ---- AMIs */
async function renderAmis(box, { onPick, pickLabel }) {
  box.innerHTML = `<div class="res-toolbar">
      <div class="seg" style="margin:0">
        <label><input type="radio" name="amiscope-${box.id}" value="self"> Owned by me</label>
        <label><input type="radio" name="amiscope-${box.id}" value="shared"> Shared with me</label>
        <label><input type="radio" name="amiscope-${box.id}" value="public"> Public / Marketplace</label></div>
      <input type="search" class="q" placeholder="Name contains… (e.g. Rocky-9, vfx-build)" value="${esc(amiState.q)}">
      <button class="btn small go">Search</button></div>
    <div class="presets"></div><div class="res-body"></div>`;
  $$(`input[name="amiscope-${box.id}"]`, box).forEach((r) => {
    r.checked = r.value === amiState.scope;
    r.onchange = () => { amiState.scope = r.value; run(); };
  });
  const body = $(".res-body", box);
  const run = async (force = false) => {
    amiState.q = $(".q", box).value.trim();
    const key = `${state.settings.aws_region}|${amiState.scope}|${amiState.q}`;
    $(".presets", box).innerHTML = amiState.scope === "public"
      ? (awsCache.presets || []).map((p) => `<button class="btn ghost small" data-q="${esc(p.q)}">${esc(p.label)}</button>`).join("") : "";
    $$("[data-q]", box).forEach((b) => (b.onclick = () => { $(".q", box).value = b.dataset.q; run(); }));
    if (amiState.scope === "public" && amiState.q.length < 3) {
      body.innerHTML = '<p class="empty">Pick a preset or type at least 3 characters of an AMI name to search public images.</p>';
      if (!awsCache.presets) { try { awsCache.presets = (await api("GET", "/api/aws/amis?scope=self")).presets; run(); } catch { /* */ } }
      return;
    }
    if (!awsCache.amis[key] || force) {
      loading(body, "AMIs");
      try {
        const r = await api("GET", `/api/aws/amis?scope=${amiState.scope}&q=${encodeURIComponent(amiState.q)}`);
        awsCache.amis[key] = r.amis; awsCache.presets = r.presets;
        if (amiState.scope === "public") $(".presets", box).innerHTML = r.presets.map((p) => `<button class="btn ghost small" data-q="${esc(p.q)}">${esc(p.label)}</button>`).join("");
        $$("[data-q]", box).forEach((b) => (b.onclick = () => { $(".q", box).value = b.dataset.q; run(); }));
      } catch (e) { return failed(body, e); }
    }
    const rows = awsCache.amis[key];
    body.innerHTML = rows.length ? `<div class="res-scroll"><table class="res-table"><thead><tr><th>AMI</th><th>Name</th><th>Platform</th><th>Root</th><th>Created</th><th></th></tr></thead><tbody>
      ${rows.map((a) => `<tr><td class="mono">${esc(a.id)}</td>
        <td>${esc(a.tag_name || a.name)}${a.tags["swdeploy:job"] ? ' <span class="pill ok">swdeploy</span>' : ""}
          <div class="sub">${esc(a.tag_name ? a.name : a.description)}</div>
          ${a.tags["swdeploy:packages"] ? `<div class="sub">📦 ${esc(a.tags["swdeploy:packages"])}</div>` : ""}</td>
        <td>${a.platform === "windows" ? '<span class="pill win">windows</span>' : esc(a.platform_details || "linux")}<div class="sub">${esc(a.arch)} · ${esc(a.owner)}</div></td>
        <td class="mono">${a.root_size ? a.root_size + " GiB" : ""}</td>
        <td class="mono">${esc(fmtTime(a.created))}${a.state !== "available" ? `<div class="sub">${esc(a.state)}</div>` : ""}</td>
        <td class="act"><button class="btn small" data-a="${esc(a.id)}">${esc(pickLabel)}</button></td></tr>`).join("")}
      </tbody></table></div><p class="muted small">${rows.length} AMI(s), newest first${rows.length >= 200 ? " (showing the newest 200, so narrow the search)" : ""}</p>`
      : '<p class="empty">No AMIs found.</p>';
    $$("[data-a]", body).forEach((btn) => (btn.onclick = () => onPick(rows.find((a) => a.id === btn.dataset.a))));
  };
  $(".go", box).onclick = () => run(true);
  $(".q", box).onkeydown = (e) => { if (e.key === "Enter") run(true); };
  run();
}

function useAmi(a) {
  closeModal();
  $("input[name=source][value=ami]").checked = true;
  $("input[name=source][value=ami]").dispatchEvent(new Event("change"));
  $("#f-ami").value = a.id;
  $("#f-ami").dispatchEvent(new Event("input"));
  if (a.root_size && !$("#f-vol").value) $("#f-vol").placeholder = `AMI default (${a.root_size} GiB)`;
  showTab("deploy");
  toast(`Base AMI: ${a.name || a.id}`, "ok");
}

/* ---- Instances */
async function renderInstances(box, { onPick, pickLabel, force = false }) {
  box.innerHTML = `<div class="res-toolbar"><input type="search" class="flt" placeholder="Filter by name, ID, type…">
    <button class="btn ghost small rf">⟳ Rescan</button></div><div class="res-body"></div>`;
  const body = $(".res-body", box);
  const draw = () => {
    const f = $(".flt", box).value.toLowerCase();
    const rows = awsCache.instances.filter((i) => `${i.id} ${i.name} ${i.type} ${i.image_id}`.toLowerCase().includes(f));
    body.innerHTML = rows.length ? `<div class="res-scroll"><table class="res-table"><thead><tr><th>Instance</th><th>State</th><th>SSM</th><th>Type</th><th>Source AMI</th><th></th></tr></thead><tbody>
      ${rows.map((i) => `<tr><td>${esc(i.name || "(no name)")}<div class="sub mono">${esc(i.id)} · ${esc(i.private_ip || "")}</div></td>
        <td class="state-${esc(i.state)}">${esc(i.state)}<div class="sub">${esc(i.platform)}</div></td>
        <td class="ssm-${esc((i.ssm || "").split(" ")[0])}">${esc(i.ssm || "?")}<div class="sub">${esc(i.profile || "no instance profile")}</div></td>
        <td class="mono">${esc(i.type)}</td><td class="mono">${esc(i.image_id)}</td>
        <td class="act"><button class="btn small" data-i="${esc(i.id)}" ${i.ssm && i.ssm !== "Online" && i.state === "running" ? 'title="Not online in SSM: deployment will wait up to 20 min"' : ""}>${esc(pickLabel)}</button></td></tr>`).join("")}
      </tbody></table></div><p class="muted small">${rows.length} instance(s). Deploying needs SSM status <b>Online</b>; stopped instances are started automatically.</p>`
      : '<p class="empty">No instances found in this region.</p>';
    $$("[data-i]", body).forEach((btn) => (btn.onclick = () => onPick(awsCache.instances.find((i) => i.id === btn.dataset.i))));
  };
  $(".flt", box).oninput = draw;
  $(".rf", box).onclick = () => renderInstances(box, { onPick, pickLabel, force: true });
  if (!awsCache.instances || force) {
    loading(body, "EC2 instances");
    try { awsCache.instances = (await api("GET", "/api/aws/instances")).instances; } catch (e) { return failed(body, e); }
  }
  draw();
}

$("#f-instance").addEventListener("change", () => {
  const i = (awsCache.instances || []).find((x) => x.id === $("#f-instance").value.trim());
  if (i?.platform) setPlatform(i.platform, `instance ${i.id}`);
});
function useInstance(i) {
  closeModal();
  $("input[name=source][value=instance]").checked = true;
  $("input[name=source][value=instance]").dispatchEvent(new Event("change"));
  $("#f-instance").value = i.id;
  if (i.platform) setPlatform(i.platform, `instance ${i.id}`);
  showTab("deploy");
  toast(`Target instance: ${i.name || i.id}`, "ok");
}

/* ---- pickers */
function picker(title, renderer, onPick, pickLabel) {
  const body = modal(title, '<div id="picker-box"></div>');
  $(".modal-box").style.width = "min(1100px, 100%)";
  renderer($("#picker-box", body), { onPick, pickLabel });
}
$("#pick-ami").onclick = () => picker(`Choose a base AMI (${state.settings.aws_region})`, renderAmis, useAmi, "Select");
$("#pick-instance").onclick = () => picker(`Choose an instance (${state.settings.aws_region})`, renderInstances, useInstance, "Select");
$("#pick-bucket").onclick = () => picker("Choose the software repository bucket", renderBuckets, useBucket, "Select");

/* ======================================================= Bedrock models === */
let bedrockModels = null;
let bedrockLoading = null; // in-flight request, shared by the Settings page and the AI assistant
async function loadBedrockModels(force = false) {
  if (bedrockModels && !force) return bedrockModels;
  if (!bedrockLoading || force) {
    bedrockLoading = api("GET", "/api/bedrock/models")
      .then((r) => (bedrockModels = r.models))
      .finally(() => { bedrockLoading = null; });
  }
  return bedrockLoading;
}
function bedrockOptions(selected) {
  const groups = {};
  for (const m of bedrockModels || []) (groups[m.provider || "Other"] ||= []).push(m);
  const tag = (m) => (m.kind === "inference profile" ? " · profile" : m.kind === "application profile" ? " · your profile" : "")
    + (m.legacy ? " · legacy" : "");
  const opts = Object.entries(groups).map(([prov, ms]) => `<optgroup label="${esc(prov)} (${ms.length})">${ms.map((m) =>
    `<option value="${esc(m.id)}" ${m.id === selected ? "selected" : ""}>${esc(m.name)}${tag(m)} (${esc(m.id)})</option>`).join("")}</optgroup>`).join("");
  // Keep a saved model that is no longer listed (other region, access removed) selectable.
  const missing = selected && !(bedrockModels || []).some((m) => m.id === selected)
    ? `<option value="${esc(selected)}" selected>${esc(selected)} (not listed in this region)</option>` : "";
  const total = (bedrockModels || []).length;
  return `<option value="">Select a model… (${total} available, ${Object.keys(groups).length} providers)</option>` + missing + opts;
}
$("#s-bedrock-load").onclick = async () => {
  const sel = $("#s-bedrock-model");
  sel.innerHTML = "<option>Loading…</option>";
  try { await loadBedrockModels(true); sel.innerHTML = bedrockOptions(state.settings.bedrock_model); }
  catch (e) { sel.innerHTML = `<option value="${esc(state.settings.bedrock_model)}">${esc(state.settings.bedrock_model || "(none)")}</option>`; toast(e.message, "err"); }
};

/* ----------------------------------------------------------------- theme */
const THEMES = ["system", "light", "dark"];
function applyTheme(t) {
  if (t === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  $("#theme-btn").textContent = { system: "◐", light: "☀", dark: "☾" }[t];
  $("#theme-btn").title = `Theme: ${t} (click to change)`;
}
let theme = "system";
try { theme = localStorage.getItem("swdeploy.theme") || "system"; } catch { /* */ }
applyTheme(theme);
$("#theme-btn").onclick = () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  try { theme === "system" ? localStorage.removeItem("swdeploy.theme") : localStorage.setItem("swdeploy.theme", theme); } catch { /* */ }
  applyTheme(theme);
};

/* ---------------------------------------------- stale server detection */
// The page is served fresh from disk, but Python changes only apply after the server restarts.
async function checkServerVersion() {
  let stale = false, why = "";
  try {
    const v = await api("GET", "/api/version");
    stale = v.stale; why = "its Python code changed after it started";
  } catch (e) {
    if (e.status === 404) { stale = true; why = "it was started before this version of the tool"; }
  }
  const b = $("#stale-banner");
  b.classList.toggle("hidden", !stale);
  if (stale) b.innerHTML = `<b>Restart the server:</b> ${why}, so some features (such as Windows templates and the AI Target OS) won't work yet. ` +
    "In the server's terminal press <b>Ctrl+C</b>, then run <code>./run.sh</code>. After that it reloads itself when the code changes.";
}
window.addEventListener("focus", checkServerVersion);
setInterval(checkServerVersion, 60000);

/* ------------------------------------------------------------------ init */
window.addEventListener("beforeunload", (e) => { if (editorDirty()) { e.preventDefault(); e.returnValue = ""; } });

(async function init() {
  try { await loadSettings(); } catch (e) { toast(`Cannot load settings: ${e.message}`, "err"); return; }
  checkConnection();
  checkServerVersion();
  loadProfiles();
  loadRegions();
  loadResources();
  await loadCatalog();
  let tab = "deploy";
  try { tab = localStorage.getItem("swdeploy.tab") || "deploy"; } catch { /* */ }
  showTab(tab);
  setInterval(async () => {
    try {
      const jobs = await api("GET", "/api/jobs");
      const n = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
      $("#jobs-badge").textContent = n; $("#jobs-badge").classList.toggle("hidden", !n);
    } catch { /* */ }
  }, 10000);
})();

