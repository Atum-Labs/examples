// Tests for the refunds waiting: which payments status names, and where it saves each refund.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refundsWaiting, refundFile, runDirs, statusRefunds } from './refunds-waiting.mjs';

// A refund_available deposit stays in the settlement vault until someone submits its refund signature, and the
// pay run has stopped watching by then: status names each one.
test('refundsWaiting lists the payments whose status is refund_available, with their run dir and that status', async () => {
  const runs = [
    { dir: 'runs/a', events: [{ event: 'submit' }, { event: 'payment', paymentId: '0xaa' }] },
    { dir: 'runs/b', events: [{ event: 'submit' }, { event: 'payment', paymentId: '0xbb' }] },
    { dir: 'runs/c', events: [{ event: 'refused' }] },
  ];
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const statuses = { '0xaa': { status: 'completed' }, '0xbb': waitingStatus };
  const asked = [];
  const getStatus = async (paymentId) => (asked.push(paymentId), statuses[paymentId]);

  assert.deepEqual(await refundsWaiting(runs, getStatus), { waiting: [{ paymentId: '0xbb', dir: 'runs/b', status: waitingStatus }], unknown: [] });
  assert.deepEqual(asked, ['0xaa', '0xbb']);
});

// The demo pays from inside the agent, so its runs are not on the laptop: status takes their ids.
test('refundsWaiting also checks payment ids given without a run, once each', async () => {
  const runs = [{ dir: 'runs/b', events: [{ event: 'payment', paymentId: '0xbb' }] }];
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const statuses = { '0xbb': { status: 'completed' }, '0xcc': waitingStatus };
  const asked = [];
  const getStatus = async (paymentId) => (asked.push(paymentId), statuses[paymentId]);

  assert.deepEqual(await refundsWaiting(runs, getStatus, ['0xbb', '0xcc']), { waiting: [{ paymentId: '0xcc', dir: undefined, status: waitingStatus }], unknown: [] });
  assert.deepEqual(asked, ['0xbb', '0xcc']);
});

// The file status saves the refund_available status in (it carries the refund signature), and the
// line that names it: in the run dir when the payment ran here, in the runs dir otherwise.
test('runDirs gives each payment the first run that made it, skipping runs with no payment', () => {
  const payment = (paymentId) => [{ event: 'start' }, { event: 'payment', paymentId }];
  const dirs = runDirs([
    { dir: '/r/runs/a', events: payment('0xaa') },
    { dir: '/r/runs/b', events: [{ event: 'start' }] },
    { dir: '/r/runs/c', events: payment('0xaa') },
    { dir: '/r/runs/d', events: payment('0xdd') },
  ]);
  assert.deepEqual([...dirs], [['0xaa', '/r/runs/a'], ['0xdd', '/r/runs/d']]);
});

test('refundFile puts a refund next to its run, or in the runs dir for a payment given by id', () => {
  assert.deepEqual(refundFile({ paymentId: '0xbb', dir: '/r/runs/b' }, '/r/runs'), {
    file: '/r/runs/b/refund-available.json',
    problem: 'payment 0xbb is refund_available: check its refund with node refund-admin.mjs --payment 0xbb, then submit it with --send (status with the refund signature saved in /r/runs/b/refund-available.json)',
  });
  assert.equal(refundFile({ paymentId: '0xcc', dir: undefined }, '/r/runs').file, '/r/runs/refund-available-0xcc.json');
});

// A payment id typed from the agent's output can be wrong: report it and keep checking the others.
test('refundsWaiting reports an id the gateway does not know and still checks the rest', async () => {
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const getStatus = async (paymentId) => {
    if (paymentId === '0xtypo') throw Object.assign(new Error('Payment not found'), { status: 404 });
    return waitingStatus;
  };

  assert.deepEqual(await refundsWaiting([], getStatus, ['0xtypo', '0xcc']), { waiting: [{ paymentId: '0xcc', dir: undefined, status: waitingStatus }], unknown: ['0xtypo'] });
});

test('refundsWaiting names the payment when its status read fails for another reason', async () => {
  const getStatus = async () => {
    throw Object.assign(new Error('Gateway did not respond within 30s'), { status: undefined });
  };
  await assert.rejects(refundsWaiting([], getStatus, ['0xcc']), /reading payment 0xcc: Gateway did not respond within 30s/);
});

test('statusRefunds saves each waiting refund, names unknown ids, and counts what it checked', async () => {
  const written = {};
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const getStatus = async (paymentId) => {
    if (paymentId === '0xtypo') throw Object.assign(new Error('Payment not found'), { status: 404 });
    return waitingStatus;
  };

  const out = await statusRefunds({ runs: [], getStatus, paymentIds: ['0xcc', '0xtypo'], runsDir: '/r/runs', gateway: 'https://gw', write: (file, text) => (written[file] = text) });

  assert.deepEqual(Object.keys(written), ['/r/runs/refund-available-0xcc.json']);
  assert.deepEqual(JSON.parse(written['/r/runs/refund-available-0xcc.json']), waitingStatus);
  assert.deepEqual(out.lines, ['refunds waiting: 1 (0 runs in /r/runs, 2 payments given)']);
  assert.equal(out.problems.length, 2);
  assert.match(out.problems[0], /payment 0xcc is refund_available/);
  assert.match(out.problems[1], /payment 0xtypo is not known to https:\/\/gw/);
});

// The run sheet relies on status so that no waiting refund goes unnoticed: a scan that didn't run is a
// problem, never a pass.
test('statusRefunds without a gateway: a problem, naming the payments given that were not checked', async () => {
  const getStatus = async () => assert.fail('no gateway, no reads');
  assert.deepEqual(await statusRefunds({ runs: [], getStatus, paymentIds: [], runsDir: '/r', gateway: undefined, write: () => {} }), { lines: ['GATEWAY_URL is not set: refunds waiting were not checked'], problems: ['set GATEWAY_URL: refunds waiting were not checked'] });
  const out = await statusRefunds({ runs: [], getStatus, paymentIds: ['0xcc'], runsDir: '/r', gateway: undefined, write: () => {} });
  assert.deepEqual(out.problems, ['--payment needs GATEWAY_URL: 0xcc was not checked']);
});
