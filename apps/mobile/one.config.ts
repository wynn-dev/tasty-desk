import type { OneProjectOptions } from 'one'

// Test hooks (stubbed biometrics, fixture routes) exist only in builds made
// with TD_TEST_HOOKS=1. Release builds compile them out.
const testHooks = process.env.TD_TEST_HOOKS === '1'

export default {
  web: { defaultRenderMode: 'spa' },
  app: {
    name: 'Tasty Desk',
    // the router moves to whatever link of `scheme` is opened, so only the test
    // builds have one. A release registers tastydesk:// below, for
    // lib/openedLink.ts alone: a link opened from outside never moves the app
    ...(testHooks ? { scheme: 'tastydesk' } : {}),
    version: '0.2.8',
    icon: { source: './assets/icon.png', backgroundColor: '#0e0e0e' },
  },
  // with nothing to match, the router would take every link: this matches none
  router: { linking: { prefixes: testHooks ? [] : ['https://no-links.invalid'] } },
  nativeCompiler: {
    define: { __TD_TEST_HOOKS__: testHooks ? 'true' : 'false' },
  },
  native: {
    app: {
      // Settings > Display > System follows the iPhone; the launch screen stays dark, as the app is by default
      userInterfaceStyle: 'automatic',
      // every orientation: the Duo's tabletop posture puts the fold horizontal
      orientation: 'default',
      splash: { source: './assets/splash.png', backgroundColor: '#0b0b0c', width: 72 },
      imagePicker: { camera: 'Scan the pairing QR code that tdsrv pair shows on your server.' },
      ios: {
        bundleId: 'dev.wynn.tastydesk',
        teamId: 'G6U9X94K54',
        deploymentTarget: '18.0',
        resources: ['./PrivacyInfo.xcprivacy'],
        // native iPad layout (the desk) instead of the scaled iPhone app
        tablet: true,
        usesNonExemptEncryption: false,
        // the system's own controls (the date picker) in the app's amber: --accent of app/theme.css
        accentColor: { light: '#8f5e07', dark: '#e8a93a' },
        faceIdUsageDescription: 'Unlock Tasty Desk and confirm every order with Face ID.',
        diagnostics: testHooks,
        infoPlist: {
          ...(testHooks ? {} : { CFBundleURLTypes: [{ CFBundleURLSchemes: ['tastydesk'] }] }),
          NSLocalNetworkUsageDescription: 'Connect to your Tasty Desk server on your home network or tailnet.',
        },
        appTransportSecurity: {
          // Plain HTTP only to local-network and tailnet addresses (the server
          // itself refuses plain HTTP anywhere else); TLS everywhere else.
          NSAllowsLocalNetworking: true,
          // iOS does not count Tailscale's 100.x addresses as local.
          NSExceptionDomains: { '100.64.0.0/10': { NSExceptionAllowsInsecureHTTPLoads: true } },
        },
      },
    },
  },
} satisfies OneProjectOptions
