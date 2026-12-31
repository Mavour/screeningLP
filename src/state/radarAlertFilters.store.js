const { readJson, writeJson, DATA_DIR } = require("./jsonStore");
const { PublicKey } = require("@solana/web3.js");
const { parse } = require("dotenv");
const { readFileSync, openSync, closeSync, unlinkSync, mkdirSync, copyFileSync, constants } = require("node:fs");
const { join } = require("node:path");
const { MENU } = require("../lib/constants");
const defaults = require("../../config/indicators.default");

const TIERS = ["DEGEN", "SEMI", "SAVE", "FAVORITE", "UNKNOWN"];
const FILE = "smart-whale-config.json";
const qualityLabels = { observed: "Observed", candidate: "Candidate", historical: "Historically Qualified",
  verified: "Verified", favorite: "Favorite" };
const qualities = Object.keys(qualityLabels);
const alertDefaults = { enabled: true, enabledAt: 0, qualities: ["historical", "verified"], requireSecurity: false, includeUpdates: false };
const walletDefaults = { minWinRatePct: 60, minNetRoiPct: 5, minPositiveWeeks: 3, maxRealizedDrawdownSol: 0,
  minClosedPositions: 20, minUniqueTokens: 5, minNetProfitSol: 1, minNetProfitUsd: 0, minProfitFactor: 1.5, maxProfitConcentrationPct: 40 };
const earlyDefaults = { minTvlUsd: 0, minVolume5mUsd: 0, minVolume1hUsd: 0,
  maxTokenAgeHours: 24, maxPoolAgeHours: 24, minVolumeChangePct: 0, minUniqueTraders: 0,
  minOrganicScore: 0, minFeeTvlPct: 0, minHolders: 0 };

function amount(value) {
  if (!["string", "number"].includes(typeof value) || !String(value).trim() ||
      !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1e9) {
    throw new Error("Enter a number between 0 and 1,000,000,000.");
  }
  return Number(value);
}

function legacyMinimum(tier, row, saved, env) {
  for (const value of [row.minDepositUsd, row.minUsd, row.thresholdUsd, row.minimumDepositUsd,
    saved.minDepositUsd, env["RADAR_PUBLIC_MIN_" + tier + "_USD"],
    env.RADAR_PUBLIC_MIN_DEPOSIT_USD, env.RADAR_PUBLIC_OPENING_MIN_USD]) {
    try { return amount(value); } catch { /* Try the next legacy source. */ }
  }
  return 2000;
}

function storedConfig() {
  try { return JSON.parse(readFileSync(join(DATA_DIR, FILE), "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function loadConfig() {
  const stored = storedConfig();
  if (stored?.version === 1 || stored?.version === 2) {
    const { minQuality, ...savedAlert } = stored.alert ?? {};
    const legacy = ["observed", "candidate", "verified"];
    const selection = legacy.includes(minQuality) ? legacy.slice(legacy.indexOf(minQuality)) : alertDefaults.qualities;
    return {
      ...stored, version: 2, establishedEnabled: stored.establishedEnabled === true,
      wallet: { ...walletDefaults, ...stored.wallet }, early: { ...earlyDefaults, ...stored.early },
      watch: { wallet: [], token: [], ...stored.watch },
      alert: { ...alertDefaults, ...savedAlert,
        qualities: qualities.filter(quality => (Array.isArray(savedAlert.qualities) ? savedAlert.qualities : selection).includes(quality)) },
      filters: { UNKNOWN: { enabled: true, enabledAt: 0, minDepositUsd: 2000 }, ...stored.filters },
    };
  }
  if (stored) throw new Error("Unsupported Smart Whale settings version");
  const saved = readJson("radar-alert-filters.json", {}) ?? {};
  let radarEnv = {};
  try { radarEnv = parse(readFileSync(join(DATA_DIR, '..', 'whale-radar', '.env'))); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const filters = Object.fromEntries(TIERS.map(tier => {
    const row = saved[tier] ?? {};
    return [tier, { enabled: typeof row.enabled === "boolean" ? row.enabled : tier !== "FAVORITE",
      enabledAt: Number.isSafeInteger(row.enabledAt) ? row.enabledAt : 0, minDepositUsd: legacyMinimum(tier, row, saved, { ...radarEnv, ...process.env }) }];
  }));
  return { version: 2, revision: 0, establishedEnabled: false, watch: { wallet: [], token: [] },
    alert: { ...alertDefaults }, established: { ...defaults, ...readJson("user-config.json", {}) },
    early: { ...earlyDefaults }, wallet: { ...walletDefaults }, filters };
}

function update(edit) {
  mkdirSync(DATA_DIR, { recursive: true });
  const lock = join(DATA_DIR, FILE + ".lock");
  let fd;
  try { fd = openSync(lock, "wx"); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("Settings are being updated. Retry the save.");
    throw error;
  }
  try {
    const stored = storedConfig();
    const config = loadConfig();
    edit(config);
    if (stored && !Array.isArray(stored.alert?.qualities)) {
      const source = join(DATA_DIR, FILE);
      try { copyFileSync(source, source + ".before-whale-quality.bak", constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    config.revision++;
    writeJson(FILE, config);
    return config;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

function initialize() {
  const stored = storedConfig();
  return stored?.version === 2 && Array.isArray(stored.alert?.qualities) ? loadConfig() : update(() => {});
}

function load() { return loadConfig().filters; }

function toggle(tier) {
  if (!TIERS.includes(tier)) return load();
  return update(({ filters }) => {
    const row = filters[tier];
    row.enabled = !row.enabled;
    if (row.enabled) row.enabledAt = Date.now();
  }).filters;
}

function setMinimum(tier, value) {
  if (!TIERS.includes(tier)) throw new Error("Unknown alert category");
  return update(({ filters }) => { filters[tier].minDepositUsd = amount(value); }).filters;
}

function setEarly(key, value) {
  if (!Object.hasOwn(earlyDefaults, key)) throw new Error("Unknown Early Watch setting");
  const number = amount(value);
  if (key === "minOrganicScore" && number > 100) throw new Error("Organic score must be 0–100");
  if (key === "minUniqueTraders" && !Number.isInteger(number)) throw new Error("Unique traders must be a whole number");
  return update(({ early }) => { early[key] = number; });
}

function setWallet(key, value) {
  if (!Object.hasOwn(walletDefaults, key)) throw new Error("Unknown Smart Wallet setting");
  const number = amount(value);
  if (["minWinRatePct", "maxProfitConcentrationPct"].includes(key) && number > 100) throw new Error("Percentage must be 0–100");
  if (["minPositiveWeeks", "minClosedPositions", "minUniqueTokens"].includes(key) &&
    (!Number.isInteger(number) || number < 1)) throw new Error("Enter a positive whole number");
  return update(({ wallet }) => { wallet[key] = number; });
}

function toggleEstablished() {
  return update(config => { config.establishedEnabled = !config.establishedEnabled; });
}

function setAlert(key, value) {
  if (key === "qualities") {
    const selected = value == null ? [] : Array.isArray(value) ? value : [value];
    if (selected.some(quality => !qualities.includes(quality))) throw new Error("Unknown whale quality");
    return update(({ alert }) => {
      if (!alert.qualities.length && selected.length) alert.enabledAt = Date.now();
      alert.qualities = qualities.filter(quality => selected.includes(quality));
    });
  }
  if (key === "toggleQuality" && qualities.includes(value)) {
    return update(({ alert }) => {
      if (!alert.qualities.length) alert.enabledAt = Date.now();
      alert.qualities = alert.qualities.includes(value) ? alert.qualities.filter(quality => quality !== value) :
        [...alert.qualities, value];
    });
  }
  if (!["enabled", "requireSecurity", "includeUpdates"].includes(key)) throw new Error("Unknown alert setting");
  return update(({ alert }) => {
    alert[key] = !alert[key];
    if (key === "enabled" && alert.enabled) alert.enabledAt = Date.now();
  });
}

function setWatch(kind, raw, add) {
  if (kind !== "wallet" && kind !== "token") throw new Error("Unknown watchlist");
  if (typeof raw !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw.trim())) {
    throw new Error("Enter a valid Solana address");
  }
  let address;
  try { address = new PublicKey(raw.trim()).toBase58(); }
  catch { throw new Error("Enter a valid Solana address"); }
  return update(({ watch }) => {
    const list = new Set(watch[kind]);
    if (add) list.add(address);
    else list.delete(address);
    watch[kind] = [...list];
  });
}

function setEstablished(key, raw) {
  const meta = Object.values(MENU).find(group => Object.hasOwn(group, key))?.[key];
  if (!meta) throw new Error("Unknown Established setting");
  const value = meta.type === "number" ? amount(raw) : meta.type === "bool" ? raw === "true" || raw === true : raw;
  if (meta.type === "bool" && ![true, false, "true", "false"].includes(raw)) throw new Error("Invalid toggle");
  if (meta.type === "enum" && !meta.options.includes(value)) throw new Error("Invalid discovery option");
  if (["maxRugcheckScore", "maxTop10HolderPct", "maxDevBalancePct"].includes(key) && value > 100) {
    throw new Error("Percentage must be 0–100");
  }
  return update(({ established }) => { established[key] = value; }).established;
}

function reset(group) {
  return update(config => {
    if (group === "early") config.early = { ...earlyDefaults };
    else if (group === "wallet") config.wallet = { ...walletDefaults };
    else if (group === "established") config.established = { ...defaults };
    else if (Object.hasOwn(MENU, group)) {
      for (const key of Object.keys(MENU[group])) config.established[key] = defaults[key];
    } else if (TIERS.includes(group)) config.filters[group] = {
      enabled: group !== "FAVORITE", enabledAt: Date.now(), minDepositUsd: 2000,
    };
    else throw new Error("Unknown settings category");
  });
}

module.exports = { TIERS, load, loadConfig, initialize, update, toggle, setMinimum, setEarly, earlyDefaults, setWallet, setEstablished, toggleEstablished, setAlert, setWatch, qualities, qualityLabels, reset };
