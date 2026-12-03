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
 * or overruns it is left to the real request: a `.local` name that does not
 * resolve this time may resolve on the request's own lookup.
 *
 * It sends nothing: a failed check proves the command never left this
 * machine, so falling back to the relay is safe (§14.4). The address is
 * unreachable when it resolved and the connect then failed (refused, no
 * route, host down) or did not complete within the bound. A failed connect
 * used to be left to the real request; that request failed the same way and
 * then sat out the cast's retry pauses (750 ms, 1.5 s) before the relay, and
 * because the check had said "reachable" the relayed status read was skipped
 * too, so the cast lost the compressed form (feral-file#3597). The cost is a
 * refused connect that would have cleared on a retry (the FF1's HTTP service
 * restarting): such a command now goes over the relay instead, or, with no
 * relay route, reports the FF1 unreachable without the retries.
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
 * (`http://<host>:<port>`) and reports false when the address resolved but
 * the connect then failed or did not complete within LAN_CONNECT_TIMEOUT_MS.
 * The verdict is reused for VERDICT_TTL_MS.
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
 * IP address, which needs no lookup. Once that bound has started, a socket
 * error or the bound firing is unreachable; before it (a failed or slow
 * lookup, an unparsable URL) the verdict is reachable, for the reasons in the
 * module doc.
 *
 * @param host - The device's base URL
 * @param timeoutMs - Connect bound
 * @param connectFn - Socket factory (tests)
 * @param lookupGuardMs - Bound on the name lookup (tests)
 * @returns False when the connect failed or timed out after the lookup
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
    // connecting is true once the name resolved: from then on an error can
    // only be the TCP connect's, which proves the address does not answer.
    let connecting = false;
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(guard);
      socket.destroy();
      resolve(reachable);
    };
    const startConnectBound = () => {
      clearTimeout(guard);
      connecting = true;
      timer = setTimeout(() => finish(false), timeoutMs);
    };
    const guard = setTimeout(() => finish(true), lookupGuardMs);
    if (net.isIP(hostname)) {
      startConnectBound();
    } else {
      socket.once('lookup', (error: Error | null) => (error ? finish(true) : startConnectBound()));
    }
    socket.once('connect', () => finish(true));
    // Node reports a failed lookup as `lookup` and then `error`; the lookup
    // handler has already settled that case as reachable.
    socket.once('error', () => finish(!connecting));
  });
}

/**
 * resetLanProbeCache forgets every verdict (tests).
 */
export function resetLanProbeCache(): void {
  verdicts.clear();
}
