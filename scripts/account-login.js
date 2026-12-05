#!/usr/bin/env node
'use strict';
// Compatibility shim: login and profileConfig now live in lib/login.js and lib/config.js.
const { login, listProfiles } = require('../lib/login');
const { profileConfig } = require('../lib/config');

module.exports = { profileConfig, login, listProfiles };
