/**
 * Browser and Node network failure codes that mean nothing answered at the
 * navigation target. Browser engines classify these as `APP_UNREACHABLE` so
 * core can attach its app.url / app.command hint without parsing browser text.
 */

const UNREACHABLE_PATTERN =
  /ERR_CONNECTION_REFUSED|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_ADDRESS_UNREACHABLE|EHOSTUNREACH|ERR_CONNECTION_TIMED_OUT|ETIMEDOUT|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_UNKNOWN_HOST|NS_ERROR_NET_TIMEOUT|NS_ERROR_NET_RESET|NS_ERROR_HOST_IS_UNREACHABLE|Could not connect to the server|A server with the specified hostname could not be found/;

/** Returns the matched network error code when `cause` reports an unreachable server. */
export function unreachableReason(cause: unknown): string | undefined {
  const message = cause instanceof Error ? cause.message : cause;
  if (typeof message !== 'string') return undefined;
  return UNREACHABLE_PATTERN.exec(message)?.[0];
}
