// Keep the server’s own reason for refusals. Add a next step for the common ones.
export function pairingError(reason: string) {
  if (reason === 'Wrong or expired pairing code') return 'Wrong or expired code. Run tdsrv pair again for a new one.'
  if (reason.includes('self-signed certificate')) return 'Self-signed certificates aren’t supported. Use a trusted certificate or your tailnet address over HTTP.'
  if (/offline|no internet|not connected to the internet/i.test(reason)) return 'No connection. Reconnect this iPhone and try again.'
  if (/could not reach|timed out|could not connect|cannot connect|host.*not.*found|network request failed/i.test(reason))
    return 'Server not found. Check the address and make sure this iPhone can reach your server.'
  if (/invalid url/i.test(reason)) return 'Check the server address. Use the address printed by tdsrv pair.'
  if (/revoked/i.test(reason)) return 'This iPhone was removed from the server. Pair again with a new code.'
  return reason || 'Pairing failed. Check your connection and try again.'
}
