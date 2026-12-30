const settings = require("./radarAlertFilters.store");

function load() { return settings.loadConfig().established; }
function save(config) { return settings.update(state => { state.established = config; }).established; }
function set(key, value) { return settings.setEstablished(key, value); }
function reset() { return settings.reset("established").established; }

module.exports = { load, save, set, reset };
