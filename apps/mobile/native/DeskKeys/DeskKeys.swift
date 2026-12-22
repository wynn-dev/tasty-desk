import Foundation
import LocalAuthentication
import Security

// Device keys for Tasty Desk, kept in the Secure Enclave.
//
// - The device key ("auth") signs the server's per-connection challenge. It is
//   usable whenever the phone has been unlocked once since boot, with no prompt,
//   so the app reconnects instantly.
// - The trade key is bound to the current Face ID enrolment
//   (kSecAccessControlBiometryCurrentSet): every signature with it shows the
//   Face ID prompt, and the key is destroyed if faces are re-enrolled or the
//   passcode is removed. The server requires a signature from it on every order
//   action once it is registered.
//
// Private keys never leave the Secure Enclave. On a device without one (the
// iOS Simulator) the keys are ordinary keychain keys with the same access
// control, and `secureEnclave` says so.

struct KeyInfo: Codable {
  /// SubjectPublicKeyInfo DER, base64url
  var publicKey: String
  var secureEnclave: Bool
}

struct KeyError: Error, CustomStringConvertible {
  var description: String
}

/// SPKI prefix for an uncompressed P-256 public key (SEQUENCE{ AlgorithmIdentifier{ ecPublicKey, prime256v1 }, BIT STRING }).
private let spkiPrefix: [UInt8] = [
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01, 0x06, 0x08, 0x2A,
  0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]

private func base64url(_ data: Data) -> String {
  data.base64EncodedString()
    .replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
}

private func describe(_ error: Unmanaged<CFError>?) -> String {
  guard let e = error?.takeRetainedValue() else { return "unknown error" }
  return CFErrorCopyDescription(e) as String? ?? "unknown error"
}

private func tagData(_ tag: String) -> Data { Data("dev.wynn.tastydesk.\(tag)".utf8) }

private func lookup(_ tag: String, context: LAContext? = nil) -> SecKey? {
  var query: [String: Any] = [
    kSecClass as String: kSecClassKey,
    kSecAttrApplicationTag as String: tagData(tag),
    kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
    kSecReturnRef as String: true,
  ]
  if let context { query[kSecUseAuthenticationContext as String] = context }
  var item: CFTypeRef?
  guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let item else { return nil }
  return (item as! SecKey)
}

/// Whether the key signs with no prompt: tried while none may be shown, over
/// bytes that are no message of ours. A biometric key refuses.
private func signsUnasked(_ key: SecKey) -> Bool {
  SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, Data("probe".utf8) as CFData, nil) != nil
}

private func isSecureEnclaveKey(_ key: SecKey) -> Bool {
  guard let attrs = SecKeyCopyAttributes(key) as? [String: Any] else { return false }
  return (attrs[kSecAttrTokenID as String] as? String) == (kSecAttrTokenIDSecureEnclave as String)
}

private func info(_ key: SecKey) throws -> KeyInfo {
  guard let pub = SecKeyCopyPublicKey(key) else { throw KeyError(description: "no public key") }
  var error: Unmanaged<CFError>?
  guard let raw = SecKeyCopyExternalRepresentation(pub, &error) as Data? else {
    throw KeyError(description: "export failed: \(describe(error))")
  }
  guard raw.count == 65, raw.first == 0x04 else { throw KeyError(description: "unexpected public key format") }
  return KeyInfo(publicKey: base64url(Data(spkiPrefix) + raw), secureEnclave: isSecureEnclaveKey(key))
}

private func create(_ tag: String, biometric: Bool, enclave: Bool) throws -> SecKey {
  var flags: SecAccessControlCreateFlags = biometric ? [.biometryCurrentSet] : []
  if enclave { flags.insert(.privateKeyUsage) }
  // The trade key disappears with the passcode; the device key survives
  // locking so the app can reconnect after the first unlock.
  let protection = biometric ? kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly : kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
  var error: Unmanaged<CFError>?
  guard let access = SecAccessControlCreateWithFlags(nil, protection, flags, &error) else {
    throw KeyError(description: "access control: \(describe(error))")
  }
  var attrs: [String: Any] = [
    kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
    kSecAttrKeySizeInBits as String: 256,
    kSecPrivateKeyAttrs as String: [
      kSecAttrIsPermanent as String: true,
      kSecAttrApplicationTag as String: tagData(tag),
      kSecAttrAccessControl as String: access,
    ] as [String: Any],
  ]
  if enclave { attrs[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave }
  guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, &error) else {
    throw KeyError(description: describe(error))
  }
  return key
}

@MainActor final class DeskKeys: PeachModule {
  init() {}

  /// The key's public half, or null when it does not exist. Never prompts.
  /// With `biometric`, a key that signs without Face ID / Touch ID does not count.
  func publicKey(_ tag: String, _ biometric: Bool) throws -> KeyInfo? {
    let context = LAContext()
    context.interactionNotAllowed = true
    guard let key = lookup(tag, context: context) else { return nil }
    // The Simulator enforces no access control: every key signs unasked there.
    #if !targetEnvironment(simulator)
      if biometric && signsUnasked(key) { return nil }
    #endif
    return try info(key)
  }

  /// Get or create a P-256 key. `biometric` binds it to the current Face ID
  /// enrolment, and replaces a key that is not bound to one.
  func ensureKey(_ tag: String, _ biometric: Bool) throws -> KeyInfo {
    if let existing = try publicKey(tag, biometric) { return existing }
    if biometric, !deleteKey(tag) { throw KeyError(description: "could not replace the old key") }
    do {
      return try info(try create(tag, biometric: biometric, enclave: true))
    } catch {
      // No Secure Enclave (Simulator): a keychain key with the same policy.
      #if targetEnvironment(simulator)
        return try info(try create(tag, biometric: biometric, enclave: false))
      #else
        throw error
      #endif
    }
  }

  /// ECDSA P-256 / SHA-256 over `data`, DER encoded. A biometric key shows the
  /// Face ID prompt with `reason`; cancelling rejects with "cancelled".
  func sign(_ tag: String, _ data: Data, _ reason: String) async throws -> Data {
    try await Task.detached(priority: .userInitiated) { () throws -> Data in
      let context = LAContext()
      context.localizedReason = reason
      context.localizedFallbackTitle = ""
      guard let key = lookup(tag, context: context) else { throw KeyError(description: "no key \(tag)") }
      var error: Unmanaged<CFError>?
      guard let sig = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, data as CFData, &error) as Data? else {
        let e = error?.takeRetainedValue()
        if let e, CFErrorGetDomain(e) as String == LAErrorDomain || CFErrorGetCode(e) == Int(errSecUserCanceled) {
          throw KeyError(description: "cancelled")
        }
        throw KeyError(description: e.map { CFErrorCopyDescription($0) as String } ?? "signing failed")
      }
      return sig
    }.value
  }

  /// Epoch ms when this process started (kernel), for cold-launch timing; 0 if unknown.
  func processStartMs() -> Double {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return 0 }
    let tv = info.kp_proc.p_starttime
    return Double(tv.tv_sec) * 1000 + Double(tv.tv_usec) / 1000
  }

  func deleteKey(_ tag: String) -> Bool {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: tagData(tag),
    ]
    let status = SecItemDelete(query as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }
}
