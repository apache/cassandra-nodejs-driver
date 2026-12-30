/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
'use strict';
const { assert } = require('chai');
const events = require('events');
const proxyquire = require('proxyquire');
const util = require('util');

const helper = require('../test-helper.js');
const ControlConnection = require('../../lib/control-connection');
const Host = require('../../lib/host').Host;
const utils = require('../../lib/utils');
const Metadata = require('../../lib/metadata');
const types = require('../../lib/types');
const errors = require('../../lib/errors');
const policies = require('../../lib/policies');
const clientOptions = require('../../lib/client-options');
const ProfileManager = require('../../lib/execution-profile').ProfileManager;

describe('ControlConnection', function () {
  describe('constructor', function () {
    it('should create a new metadata instance', function () {
      const cc = new ControlConnection(clientOptions.extend({}, helper.baseOptions));
      helper.assertInstanceOf(cc.metadata, Metadata);
    });
  });
  describe('#init()', function () {
    this.timeout(20000);

    const localhost = 'localhost';

    async function testResolution(CcMock, expectedHosts, expectedResolved, hostName) {
      if (!expectedResolved) {
        expectedResolved = expectedHosts;
      }

      const contactPointHostName = (hostName || localhost);
      const state = {};
      const cc = new CcMock(clientOptions.extend({ contactPoints: [contactPointHostName] }), null, getContext({
        failBorrow: 10, state
      }));

      let err;

      try {
        await cc.init();
      } catch (e) {
        err = e;
      }

      cc.shutdown();
      assert.instanceOf(err, errors.NoHostAvailableError);
      assert.deepStrictEqual(state.connectionAttempts.sort(), expectedHosts.sort());
      const resolvedContactPoints = cc.getResolvedContactPoints();
      assert.deepStrictEqual(resolvedContactPoints.get(contactPointHostName), expectedResolved);
    }

    // Simple utility function to return a value only if we actually get a request for the name
    // "localhost".  Allows us to make our mocks a bit more stringent.
    function ifLocalhost(name, localhostVal) {
      if (name === localhost) {
        return localhostVal;
      }
      return [];
    }

    it('should resolve IPv4 and IPv6 addresses, default host (localhost) and port', () => {
      const ControlConnectionMock = proxyquire('../../lib/control-connection', { dns: {
        lookup: function (name, options, cb) {
          assert.deepStrictEqual(options, { all: true });
          cb(null, ifLocalhost(name, [
            { address: '127.0.0.1', family: 4 },
            { address: '::1', family: 6 }
          ]));
        }
      }});

      return testResolution(ControlConnectionMock,
        [ '127.0.0.1:9042', '::1:9042' ],
        [ '127.0.0.1:9042', '[::1]:9042' ]);
    });

    it('should resolve IPv4 and IPv6 addresses with non default port', () => {
      const ControlConnectionMock = proxyquire('../../lib/control-connection', { dns: {
        lookup: function (name, options, cb) {
          assert.deepStrictEqual(options, { all: true });
          cb(null, ifLocalhost(name, [
            { address: '127.0.0.1', family: 4 },
            { address: '::1', family: 6 }
          ]));
        }
      }});

      return testResolution(ControlConnectionMock,
        [ '127.0.0.1:9999', '::1:9999' ],
        [ '127.0.0.1:9999', '[::1]:9999' ],
        'localhost:9999');
    });

    it('should resolve all IPv4 and IPv6 addresses using the operating system resolver', () => {
      const ControlConnectionMock = proxyquire('../../lib/control-connection', { dns: {
        resolve4: function () {
          throw new Error('dns.resolve4() should not be used');
        },
        resolve6: function () {
          throw new Error('dns.resolve6() should not be used');
        },
        lookup: function (name, options, cb) {
          assert.strictEqual(name, 'localhost');
          assert.deepStrictEqual(options, { all: true });
          cb(null, [
            { address: '1', family: 4 },
            { address: '2', family: 4 },
            { address: '10', family: 6 },
            { address: '20', family: 6 }
          ]);
        }
      }});

      return testResolution(ControlConnectionMock,
        [ '1:9042', '2:9042', '10:9042', '20:9042' ],
        [ '1:9042', '2:9042', '[10]:9042', '[20]:9042' ]);
    });

    it('should handle system resolver errors', function () {
      const ControlConnectionMock = proxyquire('../../lib/control-connection', { dns: {
        lookup: function (name, options, cb) {
          cb(new Error('Test error'));
        }
      }});

      return testResolution(ControlConnectionMock, [], utils.emptyArray);
    });

    it('should handle an empty system resolver result', () => {
      const ControlConnectionMock = proxyquire('../../lib/control-connection', { dns: {
        lookup: function (name, options, cb) {
          cb(null, []);
        }
      }});

      return testResolution(ControlConnectionMock, [], utils.emptyArray);
    });

    it('should continue iterating through the hosts when borrowing a connection fails',async () => {
      const state = {};
      const contactPoints = [ '::1', '::2' ];
      const cc = newInstance({ contactPoints }, getContext({ state, failBorrow: [ 0 ] }));

      await cc.init();
      cc.shutdown();

      assert.ok(cc.initialized);
      assert.deepStrictEqual(state.connectionAttempts.sort(), contactPoints.map(x => `${x}:9042`));
      helper.assertMapEqual(
        cc.getResolvedContactPoints(),
        new Map([['::1', ['[::1]:9042']], ['::2', ['[::2]:9042']]]));
    });

    it('should borrow connections in random order', async () => {
      // collect unique permutations of borrow order.
      const borrowOrders = new Set();

      for (let i = 0; i < 20; i++) {
        const state = {};
        const cc = newInstance({ contactPoints: [ '::1', '::2', '::3', '::4' ] }, getContext({ state, failBorrow: 4 }));

        try {
          await cc.init();
        } catch (err) {
          cc.hosts.values().forEach(h => h.shutdown());
          helper.assertInstanceOf(err, errors.NoHostAvailableError);
          borrowOrders.add(state.connectionAttempts.join());
        } finally {
          cc.shutdown();
        }
      }

      // should have been more than 1 unique permutation
      assert.ok(borrowOrders.size > 1);
    });

    it('should callback with NoHostAvailableError when borrowing all connections fail', async () => {
      const cc = newInstance({ contactPoints: [ '::1', '::2' ] }, getContext({ failBorrow: 2 }));

      let err;

      try {
        await cc.init();
      } catch (e) {
        err = e;
      }

      cc.shutdown();
      cc.hosts.values().forEach(h => h.shutdown());
      helper.assertInstanceOf(err, errors.NoHostAvailableError);
      assert.strictEqual(Object.keys(err.innerErrors).length, 2);
      assert.ok(!cc.initialized);
    });

    it('should continue iterating through the hosts when metadata retrieval fails',async () => {
      const cc = newInstance({ contactPoints: [ '::1', '::2' ] }, getContext({
        queryResults: { '::1': 'Test error, failed query' }
      }));

      await cc.init();

      cc.shutdown();
      cc.hosts.values().forEach(h => h.shutdown());
    });

    it('should listen to socketClose and reconnect', async () => {
      const state = {};
      const peersRows = [
        {'rpc_address': types.InetAddress.fromString('::2') }
      ];

      const lbp = new policies.loadBalancing.RoundRobinPolicy();

      const cc = newInstance({ contactPoints: [ '::1', '::2' ], policies: { loadBalancing: lbp } }, getContext({
        state, queryResults: { 'peers': peersRows }
      }));

      await cc.init();

      assert.ok(state.connection);
      assert.strictEqual(state.hostsTried.length, 0);
      assert.strictEqual(state.connectionAttempts.length, 1);
      lbp.init(null, cc.hosts, utils.noop);

      state.connection.emit('socketClose');

      await helper.delayAsync();

      // Attempted reconnection and succeeded
      assert.strictEqual(state.hostsTried.length, 1);
      cc.shutdown();
      cc.hosts.values().forEach(h => h.shutdown());
    });

    it('should add an address if previous resolution failed', async () => {
      let dnsWorks = false;
      const hostname = 'my-host-name';
      const resolvedAddresses = ['1','2'];

      const ControlConnectionMock = proxyquire('../../lib/control-connection', { dns: {
        lookup: function (name, options, cb) {
          if (dnsWorks) {
            cb(null, resolvedAddresses.map(address => ({ address, family: 4 })));
          }
          else {
            cb(null, []);
          }
        }
      }});
      const cc = new ControlConnectionMock(
        clientOptions.extend({ contactPoints: [hostname] }),
        null,
        getContext());

      let err = null;

      try {
        await cc.init();
      } catch (e) {
        err = e;
      }
      assert.instanceOf(err, errors.NoHostAvailableError);
      assert.deepStrictEqual(cc.getResolvedContactPoints().get(hostname), utils.emptyArray);

      // Make DNS resolution magically work and re-run initialization
      err = null;
      dnsWorks = true;

      try {
        await cc.init();
      } catch (e) {
        err = e;
      }

      assert.isNull(err);
      assert.deepStrictEqual(
        cc.getResolvedContactPoints().get(hostname),
        resolvedAddresses.map(a => a + ":9042"));
    });
  });

  describe('#getAddressForPeerHost()', function() {
    it('should handle null, 0.0.0.0 and valid addresses', async () => {
      const options = clientOptions.extend({}, helper.baseOptions);
      const cc = newInstance(options);
      cc.host = new Host('2.2.2.2', 1, options);
      cc.log = helper.noop;
      const peer = getInet([100, 100, 100, 100]);

      assert.strictEqual(
        await cc.getAddressForPeerHost({ 'rpc_address': getInet([1, 2, 3, 4]), peer }, 9042), '1.2.3.4:9042');
      assert.strictEqual(
        await cc.getAddressForPeerHost({ 'rpc_address': getInet([0, 0, 0, 0]), peer }, 9001), '100.100.100.100:9001');

      assert.strictEqual(await cc.getAddressForPeerHost({ 'rpc_address': null, peer }, 9042), null);
    });

    it('should call the AddressTranslator', async () => {
      const options = clientOptions.extend({}, helper.baseOptions);
      let address = null;
      let port = null;
      options.policies.addressResolution = policies.defaultAddressTranslator();
      options.policies.addressResolution.translate = function (addr, p, cb) {
        address = addr;
        port = p;
        cb(addr + ':' + p);
      };

      const cc = newInstance(options);
      cc.host = new Host('2.2.2.2', 1, options);
      cc.log = helper.noop;

      const row = {'rpc_address': getInet([5, 2, 3, 4]), peer: null};
      assert.strictEqual(await cc.getAddressForPeerHost(row, 9055), '5.2.3.4:9055');
      assert.strictEqual(address, '5.2.3.4');
      assert.strictEqual(port, 9055);
    });
  });

  describe('#setPeersInfo()', function () {
    it('should not add invalid addresses',async () => {
      const options = clientOptions.extend({}, helper.baseOptions);
      delete options.localDataCenter;
      const cc = newInstance(options);
      cc.host = new Host('18.18.18.18', 1, options);
      const rows = [
        //valid rpc address
        {'rpc_address': getInet([5, 4, 3, 2]), peer: getInet([1, 1, 1, 1])},
        //valid rpc address
        {'rpc_address': getInet([9, 8, 7, 6]), peer: getInet([1, 1, 1, 1])},
        //should not be added
        {'rpc_address': null, peer: utils.allocBufferFromArray([1, 1, 1, 1])},
        //should use peer address
        {'rpc_address': getInet([0, 0, 0, 0]), peer: getInet([5, 5, 5, 5])}
      ];

      await cc.setPeersInfo(true, { rows });
      assert.strictEqual(cc.hosts.length, 3);
      assert.ok(cc.hosts.get('5.4.3.2:9042'));
      assert.ok(cc.hosts.get('9.8.7.6:9042'));
      assert.ok(cc.hosts.get('5.5.5.5:9042'));
    });

    it('should set the host datacenter and cassandra version', async () => {
      const options = utils.extend(clientOptions.extend({}, helper.baseOptions), { localDataCenter: 'dc101' });
      const cc = newInstance(options);
      const rows = [
        //valid rpc address
        {'rpc_address': getInet([5, 4, 3, 2]), peer: getInet([1, 1, 1, 1]), data_center: 'dc100', release_version: '2.1.4'},
        //valid rpc address
        {'rpc_address': getInet([9, 8, 7, 6]), peer: getInet([1, 1, 1, 1]), data_center: 'dc101', release_version: '2.1.4'}
      ];

      await cc.setPeersInfo(true, { rows });
      assert.strictEqual(cc.hosts.length, 2);
      assert.ok(cc.hosts.get('5.4.3.2:9042'));
      assert.strictEqual(cc.hosts.get('5.4.3.2:9042').datacenter, 'dc100');
      assert.strictEqual(cc.hosts.get('5.4.3.2:9042').cassandraVersion, '2.1.4');
      assert.ok(cc.hosts.get('9.8.7.6:9042'));
      assert.strictEqual(cc.hosts.get('9.8.7.6:9042').datacenter, 'dc101');
      assert.strictEqual(cc.hosts.get('9.8.7.6:9042').cassandraVersion, '2.1.4');
    });

    it('should throw an error if configured localDataCenter is not found among hosts', async () => {
      const options = utils.extend(clientOptions.extend({}, helper.baseOptions), { localDataCenter: 'dc102' });
      const cc = newInstance(options);
      const rows = [
        //valid rpc address
        {'rpc_address': getInet([5, 4, 3, 2]), peer: getInet([1, 1, 1, 1]), data_center: 'dc100', release_version: '2.1.4'},
        //valid rpc address
        {'rpc_address': getInet([9, 8, 7, 6]), peer: getInet([1, 1, 1, 1]), data_center: 'dc101', release_version: '2.1.4'}
      ];

      let err;
      try {
        await cc.setPeersInfo(true, { rows });
      } catch (e) {
        err = e;
      }

      assert.instanceOf(err, errors.ArgumentError);
    });

    it('should not throw an error if localDataCenter is not configured', async () => {
      const options = clientOptions.extend({}, helper.baseOptions);
      delete options.localDataCenter;
      const cc = newInstance(options);
      const rows = [
        //valid rpc address
        {'rpc_address': getInet([5, 4, 3, 2]), peer: getInet([1, 1, 1, 1]), data_center: 'dc100', release_version: '2.1.4'},
        //valid rpc address
        {'rpc_address': getInet([9, 8, 7, 6]), peer: getInet([1, 1, 1, 1]), data_center: 'dc101', release_version: '2.1.4'}
      ];

      await cc.setPeersInfo(true, { rows });
      assert.strictEqual(cc.hosts.length, 2);
    });
  });

  describe('#refresh()', function () {
    it('should schedule reconnection when it cant borrow a connection', async () => {
      const state = {};
      const lbp = new policies.loadBalancing.RoundRobinPolicy();
      lbp.queryPlanCount = 0;
      lbp.newQueryPlan = function (ks, o, cb) {
        if (lbp.queryPlanCount++ === 0) {
          // Return an empty query plan the first time
          return cb(null, utils.arrayIterator([]));
        }
        return cb(null, [ lbp.hosts.values()[1], lbp.hosts.values()[0] ][Symbol.iterator]());
      };

      const rp = new policies.reconnection.ConstantReconnectionPolicy(40);
      rp.nextDelayCount = 0;
      rp.newSchedule = function*() {
        rp.nextDelayCount++;
        yield this.delay;
      };

      const cc = newInstance(
        { contactPoints: [ '::1' ], policies: { loadBalancing: lbp, reconnection: rp } },
        getContext({ state: state, queryResults: { 'peers': [ {'rpc_address': types.InetAddress.fromString('::2') } ] }, failBorrow: [-1,1]}));

      await cc.init();

      assert.ok(state.connection);
      assert.strictEqual(state.hostsTried.length, 0);
      assert.strictEqual(cc.hosts.length, 2);

      lbp.init(null, cc.hosts, utils.noop);
      const previousConnection = state.connection;
      state.connection.emit('socketClose');

      await helper.delayAsync(0);
      // Scheduled reconnection
      // nextDelayCount should be 2 as both the host and the control connection are reconnecting
      assert.strictEqual(rp.nextDelayCount, 2);

      await helper.delayAsync(50);

      // Reconnected
      assert.strictEqual(state.hostsTried.length, 1);
      // Changed connection
      assert.notEqual(state.connection, previousConnection);
      cc.shutdown();
      cc.hosts.values().forEach(h => h.shutdown());
    });

    context('when all hosts are DOWN', () => {
      const endpoint = '::1:9042';
      let cc;
      let state;
      let removedHosts;

      beforeEach(async () => {
        state = {};
        removedHosts = [];

        const lbp = new policies.loadBalancing.RoundRobinPolicy();
        const testContext = getContext({ state, queryResults: { 'peers': [] } });

        cc = newInstance({
          contactPoints: [ '::1' ],
          policies: {
            loadBalancing: lbp,
            // Use a long delay to prevent the host pool from reconnecting on its own during the test
            reconnection: new policies.reconnection.ConstantReconnectionPolicy(60000)
          },
          pooling: helper.getPoolingOptions(1, 1)
        }, testContext);

        await cc.init();
        lbp.init(null, cc.hosts, utils.noop);

        // Set the distance, for the pool to have an expected size and the host to be marked as DOWN when it's empty
        cc._profileManager.getDistance(cc.host);
        cc.hosts.on('remove', h => removedHosts.push(h));
      });

      afterEach(() => {
        cc.shutdown();
        cc.hosts.values().concat(removedHosts).forEach(h => h.shutdown());
      });

      /** Closes the only open connection, causing the host to be DOWN, and waits for the reconnection. */
      async function disconnectAndRecover() {
        const previousConnection = cc.connection;
        const host = cc.host;
        let wasDown = false;
        host.once('down', () => wasDown = true);

        previousConnection.emit('socketClose');
        await helper.delayAsync(50);

        assert.isTrue(wasDown);
        assert.ok(cc.connection);
        assert.notStrictEqual(cc.connection, previousConnection);
      }

      it('should reuse the existing host and mark it as UP', async () => {
        const host = cc.host;
        const addedHosts = [];
        cc.hosts.on('add', h => addedHosts.push(h));

        await disconnectAndRecover();

        // It reconnected using the contact points, not the host pool
        assert.strictEqual(state.hostsTried.length, 0);
        assert.deepStrictEqual(state.connectionAttempts, [ endpoint, endpoint ]);

        assert.strictEqual(cc.host, host);
        assert.strictEqual(cc.hosts.length, 1);
        assert.strictEqual(cc.hosts.get(endpoint), host);
        assert.lengthOf(addedHosts, 0);
        assert.lengthOf(removedHosts, 0);

        assert.isTrue(host.isUp());
        assert.deepStrictEqual(host.pool.connections, [ cc.connection ]);
      });

      it('should re-prepare the queries before marking the reused host as UP', async () => {
        const query = 'SELECT * FROM ks1.table1 WHERE id = ?';
        const info = cc.metadata.getPreparedInfo(null, query);
        info.queryId = utils.allocBufferFromString('id1');
        info.query = query;
        cc.metadata.setPreparedById(info);

        const host = cc.host;
        const prepared = [];
        const createConnection = cc._createConnection;
        cc._createConnection = contactPoint => {
          const c = createConnection(contactPoint);
          c.prepareOnceAsync = q => {
            prepared.push({ query: q, isUp: host.isUp() });
            return Promise.resolve();
          };
          return c;
        };

        await disconnectAndRecover();

        assert.deepStrictEqual(prepared, [ { query, isUp: false } ]);
        assert.isTrue(host.isUp());
      });

      it('should register the listeners once per reconnection', async () => {
        const getListenerCount = () => ({
          down: cc.host.listenerCount('down'),
          ignore: cc.host.listenerCount('ignore'),
          socketClose: cc.connection.listenerCount('socketClose'),
          topology: cc.connection.listenerCount('nodeTopologyChange'),
          status: cc.connection.listenerCount('nodeStatusChange'),
          schema: cc.connection.listenerCount('nodeSchemaChange')
        });

        const initialCount = getListenerCount();
        assert.strictEqual(initialCount.topology, 1);

        for (let i = 0; i < 3; i++) {
          await disconnectAndRecover();
          assert.deepStrictEqual(getListenerCount(), initialCount);
        }
      });

      it('should reconnect once per disconnection', async () => {
        const newConnectionEvents = [];
        cc.on('newConnection', (err, connection, host) => newConnectionEvents.push({ err, connection, host }));

        for (let i = 1; i <= 3; i++) {
          await disconnectAndRecover();

          // One attempt for the initial connection plus one per disconnection
          assert.lengthOf(state.connectionAttempts, i + 1);
          assert.lengthOf(newConnectionEvents, i);

          const event = newConnectionEvents[i - 1];
          assert.isNull(event.err);
          assert.strictEqual(event.connection, cc.connection);
          assert.strictEqual(event.host, cc.host);
        }
      });
    });
  });

  describe('#_setHealthListeners()', () => {
    it('should remove the listeners from the previous call', () => {
      const cc = newInstance({ contactPoints: [ '::1' ] }, getContext());
      const hosts = [ new events.EventEmitter(), new events.EventEmitter() ];
      const connections = [ getFakeConnection('::1:9042'), getFakeConnection('::2:9042') ];
      let refreshCount = 0;
      cc._refresh = () => {
        refreshCount++;
        return Promise.resolve();
      };

      cc._setHealthListeners(hosts[0], connections[0]);
      cc._setHealthListeners(hosts[1], connections[1]);

      // The previous host and connection are no longer tracked
      assert.deepStrictEqual(hosts[0].eventNames(), []);
      assert.deepStrictEqual(connections[0].eventNames(), []);
      hosts[0].emit('down');
      connections[0].emit('socketClose');
      assert.strictEqual(refreshCount, 0);

      // The current ones trigger a single refresh and are removed afterwards
      hosts[1].emit('down');
      connections[1].emit('socketClose');
      assert.strictEqual(refreshCount, 1);
      assert.deepStrictEqual(hosts[1].eventNames(), []);
      assert.deepStrictEqual(connections[1].eventNames(), []);

      cc.shutdown();
    });
  });
});

/**
 * @param {Array} bytes
 * @returns {exports.InetAddress}
 */
function getInet(bytes) {
  return new types.InetAddress(utils.allocBufferFromArray(bytes));
}

/** @return {ControlConnection} */
function newInstance(options, context) {
  options = clientOptions.extend(options || {});
  return new ControlConnection(options, new ProfileManager(options), context);
}

function getFakeConnection(endpoint, queryResults) {
  queryResults = queryResults || {};
  const c = new events.EventEmitter();
  c.protocolVersion = types.protocolVersion.maxSupported;
  c.endpoint = endpoint;
  c.connected = true;
  c.requests = [];
  const queryResultKeys = Object.keys(queryResults);
  const defaultResult = { rows: [ {} ] };
  c.sendStream = function (request, options, cb) {
    c.requests.push(request);
    let result;
    for (let i = 0; i < queryResultKeys.length; i++) {
      const key = queryResultKeys[i];
      const re = new RegExp(key);
      if (re.test(request.query) || re.test(endpoint)) {
        result = queryResults[key];
        break;
      }
    }

    if (Array.isArray(result)) {
      result = { rows: result };
    }

    if (typeof result === 'string') {
      cb(new Error(result));
    } else {
      cb(null, result || defaultResult);
    }
  };
  c.getInFlight = () => 0;
  c.close = cb => (cb ? cb() : null);
  c.closeAsync = () => Promise.resolve();
  c.send = util.promisify(c.sendStream);
  return c;
}

/**
 * Gets the ControlConnection context
 * @param {{hosts: Array|undefined, failBorrow: Array|undefined, queryResults: Object|undefined,
 *   state: Object|undefined}} [options]
 */
function getContext(options) {
  options = options || {};
  // hosts that the ControlConnection used to borrow a connection
  const state = options.state || {};
  state.connectionAttempts = [];
  state.hostsTried = [];
  let failBorrow = options.failBorrow || [];

  if (typeof failBorrow === 'number') {
    failBorrow = Array.from(new Array(failBorrow).keys());
  }

  let index = 0;

  return {
    borrowHostConnection: function (h) {
      const i = options.state.hostsTried.length;
      options.state.hostsTried.push(h);
      state.host = h;
      if (failBorrow.indexOf(i) >= 0) {
        throw new Error('Test error');
      }

      return state.connection = getFakeConnection(h.address, options.queryResults);
    },
    createConnection: function (endpoint) {
      state.connectionAttempts.push(endpoint);
      if (failBorrow.indexOf(index++) >= 0) {
        throw new Error('Fake connect error');
      }

      return state.connection = getFakeConnection(endpoint, options.queryResults);
    }
  };
}
