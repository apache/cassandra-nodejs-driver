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

const assert = require('chai').assert;
const sinon = require('sinon');
const helper = require('../test-helper');

describe('Test helper', function () {
  describe('timeoutTask()', function () {
    it('should return a timeout error when a task does not complete', async function () {
      const clock = sinon.useFakeTimers();
      try {
        const task = helper.timeoutTask(function () {}, 100, 'creating schema');
        const result = new Promise(resolve => task(resolve));
        await clock.tickAsync(100);
        const err = await result;
        assert.instanceOf(err, Error);
        assert.include(err.message, 'Timed out after 100ms while creating schema');
      } finally {
        clock.restore();
      }
    });

    it('should clear the timeout when the task completes', async function () {
      const clock = sinon.useFakeTimers();
      try {
        const task = helper.timeoutTask(function (callback) {
          callback();
        }, 100, 'creating schema');
        const err = await new Promise(resolve => task(resolve));
        assert.isUndefined(err);
        await clock.tickAsync(100);
      } finally {
        clock.restore();
      }
    });
  });

  describe('ccm.waitForUp()', function () {
    it('should include the last node log when the readiness marker is not found', async function () {
      const clock = sinon.useFakeTimers();
      const exec = sinon.stub(helper.ccm, 'exec').callsFake(function (_args, callback) {
        callback(null, { stdout: ['Cassandra is still starting'] });
      });
      try {
        const result = new Promise(resolve => helper.ccm.waitForUp(resolve));
        await clock.runAllAsync();
        const err = await result;
        assert.instanceOf(err, Error);
        assert.include(err.message, 'did not report that it was listening for CQL clients');
        assert.include(err.message, 'Cassandra is still starting');
        assert.strictEqual(exec.callCount, 60);
      } finally {
        exec.restore();
        clock.restore();
      }
    });

    it('should complete when the readiness marker is found', function (done) {
      const exec = sinon.stub(helper.ccm, 'exec').callsFake(function (_args, callback) {
        callback(null, { stdout: ['Starting listening for CQL clients'] });
      });
      helper.ccm.waitForUp(function (err) {
        exec.restore();
        assert.ifError(err);
        assert.strictEqual(exec.callCount, 1);
        done();
      });
    });
  });
});
