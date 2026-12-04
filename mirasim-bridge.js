#!/usr/bin/env node
'use strict';

/**
 * mirasim-bridge.js —— Mirasim → sub2api 桥接器入口
 *
 * 职责拆分为平级无环模块：
 *   lib/log.js, lib/config.js, lib/models.js, lib/session-backend.js,
 *   lib/clients.js, lib/sub2api.js, lib/accounts.js, lib/panel.js,
 *   lib/proxy.js, lib/cli.js
 */

const config = require('./lib/config');
const logMod = require('./lib/log');
const models = require('./lib/models');
const clients = require('./lib/clients');
const sub2api = require('./lib/sub2api');
const accounts = require('./lib/accounts');
const proxy = require('./lib/proxy');
const cli = require('./lib/cli');
const { summarizeRoster, rosterIds, modelInfo } = require('./lib/roster');
const { summarizeCredit, summarizeNodes, summarizeSpaceLedger, isNodeId } = require('./lib/space-credit');

// Lazy-load session-backend only when resolveAgentEnv is actually invoked.
function resolveAgentEnv(...args) {
  return require('./lib/session-backend').resolveAgentEnv(...args);
}

if (require.main === module) {
  cli.main().catch((err) => logMod.fatal(err && err.stack ? err.stack : String(err)));
}

module.exports = {
  recentLogs: logMod.recentLogs,
  latencySummary: logMod.latencySummary,
  bumpHistory: logMod.bumpHistory,
  recordLatency: logMod.recordLatency,
  bridgeBaseUrl: config.bridgeBaseUrl,
  AccountHub: accounts.AccountHub,
  newAccountCtx: accounts.newAccountCtx,
  accountSummary: accounts.accountSummary,
  loadHostedAccount: accounts.loadHostedAccount,
  configRoot: config.configRoot,
  registerHubAccount: accounts.registerHubAccount,
  accountHealthTick: accounts.accountHealthTick,
  managedAccounts: sub2api.managedAccounts,
  sameModel: models.sameModel,
  needsCCIdentity: models.needsCCIdentity,
  noteServedModel: models.noteServedModel,
  VERSION: config.VERSION,
  DEFAULT_CONFIG: config.DEFAULT_CONFIG,
  deepMerge: config.deepMerge,
  validateConfig: config.validateConfig,
  resolveAgentEnv,
  resolveTarget: clients.resolveTarget,
  targetCache: clients.targetCache,
  invalidateTarget: clients.invalidateTarget,
  createBridgeServer: proxy.createBridgeServer,
  mergedHeaders: clients.mergedHeaders,
  readStreamText: clients.readStreamText,
  requestUpstream: clients.requestUpstream,
  ScheduleState: sub2api.ScheduleState,
  s2: sub2api.s2,
  cmdRegister: sub2api.cmdRegister,
  cmdDoctor: cli.cmdDoctor,
  loadState: config.loadState,
  saveState: config.saveState,
  modelFamily: models.modelFamily,
  isModelAllowed: models.isModelAllowed,
  catalogRows: models.catalogRows,
  replaceCatalogRows: models.replaceCatalogRows,
  summarizeModelResponse: clients.summarizeModelResponse,
  diagnosticTarget: clients.diagnosticTarget,
  diagnosticRequest: clients.diagnosticRequest,
  getDiagnosticCatalog: clients.getDiagnosticCatalog,
  checkDiagnosticModel: clients.checkDiagnosticModel,
  cmdModels: cli.cmdModels,
  cmdTest: cli.cmdTest,
  cmdProbeShape: cli.cmdProbeShape,
  probeShapeVariants: cli.probeShapeVariants,
  getRelay: clients.getRelay,
  relaySettingPath: config.relaySettingPath,
  probeUpstream: clients.probeUpstream,
  createShutdownHandler: proxy.createShutdownHandler,
  syncAccountModels: sub2api.syncAccountModels,
  refreshQuota: accounts.refreshQuota,
  refreshSpaceCredit: accounts.refreshSpaceCredit,
  refreshMembership: accounts.refreshMembership,
  runWindowKeeper: accounts.runWindowKeeper,
  sanitizeMessagesRequest: models.sanitizeMessagesRequest,
  fetchRoster: clients.fetchRoster,
  classifyUpstreamFailure: models.classifyUpstreamFailure,
  summarizeRoster,
  rosterIds,
  modelInfo,
  bareModelId: models.bareModelId,
  getSpaceGateway: clients.getSpaceGateway,
  usesRelayApi: config.usesRelayApi,
  spaceSessionKey: proxy.spaceSessionKey,
  rememberSpaceSession: proxy.rememberSpaceSession,
  validateSpaceConfig: config.validateSpaceConfig,
  SPACE_AGENT_BASELINE_TOKENS: proxy.SPACE_AGENT_BASELINE_TOKENS,
  effectiveConcurrency: config.effectiveConcurrency,
  effectiveInterval: config.effectiveInterval,
  upstreamConcurrency: config.upstreamConcurrency,
  validateLocalOnly: config.validateLocalOnly,
  summarizeCredit,
  summarizeNodes,
  summarizeSpaceLedger,
  isNodeId,
  fetchSpaceCredit: clients.fetchSpaceCredit,
  spaceCreditPath: clients.spaceCreditPath,
  setSpacePool: clients.setSpacePool,
  SPACE_POOLS: clients.SPACE_POOLS,
  fetchSpaceMembers: clients.fetchSpaceMembers,
  deleteSpace: clients.deleteSpace,
  spaceOwnerTransfer: clients.spaceOwnerTransfer,
};
