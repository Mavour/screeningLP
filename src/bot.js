const logger = require("./lib/logger");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parse } = require("dotenv");
const { MENU } = require("./lib/constants");
const { escapeHtml } = require("./lib/format");
const telegram = require("./services/telegram.service");
const userConfig = require("./state/userConfig.store");
const lastScan = require("./state/lastScan.store");
const seenPools = require("./state/seenPools.store");
const kolWallets = require("./state/kolWallets.store");
const radarAlertFilters = require("./state/radarAlertFilters.store");
const { runScan } = require("./scanner");

const pendingInput = new Map();

function startBot() {
  const bot = telegram.getBot();

  telegram.setupMenuChrome().catch((err) => logger.warn("setup menu chrome", { err: err.message }));

  bot.onText(/\/start/, (msg) => gated(msg, handleStart));
  bot.onText(/\/menu/, (msg) => gated(msg, (m) => renderMenu(m.chat.id)));
  bot.onText(/^\/web(?:@[A-Za-z0-9_]+)?\s*$/, (msg) => gated(msg, (m) => renderRadarWeb(m.chat.id)));
  bot.on("callback_query", handleCallback);
  bot.on("message", handlePlain);

  logger.info("telegram bot polling");
  return bot;
}

async function gated(msg, fn) {
  if (!telegram.isAllowed(msg.chat.id)) {
    logger.warn("ignored chat", { chatId: msg.chat.id });
    return;
  }
  try {
    await fn(msg);
  } catch (err) {
    logger.error("bot handler", { err: err.message });
    await telegram.send(msg.chat.id, `Error: ${err.message}`, {
      reply_markup: { inline_keyboard: backMenu() },
    });
  }
}

async function handleStart(msg) {
  pendingInput.delete(msg.chat.id);
  const status = lastScan.load();
  await telegram.pinReplyBar(
    msg.chat.id,
    [
      "<b>LP Scanner</b>",
      "Alert-only — tidak eksekusi transaksi.",
      "Scan tiap 5 menit. Tap <b>Menu</b> di samping kolom ketik kapan saja.",
      "",
      status.at ? `Last scan: ${status.at}` : "Belum ada scan.",
      status.paused ? "Status: <b>PAUSED</b>" : "Status: running",
    ].join("\n")
  );
  await renderMenu(msg.chat.id);
}

function advancedKeyboard() {
  const paused = lastScan.load().paused;
  return [
    [
      { text: "💧 Pool menarik", callback_data: "pools" },
      { text: "🔎 Scan", callback_data: "scan" },
    ],
    [
      { text: "ℹ Status", callback_data: "status" },
      { text: paused ? "▶ Resume" : "⏸ Pause", callback_data: "pause" },
    ],
    [
      { text: "💰 Liquidity", callback_data: "cat:Liquidity" },
      { text: "👥 Holder", callback_data: "cat:Holder" },
    ],
    [
      { text: "🛡 Risk", callback_data: "cat:Risk" },
      { text: "⏱ Age", callback_data: "cat:Age" },
      { text: "📡 Discovery", callback_data: "cat:Discovery" },
    ],
    [{ text: "KOL watchlist", callback_data: "kol" }, { text: "Early Watch", callback_data: "radar-early" }],
    [{ text: "Reset Established", callback_data: "reset" }],
    ...backMenu(),
  ];
}

function mainKeyboard() {
  return [
    [{ text: "🐋 Live Whale Feed", callback_data: "radar-web" }],
    [{ text: "Deposit minimum", callback_data: "radar-filters" }, { text: "Kualitas whale", callback_data: "radar-wallet" }],
    [{ text: "Watchlist", callback_data: "radar-watch" }, { text: "Pengaturan alert", callback_data: "radar-alerts" }],
    [{ text: "Advanced", callback_data: "advanced" }],
  ];
}

function renderAdvanced(chatId, messageId) {
  const active = radarAlertFilters.loadConfig().establishedEnabled;
  return telegram.show(chatId, "<b>Advanced · Established Scanner</b>", [
    [{ text: active ? "Matikan Established" : "Nyalakan Established", callback_data: "established-toggle" }],
    ...advancedKeyboard(),
  ], messageId);
}

function backMenu() {
  return [[{ text: "← Menu", callback_data: "menu" }]];
}

async function renderRadarWeb(chatId, messageId) {
  let configured = process.env.RADAR_PUBLIC_URL;
  if (!configured) {
    try {
      configured = parse(readFileSync(join(__dirname, "../whale-radar/.env"))).RADAR_PUBLIC_URL;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  let url;
  if (configured) {
    try {
      const base = new URL(configured);
      if (base.protocol === "https:" && !base.username && !base.password) url = new URL("/web", base).href;
    } catch {
      logger.warn("Invalid RADAR_PUBLIC_URL");
    }
  }
  if (!url) return telegram.show(chatId, "Link HTTPS dashboard Whale Radar belum dikonfigurasi.", backMenu(), messageId);
  return telegram.show(chatId, "<b>Whale Radar</b>\nDashboard pool dan posisi whale Meteora.",
    [[{ text: "🐋 Buka dashboard", url }], ...backMenu()], messageId);
}

async function renderMenu(chatId, messageId) {
  pendingInput.delete(chatId);
  const { alert } = radarAlertFilters.loadConfig();
  await telegram.show(
    chatId, "<b>Whale Radar</b>\nAlert pembukaan LP: " + (alert.enabled ? "ON" : "OFF"),
    mainKeyboard(),
    messageId
  );
}

function renderRadarFilters(chatId, messageId, filters = radarAlertFilters.load()) {
  pendingInput.delete(chatId);
  return telegram.show(chatId, [
    "<b>Filter alert Whale Radar</b>",
    "DEGEN · Market cap &lt; US$10 juta",
    "SEMI · Market cap US$10–50 juta",
    "SAVE · Market cap &gt; US$50 juta atau aset mayor",
  ].join("\n"), [radarAlertFilters.TIERS.filter(tier => tier !== "FAVORITE" && tier !== "UNKNOWN").map(tier => ({
    text: `${tier} ${filters[tier].enabled ? "ON" : "OFF"}`, callback_data: `radar-filter:${tier}`,
  })), ["FAVORITE", "UNKNOWN"].map(tier => ({ text: tier + (filters[tier]?.enabled ? " ON" : " OFF"), callback_data: "radar-filter:" + tier })),
  ...radarAlertFilters.TIERS.map(tier => [
    { text: tier + " min $" + (filters[tier]?.minDepositUsd ?? 2000), callback_data: "radar-min:" + tier },
    { text: "Reset", callback_data: "radar-reset:" + tier },
  ]), ...backMenu()], messageId);
}

function renderRadarAlerts(chatId, messageId) {
  const { alert } = radarAlertFilters.loadConfig();
  return telegram.show(chatId, "<b>Pengaturan alert</b>", [
    [{ text: "Alert " + (alert.enabled ? "ON" : "OFF"), callback_data: "radar-alert:enabled" }],
    [{ text: "Security wajib " + (alert.requireSecurity ? "ON" : "OFF"), callback_data: "radar-alert:requireSecurity" }],
    [{ text: "Alert add/remove/close " + (alert.includeUpdates ? "ON" : "OFF"), callback_data: "radar-alert:includeUpdates" }],
    ...backMenu(),
  ], messageId);
}

function renderRadarWatch(chatId, messageId) {
  const { watch } = radarAlertFilters.loadConfig();
  const describe = kind => watch[kind].length ? watch[kind].slice(0, 15).join("\n") : "Kosong";
  return telegram.show(chatId, "<b>Wallet</b>\n" + describe("wallet") + "\n\n<b>Token</b>\n" + describe("token"), [
    ...["wallet", "token"].map(kind => [
      { text: "Tambah " + kind, callback_data: "radar-watch:add:" + kind },
      { text: "Hapus " + kind, callback_data: "radar-watch:remove:" + kind },
    ]),
    ...backMenu(),
  ], messageId);
}

function renderRadarParameters(chatId, messageId, group) {
  const title = group === "early" ? "Early Watch" : "Smart Wallets";
  const config = radarAlertFilters.loadConfig();
  const parameters = config[group];
  const qualityPaused = group === "wallet" && !config.alert.qualities.length;
  return telegram.show(chatId, "<b>" + title + "</b>" + (qualityPaused ? "\nAlert nonaktif karena tidak ada kualitas yang dipilih." : ""), [
    ...Object.entries(parameters).map(([key, value]) => [{ text: key + " · " + value, callback_data: "radar-" + group + ":" + key }]),
    ...(group === "wallet" ? radarAlertFilters.qualities.map(quality => [{
      text: (config.alert.qualities.includes(quality) ? "☑ " : "☐ ") + radarAlertFilters.qualityLabels[quality],
      callback_data: "radar-quality:" + quality }]) : []),
    [{ text: "Reset " + title, callback_data: "radar-reset:" + group }],
    ...backMenu(),
  ], messageId);
}

async function renderStatus(chatId, messageId) {
  const config = userConfig.load();
  const status = lastScan.load();
  const kol = kolWallets.load();
  const lines = [
    "<b>Status</b>",
    `Established Scanner: ${!radarAlertFilters.loadConfig().establishedEnabled ? "OFF" : status.paused ? "PAUSED" : "ON"}`,
    `Last scan: ${status.at || "n/a"}`,
    `Heartbeat: ${status.heartbeat || "n/a"}`,
    `Scanned: ${status.scanned || 0} · pass ${status.recommended?.length || 0} · reject ${status.rejected || 0}`,
    `Seen alerts: ${seenPools.size()}`,
    `KOL avoid ${kol.avoid.length} · green ${kol.greenFlag.length}`,
    "",
    "<b>Config aktif</b>",
  ];
  for (const [cat, items] of Object.entries(MENU)) {
    lines.push(`\n<i>${cat}</i>`);
    for (const [key, meta] of Object.entries(items)) {
      lines.push(`• ${meta.label}: <b>${formatVal(config[key])}</b>`);
    }
  }
  await telegram.show(chatId, lines.join("\n"), backMenu(), messageId);
}

async function renderCategory(chatId, cat, messageId) {
  const items = MENU[cat];
  if (!items) return;
  const config = userConfig.load();
  const keyboard = Object.entries(items).map(([key, meta]) => [
    { text: `${meta.label}  ·  ${formatVal(config[key])}`, callback_data: `ind:${key}` },
  ]);
  keyboard.push([{ text: "Reset " + cat, callback_data: "established-reset:" + cat }], [{ text: "« Menu", callback_data: "menu" }]);
  await telegram.show(chatId, `<b>${cat}</b>\nTap nilai untuk mengubah.`, keyboard, messageId);
}

async function renderKol(chatId, messageId) {
  const kol = kolWallets.load();
  const lines = ["<b>KOL watchlist</b>", ""];
  const keyboard = [];

  if (!kol.avoid.length && !kol.greenFlag.length) {
    lines.push("Belum ada wallet.");
  }

  if (kol.avoid.length) {
    lines.push("<b>Avoid</b> — koin tetap lolos, dapat warning");
    kol.avoid.forEach((w, i) => {
      lines.push(`⚠️ ${escapeHtml(w.label)} — <code>${w.wallet}</code>`);
      keyboard.push([
        { text: `Hapus ⚠️ ${w.label}`, callback_data: `kolrm:avoid:${i}` },
      ]);
    });
    lines.push("");
  }
  if (kol.greenFlag.length) {
    lines.push("<b>Green</b> — catatan baik di report");
    kol.greenFlag.forEach((w, i) => {
      lines.push(`✅ ${escapeHtml(w.label)} — <code>${w.wallet}</code>`);
      keyboard.push([
        { text: `Hapus ✅ ${w.label}`, callback_data: `kolrm:green:${i}` },
      ]);
    });
  }

  keyboard.push([
    { text: "⚠ Tambah Avoid", callback_data: "koladd:avoid" },
    { text: "★ Tambah Green", callback_data: "koladd:green" },
  ]);
  keyboard.push([{ text: "← Menu", callback_data: "menu" }]);
  await telegram.show(chatId, lines.join("\n"), keyboard, messageId);
}

async function renderPools(chatId, messageId) {
  const status = lastScan.load();
  if (!status.recommended?.length) {
    await telegram.show(
      chatId,
      "Belum ada hasil. Tap <b>Scan sekarang</b> atau tunggu cycle 5 menit.",
      [
        [{ text: "🔎 Scan sekarang", callback_data: "scan" }],
        [{ text: "← Menu", callback_data: "menu" }],
      ],
      messageId
    );
    return;
  }
  await telegram.show(
    chatId,
    telegram.formatList(status.recommended, `<b>Pool menarik</b> · ${status.at}`),
    [
      [{ text: "🔎 Scan ulang", callback_data: "scan" }],
      [{ text: "← Menu", callback_data: "menu" }],
    ],
    messageId
  );
}

async function runScanFromMenu(chatId, messageId) {
  await telegram.show(chatId, "Scanning…", null, messageId);
  const result = await runScan({ alert: false, force: true });
  await telegram.show(
    chatId,
    telegram.formatList(
      result.recommended,
      `<b>Scan selesai</b> · ${result.scanned} pool · ${result.recommended.length} lolos`
    ),
    [[{ text: "← Menu", callback_data: "menu" }]],
    messageId
  );
}

async function handleCallback(query) {
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  if (!telegram.isAllowed(chatId)) return;
  const data = query.data || "";
  const bot = telegram.getBot();
  await bot.answerCallbackQuery(query.id).catch(() => {});

  try {
    if (data === "menu") return renderMenu(chatId, messageId);
    if (data === "advanced") return renderAdvanced(chatId, messageId);
    if (data === "established-toggle") {
      radarAlertFilters.toggleEstablished();
      return renderAdvanced(chatId, messageId);
    }
    if (data === "radar-alerts") return renderRadarAlerts(chatId, messageId);
    if (data === "radar-watch") return renderRadarWatch(chatId, messageId);
    if (data.startsWith("radar-alert:")) {
      radarAlertFilters.setAlert(data.split(":")[1]);
      return renderRadarAlerts(chatId, messageId);
    }
    if (data.startsWith("radar-quality:")) {
      radarAlertFilters.setAlert("toggleQuality", data.split(":")[1]);
      return renderRadarParameters(chatId, messageId, "wallet");
    }
    if (data.startsWith("radar-watch:")) {
      const [, action, kind] = data.split(":");
      pendingInput.set(chatId, { type: "radar-watch", kind, add: action === "add" });
      return telegram.show(chatId, "Kirim alamat Solana.", backMenu(), messageId);
    }
    if (data === "status") return renderStatus(chatId, messageId);
    if (data === "radar-web") return renderRadarWeb(chatId, messageId);
    if (data === "radar-filters") return await renderRadarFilters(chatId, messageId);
    if (["radar-early", "radar-wallet"].includes(data)) return renderRadarParameters(chatId, messageId, data.slice(6));
    if (data.startsWith("radar-reset:")) {
      const group = data.split(":")[1];
      radarAlertFilters.reset(group);
      return ["early", "wallet"].includes(group) ? renderRadarParameters(chatId, messageId, group) : renderRadarFilters(chatId, messageId);
    }
    if (data.startsWith("radar-min:") || data.startsWith("radar-early:") || data.startsWith("radar-wallet:")) {
      const [type, key] = data.split(":");
      pendingInput.set(chatId, { type, key });
      return telegram.show(chatId, "Kirim angka untuk " + escapeHtml(key), backMenu(), messageId);
    }
    if (data.startsWith("radar-filter:")) {
      const tier = data.slice("radar-filter:".length);
      if (!radarAlertFilters.TIERS.includes(tier)) return;
      return await renderRadarFilters(chatId, messageId, radarAlertFilters.toggle(tier));
    }
    if (data === "pools") return renderPools(chatId, messageId);
    if (data === "scan") return runScanFromMenu(chatId, messageId);
    if (data === "kol") return renderKol(chatId, messageId);

    if (data === "pause") {
      const next = !lastScan.load().paused;
      lastScan.setPaused(next);
      return renderMenu(chatId, messageId);
    }

    if (data === "reset") {
      return telegram.show(
        chatId,
        "Reset semua threshold ke default?",
        [
          [
            { text: "Ya, reset", callback_data: "reset:yes" },
            { text: "Batal", callback_data: "menu" },
          ],
        ],
        messageId
      );
    }
    if (data === "reset:yes") {
      userConfig.reset();
      await telegram.show(chatId, "Config dikembalikan ke default.", backMenu(), messageId);
      return;
    }

    if (data.startsWith("established-reset:")) {
      const group = data.split(":")[1];
      if (!Object.hasOwn(MENU, group)) return;
      radarAlertFilters.reset(group);
      return renderCategory(chatId, group, messageId);
    }
    if (data.startsWith("cat:")) {
      return renderCategory(chatId, data.slice(4), messageId);
    }

    if (data.startsWith("ind:")) {
      return startEditIndicator(chatId, data.slice(4), messageId);
    }

    if (data.startsWith("set:")) {
      const [, key, ...rest] = data.split(":");
      const value = rest.join(":");
      const meta = findMeta(key);
      if (!meta) return;
      userConfig.set(key, coerce(meta, value));
      const cat = findCategory(key);
      return renderCategory(chatId, cat, messageId);
    }

    if (data.startsWith("koladd:")) {
      const list = data.slice(7) === "green" ? "greenFlag" : "avoid";
      pendingInput.set(chatId, { type: "kol", list, messageId });
      const kind = list === "greenFlag" ? "Green" : "Avoid";
      return telegram.show(
        chatId,
        [
          `<b>Tambah KOL ${kind}</b>`,
          "Kirim 1 pesan:",
          "<code>Label WalletAddress</code>",
          "",
          "Contoh: <code>Ansem 5Q544f...xyz</code>",
        ].join("\n"),
        backMenu(),
        messageId
      );
    }

    if (data.startsWith("kolrm:")) {
      const [, listKey, idxRaw] = data.split(":");
      const idx = Number(idxRaw);
      const kol = kolWallets.load();
      const arr = listKey === "green" ? kol.greenFlag : kol.avoid;
      const row = arr[idx];
      if (row) kolWallets.remove(row.wallet);
      return renderKol(chatId, messageId);
    }
  } catch (err) {
    logger.error("callback", { err: err.message });
    await telegram.send(chatId, `Error: ${err.message}`, {
      reply_markup: { inline_keyboard: backMenu() },
    });
  }
}

async function startEditIndicator(chatId, key, messageId) {
  const meta = findMeta(key);
  if (!meta) return;
  const config = userConfig.load();
  const cat = findCategory(key);

  if (meta.type === "bool") {
    userConfig.set(key, !config[key]);
    return renderCategory(chatId, cat, messageId);
  }

  if (meta.type === "enum") {
    const keyboard = meta.options.map((opt) => [
      {
        text: opt === config[key] ? `• ${opt}` : opt,
        callback_data: `set:${key}:${opt}`,
      },
    ]);
    keyboard.push([{ text: `← ${cat}`, callback_data: `cat:${cat}` }]);
    return telegram.show(
      chatId,
      `${meta.label}\nSekarang: <b>${formatVal(config[key])}</b>`,
      keyboard,
      messageId
    );
  }

  pendingInput.set(chatId, { type: "number", key, messageId });
  return telegram.show(
    chatId,
    [
      `<b>${meta.label}</b>`,
      `Sekarang: <b>${formatVal(config[key])}</b>`,
      "",
      "Kirim angka baru di chat ini.",
      "0 = matikan filter (kecuali volume 24h / creator).",
    ].join("\n"),
    [[{ text: `← ${cat}`, callback_data: `cat:${cat}` }]],
    messageId
  );
}

async function handlePlain(msg) {
  if (!msg.text) return;
  if (!telegram.isAllowed(msg.chat.id)) return;

  if (telegram.isMenuTap(msg.text)) {
    pendingInput.delete(msg.chat.id);
    await renderMenu(msg.chat.id);
    return;
  }

  if (msg.text.startsWith("/")) return;
  const pending = pendingInput.get(msg.chat.id);
  if (!pending) return;

  pendingInput.delete(msg.chat.id);
  const chatId = msg.chat.id;

  try {
    if (pending.type === "kol") {
      const parsed = parseKolLine(msg.text);
      kolWallets.add({ label: parsed.label, wallet: parsed.wallet, list: pending.list });
      await renderKol(chatId);
      return;
    }

    if (pending.type === "radar-watch") {
      radarAlertFilters.setWatch(pending.kind, msg.text, pending.add);
      return await renderRadarWatch(chatId);
    }
    if (pending.type === "radar-min") {
      radarAlertFilters.setMinimum(pending.key, msg.text);
      return await renderRadarFilters(chatId);
    }
    if (pending.type === "radar-early") {
      radarAlertFilters.setEarly(pending.key, msg.text);
      return await renderRadarParameters(chatId, undefined, "early");
    }
    if (pending.type === "radar-wallet") {
      radarAlertFilters.setWallet(pending.key, msg.text);
      return await renderRadarParameters(chatId, undefined, "wallet");
    }
    if (pending.type === "number") {
      const meta = findMeta(pending.key);
      const value = coerce(meta, msg.text.trim());
      userConfig.set(pending.key, value);
      const cat = findCategory(pending.key);
      await telegram.send(chatId, `${meta.label} → <b>${formatVal(value)}</b>`);
      await renderCategory(chatId, cat);
    }
  } catch (err) {
    await telegram.send(chatId, `Tidak valid: ${err.message}`, {
      reply_markup: { inline_keyboard: backMenu() },
    });
  }
}

function parseKolLine(text) {
  const parts = text.trim().split(/\s+/);
  if (parts.length < 2) throw new Error("format: Label WalletAddress");
  const wallet = parts.pop();
  const label = parts.join(" ");
  if (wallet.length < 32) throw new Error("wallet address tidak valid");
  return { label, wallet };
}

function findMeta(key) {
  for (const items of Object.values(MENU)) {
    if (items[key]) return items[key];
  }
  return null;
}

function findCategory(key) {
  for (const [cat, items] of Object.entries(MENU)) {
    if (items[key]) return cat;
  }
  return null;
}

function coerce(meta, raw) {
  if (meta.type === "bool") return raw === true || raw === "true" || raw === "1";
  if (meta.type === "enum") {
    if (!meta.options.includes(raw)) throw new Error(`pilih: ${meta.options.join(", ")}`);
    return raw;
  }
  const n = Number(String(raw).replace(/[$,_]/g, ""));
  if (!Number.isFinite(n)) throw new Error("harus angka");
  return n;
}

function formatVal(v) {
  if (typeof v === "boolean") return v ? "ON" : "off";
  if (typeof v === "number" && v >= 1000) return v.toLocaleString("en-US");
  return String(v);
}

module.exports = { startBot };
