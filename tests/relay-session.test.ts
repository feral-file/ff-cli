import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RelaySession, type V2Client } from '../src/utilities/control/relay-session';

/** fakeClient is a relay client that only records whether it was closed. */
function fakeClient(): V2Client & { closes: number } {
  const client = {
    closes: 0,
    isClosed: false,
    close() {
      client.closes++;
      client.isClosed = true;
    },
    requestPrepared: async () => ({}),
  };
  return client as unknown as V2Client & { closes: number };
}

test('one client per endpoint and channel is reused until the session closes', () => {
  const session = new RelaySession();
  const made: Array<V2Client & { closes: number }> = [];
  const create = () => {
    const client = fakeClient();
    made.push(client);
    return client;
  };
  const first = session.client('wss://v2.test', 'chan', create);
  assert.equal(session.client('wss://v2.test', 'chan', create), first);
  const other = session.client('wss://v2.test', 'other', create);
  assert.notEqual(other, first);
  assert.equal(made.length, 2);
  session.close();
  assert.deepEqual(
    made.map((client) => client.closes),
    [1, 1]
  );
});

test('a client that closed itself is replaced, not reused', () => {
  const session = new RelaySession();
  const first = session.client('wss://v2.test', 'chan', fakeClient);
  first.close();
  const second = session.client('wss://v2.test', 'chan', fakeClient);
  assert.notEqual(second, first);
  session.close();
});

test('a retired client is closed at once and the next request gets a new one', () => {
  const session = new RelaySession();
  const first = session.client('wss://v2.test', 'chan', fakeClient) as V2Client & {
    closes: number;
  };
  session.retire(first);
  assert.equal(first.closes, 1);
  const second = session.client('wss://v2.test', 'chan', fakeClient);
  assert.notEqual(second, first);
  session.close();
  assert.equal(first.closes, 1, 'a retired client is not closed twice');
});

test('a closed session refuses to hand out clients', () => {
  const session = new RelaySession();
  session.close();
  assert.throws(() => session.client('wss://v2.test', 'chan', fakeClient), /closed/);
});
