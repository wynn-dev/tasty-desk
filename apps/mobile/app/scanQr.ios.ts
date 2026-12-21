// Scan the `tdsrv pair` QR with VisionKit's live data scanner.
import { iOS } from 'one/ios'

export function canScan(): boolean {
  try {
    // throws where VisionKit's scanner does not exist (the Simulator)
    const S = iOS.DataScannerViewController
    return !!S && S.isSupported && S.isAvailable
  } catch {
    return false
  }
}

/** Resolves with the first QR payload, or null when the user closes the scanner. */
export async function scanQr(): Promise<string | null> {
  const S = iOS.DataScannerViewController
  const scanner = new S({ recognizedDataTypes: [S.RecognizedDataType.barcode(['VNBarcodeSymbologyQR'])], recognizesMultipleItems: false })
  await scanner.present()
  scanner.startScanning()
  try {
    for await (const items of scanner.recognizedItems) {
      const hit = items.find((i) => i.type === 'barcode' && typeof i.payloadStringValue === 'string' && i.payloadStringValue.startsWith('tastydesk://'))
      if (hit) return hit.payloadStringValue ?? null
    }
    return null
  } finally {
    scanner.stopScanning()
    await scanner.dismiss()
  }
}
