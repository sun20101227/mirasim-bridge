export function createState() {
  return {
    auth: { key: '', host: false },
    selection: { selected: { target: 'main', account: 'main' }, view: 'overview' },
    fleet: { rows: [], loadedAt: null, bridgeVersion: null, picked: new Set(), batchCheck: null, nodes: new Map() },
    models: { rows: [], forAccount: '', updatedAt: 0, testResults: new Map(), nodes: new Map() },
    usage: { data: null, forAccount: '' },
    logs: { lines: null, forTarget: '' },
    groups: { cache: null, readAt: 0, flight: null },
    spaces: { at: 0, key: '' },
    login: {
      session: null,
      finishing: false,
      importedCredential: null,
      credentialReadVersion: 0,
      importRequest: null,
      reauthSession: null,
      reauthFor: '',
    },
    connection: {
      results: new Map(),
      flights: new Map(),
      busy: new Set(),
      errors: new Map(),
      accessHideTimer: null,
      accessFor: '',
    },
    keeper: { modelsFor: '', running: new Set() },
    polling: {
      timer: null,
      polling: false,
      lastRegularPoll: 0,
      noticeTimer: null,
      actionsBusy: 0,
      deploymentRunning: false,
      releaseCheckedAt: 0,
      pollFailures: 0,
      lastGoodPoll: 0,
    },
    ui: {
      dirtyForms: new Map(),
      formVersions: new Map(),
      readVersions: new Map(),
      selectionVersion: 0,
      renderCache: new WeakMap(),
      fieldErrors: new Map(),
      suppressHash: false,
      goPrefix: false,
      goPrefixTimer: null,
    },
    hooks: {},
  };
}

export const state = createState();

export function resetState() {
  const fresh = createState();
  for (const k of Object.keys(fresh)) state[k] = fresh[k];
  return state;
}

export const identity = (scope = state.selection.selected) => `${scope.target}|${scope.account}`;

export const sameAccount = (scope) => identity(scope) === identity();

export function invalidateRead(section) {
  const id = (state.ui.readVersions.get(section) || 0) + 1;
  state.ui.readVersions.set(section, id);
  return id;
}

export function beginRead(section, scope = { ...state.selection.selected }) {
  const id = invalidateRead(section);
  const selectionVersion = state.ui.selectionVersion;
  return {
    scope,
    valid: () => state.ui.readVersions.get(section) === id
      && state.ui.selectionVersion === selectionVersion
      && sameAccount(scope),
  };
}
