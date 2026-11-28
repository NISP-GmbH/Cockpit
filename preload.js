'use strict';

const { contextBridge, ipcRenderer, clipboard } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');

// file:// URL of the guest preload injected into web <webview>s (adds Ctrl+wheel zoom).
const WEBVIEW_PRELOAD = pathToFileURL(path.join(__dirname, 'webview-preload.js')).toString();

/**
 * Locked-down bridge between the renderer (terminal UI) and the main process (SSH).
 * The renderer has no direct Node access; everything goes through this API.
 */
contextBridge.exposeInMainWorld('sshApi', {
  webviewPreload: WEBVIEW_PRELOAD, // guest preload path for <webview preload="…">
  // --- session profiles ---
  // --- clipboard (PuTTY-style copy on select / right-click paste) ---
  clipboardWrite: (text) => clipboard.writeText(text),
  clipboardRead: () => clipboard.readText(),
  clipConfig: (o) => ipcRenderer.invoke('clip:config', o),
  clipList: () => ipcRenderer.invoke('clip:list'),
  clipUse: (id) => ipcRenderer.invoke('clip:use', { id }),
  clipRemove: (id) => ipcRenderer.invoke('clip:remove', { id }),
  clipClear: () => ipcRenderer.invoke('clip:clear'),
  onClipChanged: (cb) => ipcRenderer.on('clip:changed', (_e, p) => cb(p)),

  loadSessions: () => ipcRenderer.invoke('store:load'),
  saveSessions: (sessions) => ipcRenderer.invoke('store:save', sessions),
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  discoverKeys: () => ipcRenderer.invoke('keys:discover'),
  browseKey: () => ipcRenderer.invoke('keys:browse'),

  // --- connection lifecycle (per tabId) ---
  connect: (opts) => ipcRenderer.invoke('ssh:connect', opts),
  write: (tabId, data) => ipcRenderer.send('ssh:write', { tabId, data }),

  // --- SFTP ---
  sftpList: (tabId, dir) => ipcRenderer.invoke('sftp:list', { tabId, dir }),
  sftpDownload: (tabId, remotePath, name) =>
    ipcRenderer.invoke('sftp:download', { tabId, remotePath, name }),
  sftpUpload: (tabId, dir) => ipcRenderer.invoke('sftp:upload', { tabId, dir }),
  sftpUploadPaths: (tabId, dir, paths) => ipcRenderer.invoke('sftp:uploadPaths', { tabId, dir, paths }),
  sshFirstHop: (tabId) => ipcRenderer.invoke('ssh:firstHop', { tabId }),
  sftpReadFile: (tabId, remotePath, max) => ipcRenderer.invoke('sftp:readFile', { tabId, remotePath, max }),
  sshStreamIn: (tabId, path, size, index, count) => ipcRenderer.invoke('ssh:streamIn', { tabId, path, size, index, count }),
  sshStreamStop: (tabId) => ipcRenderer.send('ssh:streamStop', { tabId }),
  // { tabId, dir: up|down, name, index, count, done, total } while a transfer runs
  onSftpProgress: (cb) => {
    const handler = (_e, p) => cb(p);
    ipcRenderer.on('sftp:progress', handler);
    return () => ipcRenderer.removeListener('sftp:progress', handler);
  },
  sftpDelete: (tabId, path, isDir) => ipcRenderer.invoke('sftp:delete', { tabId, path, isDir }),
  saveBase64: (name, b64) => ipcRenderer.invoke('file:saveBase64', { name, b64 }),
  pickBase64: (maxBytes) => ipcRenderer.invoke('file:pickBase64', { maxBytes }),
  previewPdf: (name, b64) => ipcRenderer.invoke('file:previewPdf', { name, b64 }),
  resize: (tabId, cols, rows) => ipcRenderer.send('ssh:resize', { tabId, cols, rows }),
  disconnect: (tabId) => ipcRenderer.send('ssh:disconnect', { tabId }),

  // --- Port forwarding (SSH tunnels) ---
  tunnelList: (tabId) => ipcRenderer.invoke('tunnel:list', { tabId }),
  tunnelStart: (spec) => ipcRenderer.invoke('tunnel:start', spec),
  tunnelStop: (id) => ipcRenderer.invoke('tunnel:stop', { id }),
  onTunnelUpdate: (cb) => {
    const handler = (_e, t) => cb(t);
    ipcRenderer.on('tunnel:update', handler);
    return () => ipcRenderer.removeListener('tunnel:update', handler);
  },

  // --- App-usage accounting ---
  apptrackSetEnabled: (on, intervalSec, detailed) => ipcRenderer.invoke('apptrack:setEnabled', { on, intervalSec, detailed }),
  apptrackGetState: () => ipcRenderer.invoke('apptrack:getState'),
  apptrackClear: () => ipcRenderer.invoke('apptrack:clear'),
  apptrackRemove: (app, days) => ipcRenderer.invoke('apptrack:remove', { app, days }),
  onApptrackSample: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('apptrack:sample', handler);
    return () => ipcRenderer.removeListener('apptrack:sample', handler);
  },

  // --- Host vitals ---
  vitalsStart: (tabId, intervalMs) => ipcRenderer.send('vitals:start', { tabId, intervalMs }),
  vitalsStop: (tabId) => ipcRenderer.send('vitals:stop', { tabId }),
  onVitals: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('vitals:sample', handler);
    return () => ipcRenderer.removeListener('vitals:sample', handler);
  },

  // --- Slack ---
  slackSaveTokens: (tokens) => ipcRenderer.invoke('slack:saveTokens', tokens),
  slackLoadTokens: () => ipcRenderer.invoke('slack:loadTokens'),
  slackConnect: (tokens) => ipcRenderer.invoke('slack:connect', tokens),
  slackChannels: () => ipcRenderer.invoke('slack:channels'),
  slackHistory: (channel) => ipcRenderer.invoke('slack:history', { channel }),
  slackSend: (channel, text, threadTs) => ipcRenderer.invoke('slack:send', { channel, text, threadTs }),
  slackReplies: (channel, ts) => ipcRenderer.invoke('slack:replies', { channel, ts }),
  slackPresence: (user) => ipcRenderer.invoke('slack:presence', { user }),
  slackImage: (url) => ipcRenderer.invoke('slack:image', { url }),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),

  // --- ssh:// link handling ---
  setSshProtocol: (on) => ipcRenderer.invoke('app:setSshProtocol', on),
  onSshUrl: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('ssh:open-url', handler);
    return () => ipcRenderer.removeListener('ssh:open-url', handler);
  },

  // --- Black Box (local event timeline) ---
  blackboxLog: (events) => ipcRenderer.invoke('blackbox:log', events),
  blackboxQuery: (range) => ipcRenderer.invoke('blackbox:query', range || {}),
  blackboxClear: () => ipcRenderer.invoke('blackbox:clear'),
  blackboxStats: () => ipcRenderer.invoke('blackbox:stats'),
  blackboxTrim: (days) => ipcRenderer.invoke('blackbox:trim', days),

  // --- Project accounting ---
  projectGetState: () => ipcRenderer.invoke('project:getState'),
  projectAdd: (name, color) => ipcRenderer.invoke('project:add', { name, color }),
  projectRename: (id, name) => ipcRenderer.invoke('project:rename', { id, name }),
  projectSetColor: (id, color) => ipcRenderer.invoke('project:setColor', { id, color }),
  projectSetCurrent: (id) => ipcRenderer.invoke('project:setCurrent', { id }),
  projectSetRunning: (on) => ipcRenderer.invoke('project:setRunning', { on }),
  projectStartSegment: (projectId, start) => ipcRenderer.invoke('project:startSegment', { projectId, start }),
  projectTouchSegment: (end) => ipcRenderer.invoke('project:touchSegment', { end }),
  projectStopSegment: (end) => ipcRenderer.invoke('project:stopSegment', { end }),
  projectReassign: (start, end, toId) => ipcRenderer.invoke('project:reassign', { start, end, toId }),
  projectReassignRecent: (fromId, toId, seconds) => ipcRenderer.invoke('project:reassignRecent', { fromId, toId, seconds }),
  projectSetSegments: (segments) => ipcRenderer.invoke('project:setSegments', { segments }),
  projectAddSegment: (projectId, start, end, note) => ipcRenderer.invoke('project:addSegment', { projectId, start, end, note }),
  projectUpdateSegment: (id, patch) => ipcRenderer.invoke('project:updateSegment', { id, patch }),
  projectDeleteSegment: (id) => ipcRenderer.invoke('project:deleteSegment', { id }),
  projectDeleteProject: (id, reassignToId) => ipcRenderer.invoke('project:deleteProject', { id, reassignToId }),

  // --- code-server (local VS Code) ---
  codeOpen: (opts) => ipcRenderer.invoke('code:open', opts || {}),
  codeStop: () => ipcRenderer.invoke('code:stop'),
  codeStatus: () => ipcRenderer.invoke('code:status'),
  codePickFolder: () => ipcRenderer.invoke('code:pickFolder'),
  onCodeLog: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('code:log', handler);
    return () => ipcRenderer.removeListener('code:log', handler);
  },

  // --- Local terminal (node-pty) ---
  ptySpawn: (tabId, opts) => ipcRenderer.invoke('pty:spawn', { tabId, ...(opts || {}) }),
  ptyWrite: (tabId, data) => ipcRenderer.send('pty:write', { tabId, data }),
  ptyResize: (tabId, cols, rows) => ipcRenderer.send('pty:resize', { tabId, cols, rows }),
  ptyKill: (tabId) => ipcRenderer.send('pty:kill', { tabId }),
  onPtyData: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('pty:data', handler);
    return () => ipcRenderer.removeListener('pty:data', handler);
  },
  onPtyExit: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('pty:exit', handler);
    return () => ipcRenderer.removeListener('pty:exit', handler);
  },
  // --- Screen control for programs in local terminals (screen-control.js); tokens never come here ---
  screenStatus: () => ipcRenderer.invoke('screen:status'),
  screenConfigure: (o) => ipcRenderer.invoke('screen:configure', o),
  screenAnswer: (askId, choice, opts) => ipcRenderer.send('screen:answer', { askId, choice, step: opts && opts.step }),
  screenStepAnswer: (id, choice) => ipcRenderer.send('screen:stepAnswer', { id, choice }), // the pill
  screenStepMode: (on) => ipcRenderer.send('screen:stepMode', { on: !!on }), // the pill's Step switch
  screenPageAnswer: (reqId, result) => ipcRenderer.send('screen:pageAnswer', { reqId, result }), // read_terminal
  screenStop: () => ipcRenderer.send('screen:stop'),
  screenRecipes: () => ipcRenderer.invoke('screen:recipes'), // what watch_me kept
  screenRecipeDelete: (name) => ipcRenderer.invoke('screen:recipeDelete', { name }),
  screenRevoke: (tabId) => ipcRenderer.send('screen:revoke', { tabId }),
  screenTitle: (tabId, title) => ipcRenderer.send('screen:title', { tabId, title }),
  onScreenAsk: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('screen:ask', handler);
    return () => ipcRenderer.removeListener('screen:ask', handler);
  },
  onScreenAsked: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('screen:asked', handler);
    return () => ipcRenderer.removeListener('screen:asked', handler);
  },
  onScreenEvent: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('screen:event', handler);
    return () => ipcRenderer.removeListener('screen:event', handler);
  },
  onScreenStatus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('screen:status', handler);
    return () => ipcRenderer.removeListener('screen:status', handler);
  },
  onScreenIndicator: (cb) => ipcRenderer.on('screen:indicator', (_e, d) => cb(d)), // the indicator window
  onScreenPage: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('screen:page', handler);
    return () => ipcRenderer.removeListener('screen:page', handler);
  },
  // --- App windows in a tab (embed-host.js) ---
  embedOpen: (tabId, exe, link) => ipcRenderer.invoke('embed:open', { tabId, exe, link }),
  embedOp: (tabId, msg) => ipcRenderer.send('embed:op', { tabId, msg }),
  embedClose: (tabId) => ipcRenderer.send('embed:close', { tabId }),
  embedPickExe: () => ipcRenderer.invoke('embed:pickExe'),
  onEmbedEvent: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('embed:event', handler);
    return () => ipcRenderer.removeListener('embed:event', handler);
  },
  focusWindow: () => ipcRenderer.invoke('app:focus'),
  bringToFront: () => ipcRenderer.invoke('app:toFront'),
  capturePage: (rect) => ipcRenderer.invoke('app:capturePage', rect),
  openTerminal: (opts) => ipcRenderer.invoke('app:openTerminal', opts),

  // --- Web extensions ---
  webAddExtension: () => ipcRenderer.invoke('web:addExtension'),
  webListExtensions: () => ipcRenderer.invoke('web:listExtensions'),
  webClearExtensions: () => ipcRenderer.invoke('web:clearExtensions'),

  // --- Mini-cockpit (PiP) ---
  pipUpdate: (data) => ipcRenderer.send('pip:update', data), // main renderer → PiP
  pipSetEnabled: (on) => ipcRenderer.invoke('pip:setEnabled', on),
  pipFocusMain: () => ipcRenderer.send('pip:focusMain'), // PiP → focus main window
  onPipData: (cb) => ipcRenderer.on('pip:data', (_e, d) => cb(d)), // PiP receives data

  // --- Google (Gmail + Calendar) ---
  googleLoadConfig: () => ipcRenderer.invoke('google:loadConfig'),
  googleConnect: (cfg) => ipcRenderer.invoke('google:connect', cfg),
  googleStatus: () => ipcRenderer.invoke('google:status'),
  googleRecentMail: (q) => ipcRenderer.invoke('google:recentMail', { q }),
  googleMessageBody: (id) => ipcRenderer.invoke('google:messageBody', { id }),
  googleAttachment: (messageId, attachmentId, mimeType) =>
    ipcRenderer.invoke('google:attachment', { messageId, attachmentId, mimeType }),
  googleTrashMessage: (id) => ipcRenderer.invoke('google:trashMessage', { id }),
  googleAddLabel: (id, name) => ipcRenderer.invoke('google:addLabel', { id, name }),
  googleUpcomingEvents: () => ipcRenderer.invoke('google:upcomingEvents'),
  googleDisconnect: () => ipcRenderer.invoke('google:disconnect'),
  // Mail tab
  mailListThreads: (o) => ipcRenderer.invoke('mail:listThreads', o),
  mailGetThread: (id) => ipcRenderer.invoke('mail:getThread', { id }),
  mailModifyThread: (id, add, remove) => ipcRenderer.invoke('mail:modifyThread', { id, add, remove }),
  mailTrashThread: (id) => ipcRenderer.invoke('mail:trashThread', { id }),
  mailUntrashThread: (id) => ipcRenderer.invoke('mail:untrashThread', { id }),
  mailListLabels: () => ipcRenderer.invoke('mail:listLabels'),
  mailUnreadCount: (q) => ipcRenderer.invoke('mail:unreadCount', { q }),
  mailCanSend: () => ipcRenderer.invoke('mail:canSend'),
  mailSendAs: () => ipcRenderer.invoke('mail:sendAs'),
  mailThreadOf: (id) => ipcRenderer.invoke('mail:threadOf', { id }),
  mailSend: (o) => ipcRenderer.invoke('mail:send', o),
  mailGetDraft: (o) => ipcRenderer.invoke('mail:getDraft', o), // { draftId } or { messageId }
  mailSaveDraft: (o) => ipcRenderer.invoke('mail:saveDraft', o),
  mailDeleteDraft: (id, messageId) => ipcRenderer.invoke('mail:deleteDraft', { id, messageId }),
  mailTrashMessage: (id) => ipcRenderer.invoke('mail:trashMessage', { id }),
  mailUntrashMessage: (id, addInbox) => ipcRenderer.invoke('mail:untrashMessage', { id, addInbox }),
  mailFetchImage: (url) => ipcRenderer.invoke('mail:fetchImage', { url }),
  mailResolveUrl: (url) => ipcRenderer.invoke('mail:resolveUrl', { url }),
  mailInviteInfo: (o) => ipcRenderer.invoke('mail:inviteInfo', o),
  mailInviteRespond: (o) => ipcRenderer.invoke('mail:inviteRespond', o),
  // the Calendar tab
  calMeta: () => ipcRenderer.invoke('cal:meta'),
  calEvents: (o) => ipcRenderer.invoke('cal:events', o), // { timeMin, timeMax }
  calCreate: (o) => ipcRenderer.invoke('cal:create', o),
  calUpdate: (o) => ipcRenderer.invoke('cal:update', o), // { eventId, patch, sendUpdates }
  calDelete: (o) => ipcRenderer.invoke('cal:delete', o),
  calUndelete: (o) => ipcRenderer.invoke('cal:undelete', o),
  calRespond: (o) => ipcRenderer.invoke('cal:respond', o), // { eventId, response }
  mailInviteImport: (o) => ipcRenderer.invoke('mail:inviteImport', o), // an outside invitation into your calendar
  mailInviteRemove: (o) => ipcRenderer.invoke('mail:inviteRemove', o), // a cancelled one out of it
  // agent replies: config is write-only from here (getConfig says what is SET, never the key)
  agentGetConfig: () => ipcRenderer.invoke('agent:getConfig'),
  agentSetConfig: (o) => ipcRenderer.invoke('agent:setConfig', o),
  agentModels: () => ipcRenderer.invoke('agent:models'),
  agentStart: (o) => ipcRenderer.invoke('agent:start', o),
  agentJob: (id) => ipcRenderer.invoke('agent:job', { id }),
  // fast AI replies: same rule, the key stays in main
  aiGetConfig: () => ipcRenderer.invoke('ai:getConfig'),
  aiSetConfig: (o) => ipcRenderer.invoke('ai:setConfig', o),
  aiTest: () => ipcRenderer.invoke('ai:test'),
  aiDraft: (reqId, input) => ipcRenderer.invoke('ai:draft', { reqId, input }),
  aiCancel: (reqId) => ipcRenderer.invoke('ai:cancel', { reqId }),
  aiTask: (reqId, kind, input) => ipcRenderer.invoke('ai:task', { reqId, kind, input }), // rewrite / translate / explain / command
  onAiDelta: (cb) => ipcRenderer.on('ai:delta', (_e, p) => cb(p)),
  mailCancelSend: (id) => ipcRenderer.invoke('mail:cancelSend', { id }),
  mailSendNow: (id) => ipcRenderer.invoke('mail:sendNow', { id }),
  mailContacts: (o) => ipcRenderer.invoke('mail:contacts', o || {}),
  onMailSendResult: (cb) => ipcRenderer.on('mail:sendResult', (_e, p) => cb(p)),
  onMailContacts: (cb) => ipcRenderer.on('mail:contacts', (_e, p) => cb(p)),
  slackDisconnect: () => ipcRenderer.invoke('slack:disconnect'),
  slackForgetTokens: () => ipcRenderer.invoke('slack:forgetTokens'),

  // --- WhatsApp (Baileys, QR login) ---
  whatsappConnect: () => ipcRenderer.invoke('whatsapp:connect'),
  whatsappStatus: () => ipcRenderer.invoke('whatsapp:status'),
  whatsappSend: (jid, text) => ipcRenderer.invoke('whatsapp:send', { jid, text }),
  whatsappLogout: () => ipcRenderer.invoke('whatsapp:logout'),
  onWhatsappMessage: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('whatsapp:message', handler);
    return () => ipcRenderer.removeListener('whatsapp:message', handler);
  },
  onWhatsappStatus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('whatsapp:status', handler);
    return () => ipcRenderer.removeListener('whatsapp:status', handler);
  },
  onWhatsappQr: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('whatsapp:qr', handler);
    return () => ipcRenderer.removeListener('whatsapp:qr', handler);
  },
  onWebCtxNote: (cb) => ipcRenderer.on('web:ctx-note', (_e, p) => cb(p)), // right-click -> sticky note
  onWebOpenTab: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('web:open-tab', handler);
    return () => ipcRenderer.removeListener('web:open-tab', handler);
  },
  onSlackMessage: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('slack:message', handler);
    return () => ipcRenderer.removeListener('slack:message', handler);
  },
  onSlackStatus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('slack:status', handler);
    return () => ipcRenderer.removeListener('slack:status', handler);
  },

  // --- events from main (return unsubscribe fns) ---
  onData: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('ssh:data', handler);
    return () => ipcRenderer.removeListener('ssh:data', handler);
  },
  onStatus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('ssh:status', handler);
    return () => ipcRenderer.removeListener('ssh:status', handler);
  },
  onError: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('ssh:error', handler);
    return () => ipcRenderer.removeListener('ssh:error', handler);
  },
  onClose: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('ssh:close', handler);
    return () => ipcRenderer.removeListener('ssh:close', handler);
  },
});
