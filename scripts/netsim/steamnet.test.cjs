// Exercises the Steam transport (src/main/steamNet.js) against a fake Steam client and a fake
// Electron: packets batched per poll, a newcomer's early packets held until Steam lists them.
//   npm run test:net
const Module = require('node:module');
const path = require('node:path');

const sent = []; // [channel, ...args] delivered to the page
const fakeWindow = { isDestroyed: () => false, webContents: { send: (...a) => sent.push(a) } };
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { BrowserWindow: { getAllWindows: () => [fakeWindow] } };
  return origLoad.call(this, req, ...rest);
};
const { SteamNet } = require(path.join(__dirname, '..', '..', 'src/main/steamNet.js'));

const SELF = '100';
const sid = (s) => ({ steamId64: BigInt(s) });
let members = [SELF, '200'];
const inbox = [];
const accepted = [];
const lobby = {
  id: 555n,
  getFullData: () => ({ hwmp: '1', proto: '3' }),
  getOwner: () => sid(SELF),
  getMembers: () => members.map(sid),
  getMemberLimit: () => 8,
  leave() {}, mergeFullData: () => true, setJoinable: () => true,
};
const client = {
  callback: { register: () => ({ disconnect() {} }) },
  localplayer: { getSteamId: () => sid(SELF), getName: () => 'me' },
  apps: {},
  matchmaking: {},
  networking: {
    isP2PPacketAvailable: () => (inbox.length ? inbox[0].data.length : 0),
    readP2PPacket: () => { const p = inbox.shift(); return { steamId: sid(p.from), data: Buffer.from(p.data) }; },
    acceptP2PSession: (id) => accepted.push(String(id)),
    sendP2PPacket: () => true,
  },
};

let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); if (!ok) failures++; };
const packets = () => sent.filter((s) => s[0] === 'hwmp:net:packets').flatMap((s) => s[1].map((from, i) => [from, Array.from(s[2][i])]));

const net = new SteamNet({ modVersion: '0.2.2' });
// attach() starts timers; drive poll() by hand instead.
const realSetInterval = global.setInterval;
global.setInterval = () => 0;
net.attach(client);
global.setInterval = realSetInterval;
net.lobby = lobby;
net.refreshMembers();
check('accepts sessions of lobby members', accepted.includes('200'), accepted.join(','));

// Several packets in one poll arrive as one message, in order.
inbox.push({ from: '200', data: [2, 1] }, { from: '200', data: [2, 2] }, { from: '200', data: [1, 3] });
net.poll();
const batches = sent.filter((s) => s[0] === 'hwmp:net:packets');
check('one message per poll', batches.length === 1 && batches[0][1].length === 3, JSON.stringify(batches));
check('packets in order', JSON.stringify(packets()) === JSON.stringify([['200', [2, 1]], ['200', [2, 2]], ['200', [1, 3]]]), JSON.stringify(packets()));

// A newcomer's packets before Steam lists them: held, then delivered once they're a member.
sent.length = 0;
inbox.push({ from: '300', data: [2, 9] }, { from: '300', data: [2, 10] });
net.poll();
check('newcomer packets not delivered yet', packets().length === 0, JSON.stringify(packets()));
members = [SELF, '200', '300'];
net.refreshMembers();
check('newcomer packets delivered once listed', JSON.stringify(packets()) === JSON.stringify([['300', [2, 9]], ['300', [2, 10]]]), JSON.stringify(packets()));
check('newcomer session accepted', accepted.includes('300'));
check('lobby update sent before their packets', sent.findIndex((s) => s[0] === 'hwmp:lobby:update') < sent.findIndex((s) => s[0] === 'hwmp:net:packets'));

// Strangers never get through, and what they sent is forgotten.
sent.length = 0;
for (let i = 0; i < 100; i++) inbox.push({ from: '999', data: [2, i] });
net.lastMissRefresh = 0;
net.poll();
check('stranger packets held at most 64', net.held.get('999').packets.length === 64);
const realNow = Date.now;
Date.now = () => realNow() + 10000;
net.refreshMembers();
Date.now = realNow;
check('stranger packets dropped after a while', !net.held.has('999') && packets().length === 0);

// Leaving clears everything.
inbox.push({ from: '400', data: [2, 1] });
net.lastMissRefresh = 0;
net.poll();
net.leave(true);
check('leaving forgets held packets', net.held.size === 0);

console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
