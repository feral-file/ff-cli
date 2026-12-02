/**
 * LAN reachability check for secure commands (feral-file/feral-file#3597).
 *
 * Node's `fetch` has no connect timeout of its own. To an FF1 address that
 * does not answer (the FF1 is on another network, or its IP changed) one LAN
 * attempt took 10.5 s to fail; with the status read and the cast's retry
 * budget that was about 40 s before the relay was tried. Setting a connect
 * timeout on `fetch` needs undici's Agent, a dependency this CLI does not
 * take, so the check is a plain TCP connect to the FF1's host and port,
 * bounded at LAN_CONNECT_TIMEOUT_MS, made before the LAN attempts.
 *
 * The bound covers the TCP connect only, not the name lookup: macOS answers
 * a `.local` lookup for a present FF1 after about 5 s (pairing.ts,
 * lanReadTimeoutMs), so a bound that included it would call a reachable FF1
 * unreachable. The lookup has its own, longer guard, and a lookup that fails
 * or overruns it is left to the real request, like a refused connection.
 *
 * It sends nothing: a failed check proves the command never left this
 * machine, so falling back to the relay is safe (§14.4). Only "the address
 * resolved but did not accept a connection within the bound" is unreachable.
 */

import net from 'node:net';
import { EventEmitter } from 'node:events';

/** LAN_CONNECT_TIMEOUT_MS bounds the TCP connect to an FF1's LAN address. */
export const LAN_CONNECT_TIMEOUT_MS = 3_000;

/**
 * LOOKUP_GUARD_MS bounds the name lookup before the connect bound starts. It
 * matches pairing.ts's allowance for a `.local` name; past it the check
 * gives no verdict and the real request runs.
 */
const LOOKUP_GUARD_MS = 12_000;

/**
 * VERDICT_TTL_MS keeps one verdict per host for the length of one CLI
 * command, so the status read and the cast that follows it pay the check
 * once.
 */
const VERDICT_TTL_MS = 30_000;

/** LanProbe reports whether an FF1's LAN address accepts a connection in time. */
export type LanProbe = (host: string) => Promise<boolean>;

/** ConnectFn opens a TCP connection (net.connect; tests pass a fake). */
export type ConnectFn = (options: { host: string; port: number }) => EventEmitter & {
  destroy: () => void;
};

const verdicts = new Map<string, { reachable: boolean; at: number }>();

/**
 * probeLanReachable connects to the host and port of an FF1 URL
 * (`http://<host>:<port>`) and reports false only when the address resolved
 * but the connect did not complete within LAN_CONNECT_TIMEOUT_MS. The verdict
 * is reused for VERDICT_TTL_MS.
 *
 * @param host - The device's base URL
 * @returns Whether the LAN attempts are worth making
 */
export const probeLanReachable: LanProbe = async (host) => {
  const cached = verdicts.get(host);
  if (cached && Date.now() - cached.at < VERDICT_TTL_MS) {
    return cached.reachable;
  }
  const reachable = await connectWithin(host, LAN_CONNECT_TIMEOUT_MS);
  verdicts.set(host, { reachable, at: Date.now() });
  return reachable;
};

/**
 * connectWithin opens and closes one TCP connection. The connect bound starts
 * when the name has resolved (the socket's `lookup` event), or at once for an
 * IP address, which needs no lookup. Any outcome other than that bound
 * firing first counts as reachable, for the reasons in the module doc.
 *
 * @param host - The device's base URL
 * @param timeoutMs - Connect bound
 * @param connectFn - Socket factory (tests)
 * @param lookupGuardMs - Bound on the name lookup (tests)
 * @returns False only when the connect timed out after the lookup
 */
export function connectWithin(
  host: string,
  timeoutMs: number,
  connectFn: ConnectFn = net.connect,
  lookupGuardMs: number = LOOKUP_GUARD_MS
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    return Promise.resolve(true);
  }
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return new Promise((resolve) => {
    const socket = connectFn({ host: hostname, port });
    let timer: NodeJS.Timeout | undefined;
    const finish = (reachable: boolean) => {
      clearTimeout(timer);
      clearTimeout(guard);
      socket.destroy();
      resolve(reachable);
    };
    const startConnectBound = () => {
      clearTimeout(guard);
      timer = setTimeout(() => finish(false), timeoutMs);
    };
    const guard = setTimeout(() => finish(true), lookupGuardMs);
    if (net.isIP(hostname)) {
      startConnectBound();
    } else {
      socket.once('lookup', (error: Error | null) => (error ? finish(true) : startConnectBound()));
    }
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(true));
  });
}

/**
 * resetLanProbeCache forgets every verdict (tests).
 */
export function resetLanProbeCache(): void {
  verdicts.clear();
}
