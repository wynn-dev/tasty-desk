// No live scanner off iOS: paste the link instead.
export function canScan(): boolean {
  return false
}

export async function scanQr(): Promise<string | null> {
  return null
}
