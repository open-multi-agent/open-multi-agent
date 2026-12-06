// electron-builder configuration for the OMA Projects desktop app.
// `npm run build` must run first: signing decisions come from dist/signing.js.
import { signingPlan } from './dist/signing.js'

const plan = signingPlan(process.env)
for (const note of plan.notes) console.log(`signing: ${note}`)

// Release builds pass the version from the tag; development builds stay 0.0.0.
const version = process.env.OMA_DESKTOP_VERSION

/** @type {import('electron-builder').Configuration} */
export default {
  appId: 'com.open-multi-agent.projects',
  productName: 'OMA Projects',
  copyright: 'Copyright © 2026 OMA Projects authors',
  directories: { output: 'out', buildResources: 'build' },
  files: ['package.json', 'dist/**/*.js', 'dist/**/*.cjs'],
  // The service runs from outside the asar archive, as plain files Node can
  // load: stage/service becomes Resources/service. The source is stage/, not
  // stage/service, because electron-builder always drops a node_modules folder
  // at the top of an extraResources source.
  extraResources: [{ from: 'stage', to: '.', filter: ['service/**/*'] }],
  asar: true,
  electronLanguages: ['en', 'zh_CN'],
  extraMetadata: version ? { version } : undefined,
  artifactName: 'OMA-Projects-${version}-${os}-${arch}.${ext}',
  publish: null,
  mac: {
    category: 'public.app-category.developer-tools',
    target: ['dmg'],
    // Without a Developer ID certificate the app is signed ad hoc, which Apple
    // silicon needs before it runs the app at all.
    identity: plan.sign ? undefined : '-',
    hardenedRuntime: plan.sign,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    notarize: plan.notarize,
    gatekeeperAssess: false,
  },
  dmg: { writeUpdateInfo: false },
}
